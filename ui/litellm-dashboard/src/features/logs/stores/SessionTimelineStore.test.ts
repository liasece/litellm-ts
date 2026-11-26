import { describe, expect, it, vi } from "vitest";
import { createSessionTimelineStore } from "./SessionTimelineStore";
import type { SessionTimelineApi } from "../api/SessionTimelineApi";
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
	it("默认只显示消息最多的分支，切换后只过滤已加载事件", async () => {
		const api: SessionTimelineApi = { fetch: vi.fn().mockResolvedValue(response) };
		const store = createSessionTimelineStore({ api, socket: () => () => {} });
		store.bind({ type: "session_id", id: "s:test" }, undefined, true);
		await store.refresh();

		expect(store.branches.value.map((branch) => branch.id)).toEqual(["main", "side"]);
		expect(store.activeBranchId.value).toBe("main");
		expect(store.displayed.value.map((item) => item.id)).toEqual(["main-2", "main-1"]);

		store.setBranch("side");
		expect(store.activeBranchId.value).toBe("side");
		expect(store.displayed.value.map((item) => item.id)).toEqual(["side-1"]);
		expect(api.fetch).toHaveBeenCalledTimes(1);
		store.dispose();
	});
});
