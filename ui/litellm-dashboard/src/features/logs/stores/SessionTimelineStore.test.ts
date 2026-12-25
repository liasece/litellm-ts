import { describe, expect, it, vi } from "vitest";
import { createSessionTimelineStore } from "./SessionTimelineStore";
import { parseSessionTimeline, parseSessionTimelineUpdate } from "../data/SessionTimelineData";
import type { SessionTimelineApi, TimelineSocketCallbacks, SessionLineageBranch } from "../data/SessionTimelineData";
import type { SessionTimelineEvent, SessionTimelineResponse } from "../support/SessionTimelineModels";

function event(id: string, branchId: string, timestamp: string): SessionTimelineEvent {
	return {
		id,
		branch_id: branchId,
		request_id: id,
		role: "user",
		label: "用户输入",
		timestamp,
		model: "test",
		content: id,
	};
}

const response: SessionTimelineResponse = {
	data: [
		event("main-1", "main", "2026-01-01T00:00:00.000Z"),
		event("side-1", "side", "2026-01-01T00:00:01.000Z"),
		event("main-2", "main", "2026-01-01T00:00:02.000Z"),
	],
	branches: [
		{ id: "main", label: "主会话", request_count: 2, message_count: 9, event_count: 2 },
		{ id: "side", label: "建议", request_count: 1, message_count: 2, event_count: 1 },
	],
	summary: {
		keys: [],
		request_count: 3,
		event_count: 3,
		total_spend: 0,
		total_tokens: 0,
		duration_seconds: 2,
		start_time: "2026-01-01T00:00:00.000Z",
		end_time: "2026-01-01T00:00:02.000Z",
	},
	window: { returned_requests: 3, total_requests: 3, has_more: false, before: null, after: null, limit: 50 },
};

describe("SessionTimelineStore branches", () => {
	it.each([true, false])("跨页修改 system 仍保留同一归属，其他消息分支不跟随合并 (最新优先 %s)", async (newest) => {
		const page = (tab: string, id: string) => ({
			...response,
			data: [{ ...event(id, tab, "2026-01-01T00:00:01.000Z"), lineage_branch_id: "b_main" }],
			branches: [{ id: tab, label: tab, request_count: 1, message_count: 3, event_count: 1 }],
			window: { ...response.window!, has_more: true, before: "older", after: "newer" },
		});
		const second = page("changed", "second");
		second.data.push({ ...event("different", "side", "2026-01-01T00:00:02.000Z"), lineage_branch_id: "b_other" });
		second.branches.push({ ...second.branches[0]!, id: "side", label: "side" });
		const store = createSessionTimelineStore({
			api: { readTimeline: async (_group, _team, params) => (params?.before || params?.after ? second : page("original", "first")) },
			socket: () => () => {},
		});
		store.bind({ type: "session_id", id: "example" }, undefined);
		await store.refresh();
		if (!newest) await store.setNewestFirst(false);
		if (newest) await store.loadEarlier();
		else await store.loadLater();
		expect(store.branches.value.map((branch) => [branch.id, branch.request_count])).toEqual([
			["original", 2],
			["side", 1],
		]);
		expect(store.displayed.value.map((item) => item.request_id)).toEqual(["first", "second"]);
		store.setBranch("side");
		expect(store.displayed.value.map((item) => item.request_id)).toEqual(["different"]);
		store.dispose();
	});
	it("压缩辅助卡片与普通回答的压缩提示经过快照和实时更新后仍可追溯", () => {
		const audit = {
			...event("compact", "auxiliary", "2026-01-01T00:00:03.000Z"),
			role: "request",
			auxiliary: { kind: "compact", total_tokens: 500, spend: 0.05 },
		};
		const result = parseSessionTimeline({ ...response, data: [audit] });
		expect(result.data[0]?.auxiliary).toEqual(audit.auxiliary);
		const update = parseSessionTimelineUpdate({
			summary: response.summary,
			active_requests: [],
			upsert: [
				{ ...response.data[0], context_transition: "source" },
				{ ...response.data[2], context_transition: "continuation" },
			],
		});
		expect(update.upsert.map((item) => item.context_transition)).toEqual(["source", "continuation"]);
	});
	it("辅助审计事件只在历史页出现时也可点击追溯，默认仍展示主对话", async () => {
		const first = { ...response, window: { ...response.window!, has_more: true, before: "older" } };
		const audit = {
			...response,
			data: [{ ...event("summary", "auxiliary", "2025-12-31T23:59:59.000Z"), role: "request" }],
			branches: [{ id: "auxiliary", label: "辅助请求", request_count: 1, message_count: 0, event_count: 1 }],
		};
		const store = createSessionTimelineStore({
			api: { readTimeline: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(audit) },
			socket: () => () => {},
		});
		store.bind({ type: "session_id", id: "example" }, undefined);
		await store.refresh();
		await store.loadEarlier();
		expect(store.displayed.value.map((item) => item.request_id)).toEqual(["main-2", "main-1"]);
		store.setBranch("auxiliary");
		expect(store.displayed.value.map((item) => item.request_id)).toEqual(["summary"]);
		store.dispose();
	});
	it("默认只显示消息最多的分支，切换后只过滤已加载事件", async () => {
		const api: SessionTimelineApi = { readTimeline: vi.fn().mockResolvedValue(response) };
		const store = createSessionTimelineStore({ api, socket: () => () => {} });
		store.bind({ type: "session_id", id: "s:test" }, undefined, true);
		await store.refresh();

		expect(store.branches.value.map((branch) => branch.id)).toEqual(["main", "side"]);
		expect(store.activeBranchId.value).toBe("main");
		expect(store.displayed.value.map((item) => item.id)).toEqual(["main-2", "main-1"]);

		store.setBranch("side");
		expect(store.activeBranchId.value).toBe("side");
		expect(store.displayed.value.map((item) => item.id)).toEqual(["side-1"]);
		expect(api.readTimeline).toHaveBeenCalledTimes(1);
		store.dispose();
	});
});

function branch(id: string): SessionLineageBranch {
	return {
		branch_id: id,
		parent_branch_id: null,
		request_count: 1,
		base_depth: 0,
		head_depth: 1,
		first_request_id: null,
		last_request_id: null,
		created_at: "2026-01-01",
		updated_at: "2026-01-01",
	};
}

describe("消息序列分支", () => {
	it("选中消息序列后能追溯同一分支的辅助任务，主对话合并所有上下文但不混入辅助请求", async () => {
		const audit = {
			...event("summary", "auxiliary", "2026-01-01T00:00:04.000Z"),
			auxiliary: { kind: "summary" as const, total_tokens: 600, spend: 0.01 },
		};
		const data = { ...response, data: [...response.data, audit] };
		const store = createSessionTimelineStore({
			api: { readTimeline: async () => data, lineage: async () => [branch("b_main")] },
			socket: () => () => {},
		});
		store.bind({ type: "session_id", id: "test" }, undefined);
		await store.refresh();
		await store.setLineageBranch("b_main");
		expect(store.displayed.value.map((item) => item.request_id)).toEqual(["main-2", "side-1", "main-1"]);
		expect(store.branches.value.map((item) => item.request_count)).toEqual([3, 1]);
		store.setBranch("auxiliary");
		expect(store.displayed.value.map((item) => item.request_id)).toEqual(["summary"]);
		store.dispose();
	});
	it("选中分支后按新范围分页，丢弃旧连接推送，取消选择后回到全会话", async () => {
		const group = { type: "session_id" as const, id: "group" };
		const first = { ...response, window: { ...response.window!, has_more: true, before: "next" } };
		const readTimeline = vi.fn().mockResolvedValue(first);
		const frames: TimelineSocketCallbacks[] = [];
		const subscriptions: (string | undefined)[] = [];
		const store = createSessionTimelineStore({
			api: { readTimeline, lineage: async () => [branch("b_child")] },
			socket: (_group, _team, callbacks, id) => {
				frames.push(callbacks);
				subscriptions.push(id);
				return () => {};
			},
		});
		store.bind(group, "team");
		await store.refresh();
		store.setBranch("side");
		await store.setLineageBranch("b_child");
		expect(store.displayed.value.map((item) => item.id)).toEqual(["main-2", "side-1", "main-1"]);
		frames[0]!.frame({ type: "snapshot", group, data: { ...response, data: [] } });
		expect(store.displayed.value).toHaveLength(3);
		await store.loadEarlier();
		expect(readTimeline).toHaveBeenLastCalledWith(
			group,
			"team",
			expect.objectContaining({ lineageBranchId: "b_child", before: "next" }),
		);
		await store.setNewestFirst(false);
		expect(readTimeline).toHaveBeenLastCalledWith(
			group,
			"team",
			expect.objectContaining({ lineageBranchId: "b_child", direction: "forward" }),
		);
		await store.setLineageBranch();
		expect(store.activeBranchId.value).toBe("main");
		expect(subscriptions).toEqual([undefined, "b_child"]);
		await store.setNewestFirst(true);
		expect(subscriptions).toEqual([undefined, "b_child", undefined]);
		store.dispose();
	});

	it("在途增量不重读分支列表，切换团队后迟到的分支响应无效", async () => {
		const group = { type: "session_id" as const, id: "group" };
		let finish!: (branches: SessionLineageBranch[]) => void;
		const pending = new Promise<SessionLineageBranch[]>((resolve) => {
			finish = resolve;
		});
		const lineage = vi
			.fn()
			.mockReturnValueOnce(pending)
			.mockResolvedValue([branch("b_new")]);
		const frames: TimelineSocketCallbacks[] = [];
		const store = createSessionTimelineStore({
			api: { readTimeline: async () => response, lineage },
			socket: (_group, _team, callbacks) => {
				frames.push(callbacks);
				return () => {};
			},
		});
		store.bind(group, "a");
		await store.refresh();
		const update = {
			type: "update",
			group,
			data: { upsert: [], summary: { ...response.summary, request_count: 4, in_progress_request_count: 1 }, active_requests: [] },
		};
		frames[0]!.frame(update);
		frames[0]!.frame(update);
		store.bind(group, "b");
		await store.refresh();
		finish([branch("b_old")]);
		await pending;
		expect(store.state.lineage.map((item) => item.branch_id)).toEqual(["b_new"]);
		expect(lineage).toHaveBeenCalledTimes(2);
		frames[1]!.frame(update);
		frames[1]!.frame({ ...update, data: { ...update.data, summary: { ...response.summary, request_count: 4 } } });
		expect(lineage).toHaveBeenCalledTimes(3);
		store.dispose();
	});
});

it("详情页的分支深链直接约束首屏、订阅与后续切换，不额外抓取旧分支列表", async () => {
	const api = { readTimeline: vi.fn().mockResolvedValue(response), lineage: vi.fn().mockResolvedValue([]) };
	const socket = vi.fn().mockReturnValue(() => {});
	const store = createSessionTimelineStore({ api, socket, managedLineage: true });
	const group = { type: "session_id" as const, id: "test" };
	store.bind(group, "team", true, "b_first");
	await store.refresh();
	expect(api.readTimeline).toHaveBeenCalledTimes(1);
	expect(api.readTimeline).toHaveBeenCalledWith(group, "team", expect.objectContaining({ lineageBranchId: "b_first" }));
	expect(socket).toHaveBeenCalledWith(group, "team", expect.anything(), "b_first");
	store.bind(group, "team", true, "b_second");
	await store.refresh();
	expect(api.readTimeline).toHaveBeenLastCalledWith(group, "team", expect.objectContaining({ lineageBranchId: "b_second" }));
	expect(api.lineage).not.toHaveBeenCalled();
	store.dispose();
});

it("通知合并追读，重新握手补读，旧连接无权刷新新分支", async () => {
	const links: TimelineSocketCallbacks[] = [];
	let finish!: (value: SessionTimelineResponse) => void;
	const readTimeline = vi
		.fn()
		.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		)
		.mockResolvedValue(response);
	const store = createSessionTimelineStore({
		api: { readTimeline },
		socket: (_group, _team, callbacks) => {
			links.push(callbacks);
			return () => {};
		},
		managedLineage: true,
	});
	const group = { type: "session_id" as const, id: "synthetic" };
	vi.useFakeTimers();
	try {
		store.bind(group, "t", true, "b1");
		links[0].frame({ type: "timeline_changed" });
		links[0].frame({ type: "timeline_changed" });
		expect(readTimeline).toHaveBeenCalledTimes(1);
		finish({ ...response, data: [] });
		await vi.advanceTimersByTimeAsync(0);
		expect(readTimeline).toHaveBeenCalledTimes(2);
		expect(store.state.response?.data).toHaveLength(3);
		links[0].close();
		await vi.advanceTimersByTimeAsync(1000);
		links[1].open();
		links[1].frame({ type: "timeline_changed" });
		await vi.advanceTimersByTimeAsync(0);
		expect(readTimeline).toHaveBeenCalledTimes(3);
		store.bind(group, "t", true, "b2");
		links[1].frame({ type: "timeline_changed" });
		await vi.advanceTimersByTimeAsync(0);
		expect(readTimeline).toHaveBeenCalledTimes(4);
		expect(readTimeline).toHaveBeenLastCalledWith(group, "t", expect.objectContaining({ lineageBranchId: "b2" }));
	} finally {
		store.dispose();
		vi.useRealTimers();
	}
});
