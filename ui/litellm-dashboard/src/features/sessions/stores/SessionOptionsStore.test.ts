import { expect, it, vi } from "vitest";
import type { SessionOptions } from "../support/SessionsModels";
import { createSessionOptionsStore } from "./SessionOptionsStore";

const first = { models: ["model-a"], aliases: ["alias-a"], users: ["member-a"] };
const next = { models: ["model-b"], aliases: ["alias-b"], users: ["member-b"] };

it("同团队并发合并，换团队立即撤下旧候选，已取消的晚响应不能覆盖新团队", async () => {
	let finish!: (value: SessionOptions) => void;
	const slow = new Promise<SessionOptions>((resolve) => {
		finish = resolve;
	});
	const fetchOptions = vi.fn().mockResolvedValueOnce(first).mockReturnValueOnce(slow).mockResolvedValueOnce(next);
	const store = createSessionOptionsStore(fetchOptions);
	await store.load("a");
	expect(store.state.options).toEqual(first);
	const reload = store.load("a");
	await store.load("a");
	expect(fetchOptions).toHaveBeenCalledTimes(2);
	const switching = store.load("b");
	expect(fetchOptions.mock.calls[1][1].aborted).toBe(true);
	expect(store.state.options).toEqual({ models: [], aliases: [], users: [] });
	await switching;
	finish(first);
	await reload;
	expect(store.state).toMatchObject({ options: next, loading: false, failed: false });
	store.dispose();
});

it("失败可重试，离页时取消未完成的请求且不再发布结果", async () => {
	const fetchOptions = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(first).mockResolvedValueOnce(next);
	const store = createSessionOptionsStore(fetchOptions);
	await store.load();
	expect(store.state.failed).toBe(true);
	await store.load();
	expect(store.state).toMatchObject({ options: first, failed: false });
	const pending = store.load();
	store.dispose();
	expect(fetchOptions.mock.calls[2][1].aborted).toBe(true);
	await pending;
	expect(store.state).toMatchObject({ loading: false, options: { models: [], aliases: [], users: [] } });
});

it("超时后能立刻重新读取同一团队，迟到的回包不会撤销重试结果", async () => {
	vi.useFakeTimers();
	try {
		let finish!: (value: SessionOptions) => void;
		const slow = new Promise<SessionOptions>((resolve) => {
			finish = resolve;
		});
		const fetchOptions = vi.fn().mockReturnValueOnce(slow).mockResolvedValueOnce(next);
		const store = createSessionOptionsStore(fetchOptions);
		const pending = store.load("a");
		await vi.advanceTimersByTimeAsync(20000);
		expect(fetchOptions.mock.calls[0][1].aborted).toBe(true);
		expect(store.state).toMatchObject({ failed: true, loading: false });
		await store.load("a");
		finish(first);
		await pending;
		expect(store.state).toMatchObject({ failed: false, options: next });
		store.dispose();
	} finally {
		vi.useRealTimers();
	}
});
