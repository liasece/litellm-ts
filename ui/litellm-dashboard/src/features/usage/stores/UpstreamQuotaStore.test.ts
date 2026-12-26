import { expect, it, vi } from "vitest";
import notificationManager from "../../notifications/logic/NotificationManager";
import type { AccountQuota, BuiltInQuotaAccount, UpstreamAccount } from "../data/UpstreamQuotaData";
import { createUpstreamQuotaStore } from "./UpstreamQuotaStore";

vi.mock("../../notifications/logic/NotificationManager", () => ({
	default: { error: vi.fn(), success: vi.fn() },
}));

const ACCOUNT: UpstreamAccount = {
	auth_index: "a1",
	key: "a1.json",
	provider: "opencode-go",
	email: null,
	weight: 1,
};
const QUOTA: AccountQuota = {
	provider: "opencode-go",
	plan: "Go",
	subscription_expires_at: null,
	windows: [],
	balances: [],
	fetched_at: "2026-12-18T00:00:00Z",
};

/** 每次返回新数组与新账号对象：store 会就地回写权重，共享夹具会被上一次用例污染。 */
function fixture(accounts: () => Promise<UpstreamAccount[]>, updateWeight?: (id: string, weight: number | null) => Promise<unknown>) {
	const api = {
		accounts: vi.fn(accounts),
		quota: vi.fn(async () => QUOTA),
		builtIn: vi.fn(async () => [] as BuiltInQuotaAccount[]),
		updateWeight: vi.fn(updateWeight ?? (async () => undefined)),
	};
	return { api, store: createUpstreamQuotaStore(api, null) };
}

it("权重写入成功后重取账号列表，行跟着服务端的结论更新", async () => {
	let calls = 0;
	const { api, store } = fixture(async () => {
		calls++;
		// 第一次是进页面的列表，权重还是旧值；写入成功后重取才拿到服务端结论。
		return [{ ...ACCOUNT, weight: calls === 1 ? 1 : 5 }];
	});
	await store.load();
	expect(store.state.accounts[0].weight).toBe(1);

	const ok = await store.updateAccountWeight("a1", 5);

	expect(ok).toBe(true);
	expect(api.updateWeight).toHaveBeenCalledWith("a1", 5);
	expect(store.state.accounts[0].weight).toBe(5);
	store.dispose();
});

it("权重写入失败时保留旧值并报告真实原因", async () => {
	vi.mocked(notificationManager.error).mockClear();
	const { store } = fixture(
		async () => [{ ...ACCOUNT }],
		async () => {
			throw new Error("订阅账号权重必须在 0-1000000 之间");
		},
	);
	await store.load();

	const ok = await store.updateAccountWeight("a1", 2_000_000);

	expect(ok).toBe(false);
	expect(store.state.accounts[0].weight).toBe(1);
	expect(notificationManager.error).toHaveBeenCalledWith("订阅账号权重必须在 0-1000000 之间");
	store.dispose();
});

it("权重已落库但列表重取失败时，行保留刚写入的权重", async () => {
	let calls = 0;
	const { store } = fixture(async () => {
		calls++;
		if (calls === 1) return [{ ...ACCOUNT }];
		throw new Error("network down");
	});
	await store.load();

	const ok = await store.updateAccountWeight("a1", 7);

	expect(ok).toBe(true);
	expect(store.state.accounts[0].weight).toBe(7);
	store.dispose();
});
