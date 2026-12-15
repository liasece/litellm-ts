/**
 * DevEco Code 登录/刷新的离线测试。
 *
 * 覆盖回调解析、tempToken→JWT→access token、实名重试、非大陆账号拒绝、
 * state 校验与 JWT 刷新写回；全部使用桩 fetch 与内存账号仓库。
 */

import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SubscriptionAccountStore } from "../accountStore";
import { MemorySubscriptionAccountPersistence } from "../accountPersistence";
import type { SubscriptionAccount } from "../types";
import { createDevecoAuth, parseDevecoCallbackInput } from "./deveco";

/** 测试账号。 */
function account(raw: Record<string, unknown>, key = "deveco-user.json"): SubscriptionAccount {
	return {
		id: "acct-deveco",
		source: "deveco",
		key: key,
		disabled: false,
		weight: 1,
		raw: raw,
		expiresAt: typeof raw["expired"] === "string" ? Date.parse(raw["expired"]) : undefined,
	};
}

/** 内存账号仓库。 */
function fakeStore(initial: Record<string, Record<string, unknown>>): SubscriptionAccountStore & {
	files: Map<string, Record<string, unknown>>;
} {
	const files = new Map(Object.entries(initial).map(([key, value]) => [key, { ...value }]));
	const locks = new Map<string, Promise<unknown>>();
	return {
		files: files,
		list: async () => [],
		readRaw: async (key: string) => ({ ...(files.get(key) ?? {}) }),
		writeRaw: async (key: string, raw: Record<string, unknown>) => {
			files.set(key, { ...raw });
		},
		withAccountLock: async <T>(key: string, _timeout: number, action: () => Promise<T>): Promise<T> => {
			const previous = locks.get(key) ?? Promise.resolve();
			const next = previous.then(action, action);
			locks.set(
				key,
				next.then(
					() => undefined,
					() => undefined,
				),
			);
			return await next;
		},
	} as unknown as SubscriptionAccountStore & { files: Map<string, Record<string, unknown>> };
}

/** 生成不校验签名的 JWT。 */
function jwt(claims: Record<string, unknown>): string {
	const header = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
	const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return `${header}.${payload}.sig`;
}

/** 一次被记录的请求。 */
interface Call {
	readonly url: string;
	readonly headers: Record<string, string>;
}

/** 按顺序返回响应的 fetch。 */
function stubFetch(responses: readonly Response[]): { calls: Call[]; fetchImpl: typeof fetch } {
	const calls: Call[] = [];
	const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
		calls.push({ url: String(input), headers: { ...(init?.headers as Record<string, string>) } });
		const response = responses[calls.length - 1];
		if (!response) {
			throw new Error(`意外的请求 ${calls.length}`);
		}
		return response.clone();
	}) as unknown as typeof fetch;
	return { calls: calls, fetchImpl: fetchImpl };
}

/** 构造 jwToken/check 成功响应。 */
function tokenResponse(overrides: Record<string, unknown> = {}): Response {
	return new Response(
		JSON.stringify({
			status: true,
			userInfo: {
				accessToken: "access-new",
				nationalCode: "CN",
				realName: true,
				...overrides,
			},
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

describe("parseDevecoCallbackInput", () => {
	it("接受登录助手打印的键值行、完整 URL、JSON 与裸 token", () => {
		expect(parseDevecoCallbackInput("tempToken=abc&siteId=1&code=st")).toEqual({
			tempToken: "abc",
			siteId: "1",
			code: "st",
		});
		expect(parseDevecoCallbackInput("https://x/callback?tempToken=abc&siteId=1&code=st")).toEqual({
			tempToken: "abc",
			siteId: "1",
			code: "st",
		});
		expect(parseDevecoCallbackInput('{"tempToken":"abc","siteId":"1","code":"st"}')).toEqual({
			tempToken: "abc",
			siteId: "1",
			code: "st",
		});
		expect(parseDevecoCallbackInput("abc")).toEqual({ tempToken: "abc" });
	});

	it("拒绝空输入与缺 tempToken 的键值行", () => {
		expect(() => parseDevecoCallbackInput("  ")).toThrow("请粘贴");
		expect(() => parseDevecoCallbackInput("siteId=1")).toThrow("缺少 tempToken");
	});

	it("从登录助手的完整终端输出中提取 tempToken 行", () => {
		const output = [
			"",
			"登录回调已收到。把下面这一整行粘贴回 LiteLLM Dashboard：",
			"",
			"tempToken=abc&siteId=1&code=st",
			"",
			"这一行是敏感凭据，不要发到聊天、工单或日志里。",
		].join("\n");
		expect(parseDevecoCallbackInput(output)).toEqual({
			tempToken: "abc",
			siteId: "1",
			code: "st",
		});
	});
});

describe("DevecoAuth", () => {
	it("登录时用 tempToken 换 JWT 再换 access token 并写回账号", async () => {
		const token = jwt({ userId: "u-1", userName: "user@example.com" });
		const stub = stubFetch([new Response(token, { status: 200 }), tokenResponse()]);
		const store = fakeStore({});
		const auth = createDevecoAuth({
			accounts: store,
			fetch: stub.fetchImpl,
			now: () => Date.parse("2026-12-14T00:00:00Z"),
		});
		const session = await auth.startLogin!();
		expect(session.url).toContain("appid=1008");
		expect(session.output?.join("\n")).toContain("{origin}/ui/deveco-login-helper.mjs");
		const state = new URL(session.url!).searchParams.get("code");
		const result = await auth.submitLoginInput!(session.id, `tempToken=temp-1&siteId=1&code=${state}`);
		expect(result.state).toBe("success");
		const written = store.files.get("deveco-u-1.json");
		expect(written).toMatchObject({
			type: "deveco",
			access_token: "access-new",
			jwt_token: token,
			user_id: "u-1",
			user_name: "user@example.com",
			email: "user@example.com",
			national_code: "CN",
			real_name: true,
		});
		expect(written?.["expired"]).toBe("2026-12-14T00:30:00Z");
		expect(stub.calls[0]?.url).toContain("tempToken=temp-1");
		expect(stub.calls[1]?.headers["jwtToken"]).toBe(token);
		expect(stub.calls[1]?.headers["refresh"]).toBe("false");
	});

	it("首次校验 realName=false 时用 refresh=true 重查一次", async () => {
		const token = jwt({ userId: "u-2" });
		const stub = stubFetch([
			new Response(token, { status: 200 }),
			tokenResponse({ realName: false }),
			tokenResponse({ realName: true }),
		]);
		const auth = createDevecoAuth({ accounts: fakeStore({}), fetch: stub.fetchImpl });
		const session = await auth.startLogin!();
		const state = new URL(session.url!).searchParams.get("code");
		const result = await auth.submitLoginInput!(session.id, `tempToken=t&siteId=1&code=${state}`);
		expect(result.state).toBe("success");
		expect(stub.calls).toHaveLength(3);
		expect(stub.calls[2]?.headers["refresh"]).toBe("true");
	});

	it("本机已经换好的 JWT 直接校验，不再请求 temptoken/check", async () => {
		const token = jwt({ userId: "u-jwt", userName: "jwt-user@example.com" });
		const stub = stubFetch([tokenResponse()]);
		const store = fakeStore({});
		const auth = createDevecoAuth({ accounts: store, fetch: stub.fetchImpl });
		const session = await auth.startLogin!();
		const state = new URL(session.url!).searchParams.get("code");
		const result = await auth.submitLoginInput!(session.id, `tempToken=${token}&siteId=1&code=${state}`);
		expect(result.state).toBe("success");
		expect(stub.calls).toHaveLength(1);
		expect(stub.calls[0]?.url).toContain("jwToken/check");
		expect(stub.calls[0]?.headers["jwtToken"]).toBe(token);
		expect(store.files.get("deveco-u-jwt.json")).toMatchObject({ jwt_token: token, access_token: "access-new" });
	});

	it("登录写回真实账号仓库时使用带 .json 后缀的合法键", async () => {
		const token = jwt({ userId: "u-store" });
		const stub = stubFetch([tokenResponse()]);
		const dir = await mkdtemp(path.join(os.tmpdir(), "deveco-auth-"));
		try {
			const store = new SubscriptionAccountStore({
				persistence: new MemorySubscriptionAccountPersistence(),
				authDir: dir,
			});
			const auth = createDevecoAuth({ accounts: store, fetch: stub.fetchImpl });
			const session = await auth.startLogin!();
			const state = new URL(session.url!).searchParams.get("code");
			const result = await auth.submitLoginInput!(session.id, `tempToken=${token}&siteId=1&code=${state}`);
			expect(result.state).toBe("success");
			const accounts = await store.list("deveco");
			expect(accounts.map((item) => item.key)).toEqual(["deveco-u-store.json"]);
			expect(accounts[0]?.raw["jwt_token"]).toBe(token);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("拒绝非中国大陆账号", async () => {
		const token = jwt({ userId: "u-3" });
		const stub = stubFetch([new Response(token, { status: 200 }), tokenResponse({ nationalCode: "US" })]);
		const auth = createDevecoAuth({ accounts: fakeStore({}), fetch: stub.fetchImpl });
		const session = await auth.startLogin!();
		const state = new URL(session.url!).searchParams.get("code");
		const result = await auth.submitLoginInput!(session.id, `tempToken=t&siteId=1&code=${state}`);
		expect(result.state).toBe("error");
		expect(result.error).toContain("中国大陆");
	});

	it("拒绝 state 不匹配的回调", async () => {
		const auth = createDevecoAuth({ accounts: fakeStore({}), fetch: stubFetch([]).fetchImpl });
		const session = await auth.startLogin!();
		const result = await auth.submitLoginInput!(session.id, "tempToken=t&siteId=1&code=wrong");
		expect(result.state).toBe("error");
		expect(result.error).toContain("state");
	});

	it("access token 过期时用同一 JWT 刷新并写回", async () => {
		const token = jwt({ userId: "u-4" });
		const store = fakeStore({
			"deveco-u-4.json": {
				type: "deveco",
				access_token: "old",
				jwt_token: token,
				expired: "2026-12-14T00:00:00Z",
			},
		});
		const stub = stubFetch([tokenResponse({ accessToken: "fresh" })]);
		const auth = createDevecoAuth({
			accounts: store,
			fetch: stub.fetchImpl,
			now: () => Date.parse("2026-12-14T00:10:00Z"),
		});
		const credential = await auth.ensureCredential(account(store.files.get("deveco-u-4.json")!, "deveco-u-4.json"));
		expect(credential).toBe("fresh");
		expect(stub.calls[0]?.headers["refresh"]).toBe("true");
		expect(store.files.get("deveco-u-4.json")).toMatchObject({
			access_token: "fresh",
			jwt_token: token,
			expired: "2026-12-14T00:40:00Z",
		});
	});

	it("缺少 JWT 时刷新失败并提示重新登录", async () => {
		const store = fakeStore({
			"deveco-u-5.json": {
				type: "deveco",
				access_token: "old",
				expired: "2026-12-14T00:00:00Z",
			},
		});
		const auth = createDevecoAuth({ accounts: store, now: () => Date.parse("2026-12-14T00:10:00Z") });
		await expect(auth.ensureCredential(account(store.files.get("deveco-u-5.json")!, "deveco-u-5.json"))).rejects.toThrow("重新登录");
	});
});
