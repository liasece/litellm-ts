import { expect, it, vi } from "vitest";
import { createPrivacyStore } from "./PrivacyStore";
import type { PrivacyApi, PrivacySettings } from "../support/PrivacyModels";

function fixture() {
	const settings: PrivacySettings = {
		enabled: true,
		action: "warn",
		kinds: { DEMO: "block" },
		customWords: [{ value: "样本", kind: "DEMO" }, "test"],
		neverMask: [],
		maskConfiguredSecrets: true,
		failClosed: false,
		retentionDays: 30,
		rules: [],
		shape: false,
		providers: [],
		models: [],
	};
	const api: PrivacyApi = {
		settings: async () => settings,
		updateSettings: vi.fn(async () => settings),
		overview: async (days) => ({
			days,
			summary: { occurrences: 0, distinctValues: 0, requests: 0, unresolved: 0 },
			byClient: [],
			byProvider: [],
			byKind: [],
			series: [],
		}),
		requests: async () => ({ rows: [], hasMore: true }),
		values: async () => ({ rows: [], hasMore: true }),
	};
	return { api, store: createPrivacyStore(api) };
}

it("新增与移除词条保留原有拒绝规则，允许覆盖全局仅统计", async () => {
	const { api, store } = fixture();
	await store.load();
	await store.addCustomWord("新增");
	await store.removeCustomWord("test");
	await store.setKindAction("EMAIL", "mask");
	const typed = { value: "样本", kind: "DEMO" };
	expect(vi.mocked(api.updateSettings).mock.calls.map(([patch]) => patch)).toEqual([
		{ custom_words: [typed, "test", "新增"] },
		{ custom_words: [typed] },
		{ kinds: { DEMO: "block", EMAIL: "mask" } },
	]);
	store.dispose();
});

it("换页签中止旧的追加加载，新列表可继续翻页", async () => {
	const { api, store } = fixture();
	await store.load();
	let pending: AbortSignal | undefined;
	api.requests = (_, signal) =>
		new Promise((resolve) => {
			pending = signal;
			signal?.addEventListener("abort", () => resolve({ rows: [], hasMore: false }));
		});
	const loading = store.loadMore();
	store.setTab("values");
	expect(pending?.aborted).toBe(true);
	await loading;
	expect(store.state.loadingMore).toBe(false);
	expect(store.state.requestsExhausted).toBe(false);
	store.dispose();
});

it("切回已查完的空列表不重复请求，切换区间仍会刷新", async () => {
	const { api, store } = fixture();
	api.requests = vi.fn(async () => ({ rows: [], hasMore: false }));
	await store.load();
	store.setTab("values");
	store.setTab("requests");
	expect(api.requests).toHaveBeenCalledOnce();
	expect(store.state.loading).toBe(false);
	store.setRange(30);
	expect(api.requests).toHaveBeenCalledTimes(2);
	store.dispose();
});
