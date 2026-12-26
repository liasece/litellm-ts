import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ConfigRepository } from "../../repositories/ConfigRepository";
import { LEGACY_ACCOUNT_IMPORT_STATE_PARAM, SubscriptionAccountStore } from "./accountStore";
import { MemorySubscriptionAccountPersistence } from "./accountPersistence";
import { MemorySubscriptionQuotaSnapshotPersistence } from "./quota/quotaSnapshotPersistence";
import type { SubscriptionQuotaSnapshotPersistence } from "./quota/quotaSnapshotPersistence";
import { SubscriptionRuntimeManager } from "./SubscriptionRuntimeManager";
import { commandCodeAccountFilename } from "./managedAccounts";
import type { SubscriptionProviderLookup } from "./bridge";
import type { SubscriptionAccount, SubscriptionProviderAdapter } from "./types";
import { wireDialect } from "../../protocol/dialect";

/** 只满足执行桥需要的 CommandCode 适配器；build 返回一个可被 fetch 桩拦截的地址。 */
function commandCodeAdapter(): SubscriptionProviderAdapter {
	return {
		source: "commandcode",
		displayName: "CommandCode",
		auth: {
			source: "commandcode",
			ensureCredential: async () => "test-key",
			refresh: async () => undefined,
		},
		supports: () => true,
		route: () => wireDialect("fake.chat", "chat"),
		build: async (context) => ({
			url: "https://upstream.test/provider/v1/responses",
			method: "POST",
			headers: { "content-type": "application/json" },
			body: context.upstreamBody,
			stream: false,
			protocol: "chat",
			model: context.model,
		}),
		catalog: async () => [],
		quota: async () => ({ fetchedAt: new Date().toISOString(), windows: [], balances: {} }),
	};
}

/**
 * 用固定响应替换全局 fetch，返回恢复函数。
 * @param responses - 依次返回的状态码与响应体；用尽后重复最后一项
 */
function stubUpstream(responses: readonly { status: number; body: unknown }[]): () => void {
	const original = globalThis.fetch;
	let index = 0;
	globalThis.fetch = (async (): Promise<Response> => {
		const current = responses[Math.min(index, responses.length - 1)]!;
		index += 1;
		return new Response(JSON.stringify(current.body), { status: current.status, headers: { "content-type": "application/json" } });
	}) as unknown as typeof fetch;
	return () => {
		globalThis.fetch = original;
	};
}

/** 一次 CommandCode responses 请求，字段与执行桥测试保持一致。 */
const HEALTH_REQUEST = {
	url: "litellm-subscription://commandcode/chat",
	method: "POST" as const,
	headers: {},
	body: { model: "deepseek/deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
	model: "deepseek/deepseek-v4.1-flash",
	stream: false,
};

/** 只在内存里保存参数的管理面配置仓库，覆盖 purge 需要读取的设置与投影。 */
function createRuntime(options: {
	authDir: string;
	params?: Map<string, Record<string, unknown>>;
	accounts?: SubscriptionAccountStore;
	providers?: SubscriptionProviderLookup;
	quotaSnapshot?: SubscriptionQuotaSnapshotPersistence;
}) {
	const params = options.params ?? new Map<string, Record<string, unknown>>();
	const repository = {
		getParam: async (name: string) => params.get(name) ?? null,
		upsertParam: async (name: string, value: unknown) => {
			params.set(name, value as Record<string, unknown>);
		},
		deleteField: async () => null,
	} as unknown as ConfigRepository;
	const accounts =
		options.accounts ??
		new SubscriptionAccountStore({
			persistence: new MemorySubscriptionAccountPersistence(),
			authDir: options.authDir,
		});
	const providers: SubscriptionProviderLookup = options.providers ?? { get: () => undefined, list: () => [] };
	const runtime = new SubscriptionRuntimeManager(repository, "test-master-key", {
		accounts: accounts,
		providers: providers,
		quotaSnapshot: options.quotaSnapshot,
	});
	return { runtime: runtime, accounts: accounts, params: params };
}

let root: string;

beforeEach(async () => {
	root = await mkdtemp(path.join(os.tmpdir(), "subscription-runtime-manager-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("SubscriptionRuntimeManager account purge", () => {
	it("refuses to purge an active account so deletion always goes through the trash", async () => {
		const { runtime, accounts } = createRuntime({ authDir: root });
		await runtime.addCommandCodeAccount("cc-active-key", "Active");
		const [active] = await runtime.listAccounts();
		expect(active).toBeDefined();

		await expect(runtime.purgeAccount(active!.auth_index)).rejects.toThrow("请先将订阅账号移入回收站");
		expect((await runtime.listAccounts()).map((account) => account.auth_index)).toEqual([active!.auth_index]);
		expect(await accounts.findById(active!.auth_index)).toBeDefined();
	});

	it("deletes a trashed account row and its CommandCode config entry, so projection cannot rebuild it", async () => {
		const { runtime, params } = createRuntime({ authDir: root });
		await runtime.addCommandCodeAccount("cc-managed-key", "Managed");
		const [account] = await runtime.listAccounts();
		expect(account?.key).toBe(commandCodeAccountFilename("cc-managed-key"));

		await runtime.trashAccount(account!.auth_index);
		expect(await runtime.listAccounts()).toEqual([]);
		expect(await runtime.listCommandCodeAccounts()).toHaveLength(1);

		await runtime.purgeAccount(account!.auth_index);
		expect(await runtime.listAccounts({ includeTrashed: true })).toEqual([]);
		expect(await runtime.listCommandCodeAccounts()).toEqual([]);
		expect(JSON.stringify(params.get("cliproxy_settings") ?? {})).not.toContain("cc-managed-key");

		// 再跑一次投影：来源已移除，账号不会被重建。
		await runtime.saveSettings(runtime.settings);
		expect(await runtime.listAccounts({ includeTrashed: true })).toEqual([]);
	});

	it("deletes a trashed saved key and its key record, and accepts the account key as the reference", async () => {
		const { runtime } = createRuntime({ authDir: root });
		await runtime.saveSubscriptionKey("opencode-go", undefined, "Round", "sk-round-trip");
		const [account] = await runtime.listAccounts();
		const key = account!.key;
		expect(key.startsWith("subscription-opencode-go-")).toBe(true);
		expect(await runtime.listSavedKeys("opencode-go")).toHaveLength(1);

		await runtime.trashAccount(key);
		await runtime.purgeAccount(key);
		expect(await runtime.listAccounts({ includeTrashed: true })).toEqual([]);
		expect(await runtime.listSavedKeys("opencode-go")).toEqual([]);

		// 投影不会再从已删除的 key 记录生成账号。
		await runtime.saveSettings(runtime.settings);
		expect(await runtime.listAccounts({ includeTrashed: true })).toEqual([]);
	});

	it("imports legacy auth files only once and keeps a purged account deleted across restarts", async () => {
		await writeFile(path.join(root, "codex-legacy.json"), JSON.stringify({ type: "codex", access_token: "legacy-token" }));
		const first = createRuntime({ authDir: root });
		await first.runtime.initialize();
		expect((await first.accounts.list("codex")).map((account) => account.key)).toEqual(["codex-legacy.json"]);
		expect(first.params.get(LEGACY_ACCOUNT_IMPORT_STATE_PARAM)).toMatchObject({ completed: true });
		first.runtime.shutdown();

		// 模拟重启后新增的旧文件：完成标记已落库，不再扫描目录。
		await writeFile(path.join(root, "codex-added-later.json"), JSON.stringify({ type: "codex", access_token: "legacy-token-2" }));
		const second = createRuntime({ authDir: root, params: first.params, accounts: first.accounts });
		await second.runtime.initialize();
		expect((await second.accounts.list()).map((account) => account.key)).toEqual(["codex-legacy.json"]);
		second.runtime.shutdown();
	});

	it("deletes the legacy cold backup when an account is purged and keeps it deleted after a restart", async () => {
		const first = createRuntime({ authDir: root });
		await first.runtime.initialize();
		await first.runtime.addCommandCodeAccount("cc-backup-key", "Backup");
		const [account] = await first.runtime.listAccounts();
		const key = account!.key;
		const trash = path.join(root, ".trash");
		await mkdir(trash, { recursive: true });
		await writeFile(path.join(root, key), "{}");
		await writeFile(path.join(trash, `1700000000000-${key}`), "{}");

		await first.runtime.trashAccount(account!.auth_index);
		await first.runtime.purgeAccount(account!.auth_index);
		await expect(readFile(path.join(root, key), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		await expect(readFile(path.join(trash, `1700000000000-${key}`), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
		expect(await first.runtime.listAccounts({ includeTrashed: true })).toEqual([]);
		first.runtime.shutdown();

		const second = createRuntime({ authDir: root, params: first.params, accounts: first.accounts });
		await second.runtime.initialize();
		expect(await second.runtime.listAccounts({ includeTrashed: true })).toEqual([]);
		second.runtime.shutdown();
	});

	it("reports a missing account after it has been purged", async () => {
		const { runtime } = createRuntime({ authDir: root });
		await runtime.addCommandCodeAccount("cc-gone-key", "Gone");
		const [account] = await runtime.listAccounts();
		await runtime.trashAccount(account!.auth_index);
		await runtime.purgeAccount(account!.auth_index);
		await expect(runtime.purgeAccount(account!.auth_index)).rejects.toThrow("订阅账号不存在");
		await expect(runtime.restoreAccount(account!.auth_index)).rejects.toThrow("订阅账号不存在");
	});

	it("回写额度接口的 whoami 邮箱，让 Usage 能按真实账号身份归组", async () => {
		const adapter = {
			source: "commandcode",
			auth: { source: "commandcode", ensureCredential: async () => "cc-key", refresh: async () => undefined },
		} as unknown as SubscriptionProviderAdapter;
		const providers: SubscriptionProviderLookup = {
			get: (source) => (source === "commandcode" ? adapter : undefined),
			list: () => [adapter],
		};
		const { runtime, accounts } = createRuntime({ authDir: root, providers: providers });
		await runtime.addCommandCodeAccount("cc-whoami-key", "CommandCode");
		const [before] = await accounts.list("commandcode");
		expect(before?.email).toBeUndefined();

		// 周期刷新按 credits / subscription / whoami 的顺序打上游；邮箱来自 whoami。
		const restore = stubUpstream([
			{
				status: 200,
				body: {
					credits: { monthlyCredits: 70, purchasedCredits: 0 },
					windowLimits: { fiveHour: { used: 5, cap: 10, resetAt: Date.parse("2026-11-01T06:00:00Z") } },
				},
			},
			{ status: 200, body: { success: true, data: { planId: "goat" } } },
			{ status: 200, body: { success: true, user: { email: "370561786@qq.com" }, org: null } },
		]);
		try {
			await (runtime as unknown as { _refreshQuotaSnapshots(): Promise<void> })._refreshQuotaSnapshots();
		} finally {
			restore();
		}

		const [after] = await accounts.list("commandcode");
		expect(after?.email).toBe("370561786@qq.com");
		runtime.shutdown();
	});

	it("额度接口判定凭据失效时刷新一次再重试，凭据作废后能立刻自愈", async () => {
		// 生产现象：账号上的 expired 还有十天，上游已经作废 access token（同一账号在
		// 别处重新登录会轮换 refresh token）。额度路径原先没有推理路径的刷新重试，
		// 于是一次作废就让额度卡片一直 401 到本地到期时间。
		const accounts = new SubscriptionAccountStore({
			persistence: new MemorySubscriptionAccountPersistence(),
			authDir: root,
		});
		let refreshes = 0;
		const auth = {
			source: "codex" as const,
			ensureCredential: async (account: SubscriptionAccount): Promise<string> => String(account.raw["access_token"]),
			refresh: async (account: SubscriptionAccount): Promise<void> => {
				refreshes += 1;
				// 刷新只写库，不更新手里的账号快照：重试必须重新读行才能拿到新 token。
				await accounts.writeRaw(account.key, { ...account.raw, access_token: "fresh-token" });
			},
		};
		const adapter = {
			source: "codex",
			auth: auth,
			quota: async () => ({ fetchedAt: new Date().toISOString(), windows: [] }),
		} as unknown as SubscriptionProviderAdapter;
		const { runtime } = createRuntime({
			authDir: root,
			accounts: accounts,
			providers: { get: (source) => (source === "codex" ? adapter : undefined), list: () => [adapter] },
		});
		await accounts.writeRaw("codex-retry.json", { type: "codex", access_token: "stale-token" });
		const [account] = await accounts.list("codex");
		const seen: string[] = [];
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (_input: unknown, init?: RequestInit): Promise<Response> => {
			seen.push(new Headers(init?.headers).get("authorization") ?? "");
			if (seen.length === 1) {
				return new Response(JSON.stringify({ error: { code: "token_expired" } }), { status: 401 });
			}
			return new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: 10, limit_window_seconds: 18_000 } } }), {
				status: 200,
			});
		}) as unknown as typeof fetch;
		try {
			const quota = await runtime.getAccountQuota(account!.id);

			expect(refreshes).toBe(1);
			expect(seen).toEqual(["Bearer stale-token", "Bearer fresh-token"]);
			expect(quota.windows).toHaveLength(1);
		} finally {
			globalThis.fetch = originalFetch;
			runtime.shutdown();
		}
	});

	it("刷新凭据也失败时把上游原因和刷新原因一起给出", async () => {
		const accounts = new SubscriptionAccountStore({
			persistence: new MemorySubscriptionAccountPersistence(),
			authDir: root,
		});
		const adapter = {
			source: "codex",
			auth: {
				source: "codex",
				ensureCredential: async (account: SubscriptionAccount): Promise<string> => String(account.raw["access_token"]),
				refresh: async (): Promise<void> => {
					throw new Error("Codex 凭据刷新失败：invalid_grant");
				},
			},
			quota: async () => ({ fetchedAt: new Date().toISOString(), windows: [] }),
		} as unknown as SubscriptionProviderAdapter;
		const { runtime } = createRuntime({
			authDir: root,
			accounts: accounts,
			providers: { get: (source) => (source === "codex" ? adapter : undefined), list: () => [adapter] },
		});
		await accounts.writeRaw("codex-refresh-fail.json", { type: "codex", access_token: "stale-token" });
		const [account] = await accounts.list("codex");
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (): Promise<Response> =>
			new Response(JSON.stringify({ error: { code: "token_expired" } }), { status: 401 })) as unknown as typeof fetch;
		try {
			const failure = await runtime.getAccountQuota(account!.id).catch((error: unknown) => error);
			const message = (failure as Error).message;

			expect(message).toContain("HTTP 401");
			expect(message).toContain("token_expired");
			expect(message).toContain("刷新凭据失败：Codex 凭据刷新失败：invalid_grant");
		} finally {
			globalThis.fetch = originalFetch;
			runtime.shutdown();
		}
	});

	it("额度刷新识别 CommandCode 订阅已取消并禁用账号，续订恢复后重新启用", async () => {
		const adapter = {
			source: "commandcode",
			displayName: "CommandCode",
			auth: { source: "commandcode", ensureCredential: async () => "cc-cancel-key", refresh: async () => undefined },
		} as unknown as SubscriptionProviderAdapter;
		const { runtime } = createRuntime({
			authDir: root,
			providers: { get: (source) => (source === "commandcode" ? adapter : undefined), list: () => [adapter] },
		});
		await runtime.addCommandCodeAccount("cc-cancel-key", "Canceled");
		const refreshQuota = (subscriptionBody: unknown) => {
			const restore = stubUpstream([
				{
					status: 200,
					body: {
						credits: { monthlyCredits: 70, purchasedCredits: 0 },
						windowLimits: { fiveHour: { used: 5, cap: 10, resetAt: Date.parse("2026-11-01T06:00:00Z") } },
					},
				},
				{ status: 200, body: subscriptionBody },
				{ status: 200, body: { success: true, user: { email: "ops@example.com" }, org: null } },
			]);
			return (runtime as unknown as { _refreshQuotaSnapshots(): Promise<void> })._refreshQuotaSnapshots().finally(restore);
		};

		await refreshQuota({ success: true, data: null });
		const [canceled] = await runtime.listAccounts();
		expect(canceled).toMatchObject({ disabled: true, status: "disabled (subscription canceled)" });
		expect(canceled?.subscription_state).toBe("canceled");
		expect(runtime.logs().entries.some((entry) => entry.message.includes("订阅已取消"))).toBe(true);

		// 续订成功后供应商状态回到 active；自动禁用的账号要能恢复调度，不能永久停着。
		await refreshQuota({ success: true, data: { planId: "goat" } });
		const [renewed] = await runtime.listAccounts();
		expect(renewed).toMatchObject({ disabled: false, status: null, subscription_state: null });
		expect(renewed?.health.last_error).toBeNull();
		runtime.shutdown();
	});

	it("OpenCode 取消续订时只显示未订阅（仍可调度），到期结束后才禁用，续订后恢复", async () => {
		const adapter = {
			source: "opencode-go",
			displayName: "OpenCode Go",
			auth: { source: "opencode-go", ensureCredential: async () => "sk-opencode", refresh: async () => undefined },
		} as unknown as SubscriptionProviderAdapter;
		const { runtime } = createRuntime({
			authDir: root,
			providers: { get: (source) => (source === "opencode-go" ? adapter : undefined), list: () => [adapter] },
		});
		await runtime.saveSubscriptionKey("opencode-go", undefined, "Round", "sk-opencode");
		// usage 给出可展示窗口；订阅状态由 go-status 决定（usage 失败会让归一化抛错）。
		const refreshQuota = (goStatusBody: unknown) => {
			const restore = stubUpstream([
				{ status: 200, body: { usage: { rolling: { percent: 50, resetsAt: "2026-12-27T00:00:00Z" }, weekly: { percent: 30 } } } },
				{ status: 200, body: goStatusBody },
			]);
			return (runtime as unknown as { _refreshQuotaSnapshots(): Promise<void> })._refreshQuotaSnapshots().finally(restore);
		};

		await refreshQuota({ product: "go", access: {}, cancelAtPeriodEnd: true });
		const [canceling] = await runtime.listAccounts();
		expect(canceling).toMatchObject({ disabled: false, status: null, subscription_state: "canceling" });

		await refreshQuota({ product: "go", access: null });
		const [canceled] = await runtime.listAccounts();
		expect(canceled).toMatchObject({
			disabled: true,
			status: "disabled (subscription canceled)",
			subscription_state: "canceled",
		});

		await refreshQuota({ product: "go", access: {} });
		const [renewed] = await runtime.listAccounts();
		expect(renewed).toMatchObject({ disabled: false, status: null, subscription_state: null });
		runtime.shutdown();
	});

	it("点开号卡查额度时发现订阅已取消，同样更新账号状态", async () => {
		const adapter = {
			source: "commandcode",
			displayName: "CommandCode",
			auth: { source: "commandcode", ensureCredential: async () => "cc-card-key", refresh: async () => undefined },
			quota: async () => ({ fetchedAt: new Date().toISOString() }),
		} as unknown as SubscriptionProviderAdapter;
		const { runtime } = createRuntime({
			authDir: root,
			providers: { get: (source) => (source === "commandcode" ? adapter : undefined), list: () => [adapter] },
		});
		await runtime.addCommandCodeAccount("cc-card-key", "Card");
		const [account] = await runtime.listAccounts();
		const restore = stubUpstream([
			{ status: 200, body: { credits: { monthlyCredits: 0, purchasedCredits: 0 }, windowLimits: {} } },
			{ status: 200, body: { success: true, data: null } },
			{ status: 200, body: { success: true, user: { email: "ops@example.com" }, org: null } },
		]);
		try {
			const quota = await runtime.getAccountQuota(account!.auth_index);
			expect(quota.subscription_state).toBe("canceled");
		} finally {
			restore();
		}
		const [canceled] = await runtime.listAccounts();
		expect(canceled).toMatchObject({ disabled: true, status: "disabled (subscription canceled)" });
		runtime.shutdown();
	});
});

describe("SubscriptionRuntimeManager account health", () => {
	it("账号列表带上冷却与最近错误，成功一次后清空", async () => {
		const adapter = commandCodeAdapter();
		const { runtime } = createRuntime({
			authDir: root,
			providers: { get: (source) => (source === "commandcode" ? adapter : undefined), list: () => [adapter] },
		});
		await runtime.addCommandCodeAccount("cc-health-key", "Health");
		const [fresh] = await runtime.listAccounts();
		// 新账号没有任何当前问题：界面据此不渲染状态行。
		expect(fresh?.health).toEqual({
			exhausted_until: null,
			exhausted_reason: null,
			cooldown_until: null,
			cooldown_reason: null,
			cooldown_status: null,
			cooldown_kind: null,
			cooldown_model: null,
			last_error: null,
		});

		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-11-29T00:00:00Z"));
			const restoreFailure = stubUpstream([{ status: 429, body: { error: { message: "rate limit exceeded for model" } } }]);
			try {
				// 只有一个账号时，429 之后没有别的账号可换，错误原样回给调用方；健康事实仍然记在账号上。
				const failed = await runtime.bridge.execute(HEALTH_REQUEST);
				expect(failed.response.status).toBe(429);
			} finally {
				restoreFailure();
			}
			const [limited] = await runtime.listAccounts();
			expect(limited?.health.last_error?.status).toBe(429);
			expect(limited?.health.last_error?.kind).toBe("rate_limit");
			expect(limited?.health.last_error?.detail).toContain("rate limit exceeded");
			expect(limited?.health.cooldown_status).toBe(429);
			expect(limited?.health.cooldown_kind).toBe("rate_limit");
			// 冷却截止时间是绝对时间，界面自己算倒计时。
			expect(limited?.health.cooldown_until).toBe(new Date("2026-11-29T00:00:30Z").toISOString());

			// 冷却结束后同一个账号成功一次：卡片上的「当前错误」必须消失。
			jest.setSystemTime(new Date("2026-11-29T00:01:00Z"));
			const restoreSuccess = stubUpstream([{ status: 200, body: { id: "resp-ok", output: [] } }]);
			try {
				await runtime.bridge.execute(HEALTH_REQUEST);
			} finally {
				restoreSuccess();
			}
			const [recovered] = await runtime.listAccounts();
			expect(recovered?.health.last_error).toBeNull();
			expect(recovered?.health.cooldown_until).toBeNull();
		} finally {
			jest.useRealTimers();
		}
		runtime.shutdown();
	});
});

describe("SubscriptionRuntimeManager account editing", () => {
	it("updates the display name, email, weight and priority and clears the display name with null", async () => {
		const { runtime, accounts } = createRuntime({ authDir: root });
		await accounts.writeRaw("codex-edit.json", { type: "codex", access_token: "stale-token" });
		const [account] = await runtime.listAccounts();
		expect(account?.display_name).toBeNull();

		await runtime.updateAccount(account!.auth_index, {
			displayName: "  主账号  ",
			email: "owner@example.com",
			weight: 3,
			priority: 2,
		});

		const [updated] = await runtime.listAccounts();
		expect(updated).toMatchObject({
			display_name: "主账号",
			email: "owner@example.com",
			weight: 3,
			priority: 2,
		});

		await runtime.updateAccount(account!.auth_index, { displayName: null });
		expect((await runtime.listAccounts())[0]?.display_name).toBeNull();
		runtime.shutdown();
	});

	it("rotates an OpenCode Go API key through the encrypted record and keeps the account identity", async () => {
		const { runtime, accounts } = createRuntime({ authDir: root });
		await runtime.saveSubscriptionKey("opencode-go", undefined, "Round", "sk-round-old");
		const [account] = await runtime.listAccounts();
		await runtime.updateAccount(account!.auth_index, { displayName: "Round main", apiKey: "sk-round-new" });

		const [updated] = await runtime.listAccounts();
		expect(updated?.auth_index).toBe(account!.auth_index);
		expect(updated?.key).toBe(account!.key);
		expect(updated?.display_name).toBe("Round main");
		expect((await accounts.findById(account!.auth_index))?.raw["api_key"]).toBe("sk-round-new");
		expect(await runtime.listSavedKeys("opencode-go")).toEqual([expect.objectContaining({ label: "Round" })]);
		runtime.shutdown();
	});

	it("rotates a managed CommandCode key, carries admin fields to the new account and trashes the old row", async () => {
		const { runtime } = createRuntime({ authDir: root });
		await runtime.addCommandCodeAccount("cc-old-key", "CommandCode Original");
		const [original] = await runtime.listAccounts();

		await runtime.updateAccount(original!.auth_index, {
			displayName: "主号",
			email: "owner@example.com",
			weight: 4,
			priority: 2,
			apiKey: "cc-new-key",
		});

		const [updated] = await runtime.listAccounts();
		expect(updated?.auth_index).not.toBe(original!.auth_index);
		expect(updated).toMatchObject({
			provider: "commandcode",
			display_name: "主号",
			email: "owner@example.com",
			weight: 4,
			priority: 2,
		});
		expect(updated?.label).toBe("CommandCode Original");
		expect((await runtime.listAccounts({ includeTrashed: true })).filter((row) => row.trashed)).toHaveLength(1);
		expect((await runtime.listCommandCodeAccounts())[0]?.label).toBe("CommandCode Original");
		runtime.shutdown();
	});

	it("rejects API key changes for OAuth accounts", async () => {
		const { runtime, accounts } = createRuntime({ authDir: root });
		await accounts.writeRaw("codex-no-key-edit.json", { type: "codex", access_token: "stale-token" });
		const [account] = await runtime.listAccounts();
		await expect(runtime.updateAccount(account!.auth_index, { apiKey: "sk-not-oauth" })).rejects.toThrow(
			"OAuth 订阅账号的凭据需通过重新登录更新",
		);
		expect((await accounts.findById(account!.auth_index))?.raw["api_key"]).toBeUndefined();
		runtime.shutdown();
	});
});

describe("SubscriptionRuntimeManager quota snapshot persistence", () => {
	/** CommandCode 账户接口的 credits 响应：窗口按 used/cap/resetAt 原始字段给出。 */
	const creditsBody = (monthlyCredits: number) => ({
		credits: { monthlyCredits: monthlyCredits, purchasedCredits: 0 },
		windowLimits: {
			fiveHour: { used: 5, cap: 10, resetAt: Date.parse("2026-11-01T06:00:00Z") },
			weekly: { used: 10, cap: 40, resetAt: Date.parse("2026-12-01T00:00:00Z") },
		},
	});

	it("额度接口缺省返回落库的存量快照，只有 refresh 才穿透上游并更新快照", async () => {
		const snapshots = new MemorySubscriptionQuotaSnapshotPersistence();
		const adapter = commandCodeAdapter();
		const { runtime, accounts } = createRuntime({
			authDir: root,
			providers: { get: () => adapter, list: () => [adapter] },
			quotaSnapshot: snapshots,
		});
		await accounts.writeRaw("quota-account.json", { type: "commandcode", api_key: "test-key" });
		const account = await accounts.findByKey("quota-account.json", "commandcode");
		expect(account).toBeDefined();

		// 没有存量：穿透上游一次，成功后落库。
		let restore = stubUpstream([{ status: 200, body: creditsBody(70) }]);
		const first = await runtime.getAccountQuota(account!.id);
		restore();
		expect(first.windows.length).toBeGreaterThan(0);
		expect(await snapshots.get(account!.id)).toEqual(first);

		// 有存量：直接返回，不发出上游请求。
		let upstreamCalls = 0;
		const original = globalThis.fetch;
		globalThis.fetch = (async () => {
			upstreamCalls += 1;
			return new Response("{}", { status: 500 });
		}) as unknown as typeof fetch;
		const second = await runtime.getAccountQuota(account!.id);
		globalThis.fetch = original;
		expect(upstreamCalls).toBe(0);
		expect(second).toEqual(first);

		// refresh：穿透上游取真实数字，并用新结果覆盖存量快照。
		restore = stubUpstream([{ status: 200, body: creditsBody(10) }]);
		const third = await runtime.getAccountQuota(account!.id, { refresh: true });
		restore();
		expect(third).not.toEqual(first);
		expect(await snapshots.get(account!.id)).toEqual(third);
		runtime.shutdown();
	});
});
