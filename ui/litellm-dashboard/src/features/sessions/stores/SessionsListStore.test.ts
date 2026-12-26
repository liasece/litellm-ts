import { describe, it, expect, vi, afterEach } from "vitest";
import type { LogsSocketCallbacks } from "../../logs/data/LogsSocketData";
import type { SessionsPage } from "../support/SessionsModels";
import { createSessionsListStore } from "./SessionsListStore";

const page: SessionsPage = { data: [], next_cursor: null, indexing: false };
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("会话列表生命周期", () => {
	it("其它会话的变更通知不会重绘未变的列表，详情仍获得刷新信号", async () => {
		const list = vi
			.fn()
			.mockResolvedValueOnce(page)
			.mockResolvedValue({ ...page, data: [] });
		const store = createSessionsListStore({ list, socket: () => () => {} });
		store.select("limit=30");
		store.start();
		await Promise.resolve();
		await store.refresh();
		expect(store.state.page?.data).toBe(page.data);
		expect(store.state.revision).toBe(2);
		store.dispose();
	});
	it("切换筛选中止旧请求，迟到的结果既不能覆盖当前游标也不触发详情刷新", async () => {
		let resolve!: (value: SessionsPage) => void;
		const delayed = new Promise<SessionsPage>((done) => {
			resolve = done;
		});
		const list = vi
			.fn()
			.mockReturnValueOnce(delayed)
			.mockResolvedValueOnce({ ...page, next_cursor: "correct" });
		const store = createSessionsListStore({ list, socket: () => () => {} });
		store.select("limit=30");
		store.start();
		store.select("limit=30&status=idle");
		expect(list.mock.calls[0]![1].aborted).toBe(true);
		resolve({ ...page, next_cursor: "stale" });
		await delayed;
		await Promise.resolve();
		expect(store.state.page?.next_cursor).toBe("correct");
		expect(store.state.revision).toBe(1);
		store.dispose();
	});
	it("补历史期间主动回查，完成后只按通知合并刷新并在隐藏时暂停", async () => {
		vi.useFakeTimers();
		const doc = Object.assign(new EventTarget(), { hidden: false });
		vi.stubGlobal("document", doc);
		let channel!: LogsSocketCallbacks;
		const close = vi.fn();
		const list = vi
			.fn()
			.mockResolvedValueOnce({ ...page, indexing: true })
			.mockResolvedValue(page);
		const store = createSessionsListStore({
			list,
			socket: (callbacks) => {
				channel = callbacks;
				return close;
			},
		});
		store.select("cursor=second&limit=30");
		store.start();
		channel.open();
		await vi.advanceTimersByTimeAsync(5000);
		expect(list).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(120000);
		expect(list).toHaveBeenCalledTimes(2);
		channel.frame({ type: "logs_changed" });
		await vi.advanceTimersByTimeAsync(0);
		channel.frame({ type: "logs_changed" });
		channel.frame({ type: "logs_changed" });
		// 调整实时跟踪间隔应重排当前待处理的通知，历史补齐仍使用独立的间隔。
		store.setIntervalMs(2000);
		await vi.advanceTimersByTimeAsync(1999);
		expect(list).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(list).toHaveBeenCalledTimes(4);
		channel.frame({ type: "logs_changed" });
		doc.hidden = true;
		doc.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(120000);
		expect(list).toHaveBeenCalledTimes(4);
		expect(close).toHaveBeenCalledTimes(1);
		doc.hidden = false;
		doc.dispatchEvent(new Event("visibilitychange"));
		channel.open();
		await vi.advanceTimersByTimeAsync(0);
		expect(list).toHaveBeenCalledTimes(5);
		expect(list).toHaveBeenLastCalledWith("cursor=second&limit=30", expect.any(AbortSignal));
		store.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});
	it("实时通道持续连接失败期间，重试不会推迟兜底查询", async () => {
		vi.useFakeTimers();
		const list = vi.fn().mockResolvedValue(page);
		const store = createSessionsListStore({
			list,
			socket: () => {
				throw new Error("offline");
			},
		});
		store.select("limit=30");
		store.start();
		await vi.advanceTimersByTimeAsync(60001);
		expect(list).toHaveBeenCalledTimes(2);
		store.dispose();
		expect(vi.getTimerCount()).toBe(0);
	});
	it("静默刷新失败保留本页，手动刷新成功后恢复", async () => {
		const list = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(new Error("offline")).mockResolvedValue(page);
		const store = createSessionsListStore({ list, socket: () => () => {} });
		store.select("limit=30");
		store.start();
		await Promise.resolve();
		await store.refresh();
		expect(store.state.failed).toBe(true);
		expect(store.state.page).toBe(page);
		await store.refresh();
		expect(store.state.failed).toBe(false);
		store.dispose();
	});
});
