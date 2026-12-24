import { describe, expect, it, vi } from "vitest";
import { createRemoteFilterChoices } from "./UiRemoteFilterChoices";

describe("远程表头候选", () => {
	it("按部署合并多页，翻页失败重试同一页，最后一页停止请求", async () => {
		const pages: number[] = [];
		const remote = createRemoteFilterChoices({
			kind: "remote",
			search: async (_, page) => {
				pages.push(page);
				if (pages.length === 2) throw new Error("unavailable");
				return { options: (page === 1 ? ["A", "B"] : ["B", "C"]).map((value) => ({ label: value, value })), hasMore: page === 1 };
			},
		});
		await Promise.all([remote.load(), remote.load()]);
		await remote.load();
		expect(remote.state.failed).toBe(true);
		expect(remote.state.options.map((o) => o.value)).toEqual(["A", "B"]);
		await remote.load();
		await remote.load();
		expect(remote.state.options.map((o) => o.value)).toEqual(["A", "B", "C"]);
		expect(pages).toEqual([1, 2, 2]);
	});
	it("换搜索词时立即中止旧页，迟到的结果不覆盖新搜索，关闭时取消待发请求", async () => {
		vi.useFakeTimers();
		const calls: string[] = [];
		let first: AbortSignal | undefined;
		const remote = createRemoteFilterChoices({
			kind: "remote",
			search: async (term, page, signal) => {
				calls.push(term + page);
				if (!term) {
					first = signal;
					await new Promise((resolve) => setTimeout(resolve, 500));
				}
				return [{ label: term, value: term }];
			},
		});
		try {
			const old = remote.load();
			remote.search("new");
			expect(first?.aborted).toBe(true);
			await vi.advanceTimersByTimeAsync(500);
			await old;
			expect(remote.state.options.map((o) => o.value)).toEqual(["new"]);
			remote.search("cancel");
			remote.dispose();
			await vi.runAllTimersAsync();
			expect(calls).toEqual(["1", "new1"]);
		} finally {
			vi.useRealTimers();
		}
	});
});
