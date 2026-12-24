import { describe, expect, it } from "vitest";
import { applySessionTimelineUpdate, orderLineageBranches } from "./SessionTimelineMergeLogic";
import type { SessionTimelineBranch, SessionTimelineEvent, SessionTimelineResponse } from "../support/SessionTimelineModels";

function event(id: string, branchId: string): SessionTimelineEvent {
	return {
		id,
		branch_id: branchId,
		request_id: id,
		role: "user",
		label: "用户输入",
		timestamp: "2026-01-01T00:00:00.000Z",
		model: "test",
		content: id,
	};
}

const branches: SessionTimelineBranch[] = [
	{ id: "main", label: "主会话", request_count: 1, message_count: 4, event_count: 2 },
	{ id: "side", label: "建议", request_count: 1, message_count: 1, event_count: 1 },
];

describe("applySessionTimelineUpdate", () => {
	it("保留并更新分支列表，不因增量帧丢失 Tab", () => {
		const previous: SessionTimelineResponse = {
			data: [event("a", "main")],
			summary: {
				keys: [],
				request_count: 1,
				event_count: 1,
				total_spend: 0,
				total_tokens: 0,
				duration_seconds: 0,
				start_time: null,
				end_time: null,
			},
			branches,
			window: { returned_requests: 1, total_requests: 1, has_more: false, before: null, after: null, limit: 50 },
		};
		const unchanged = applySessionTimelineUpdate(previous, {
			upsert: [event("b", "side")],
			summary: previous.summary,
			active_requests: [],
		});
		expect(unchanged.branches).toEqual(branches);

		const nextBranches = branches.map((branch) => ({ ...branch, event_count: branch.event_count + 1 }));
		const updated = applySessionTimelineUpdate(previous, {
			upsert: [event("b", "side")],
			summary: previous.summary,
			active_requests: [],
			branches: nextBranches,
		});
		expect(updated.branches).toEqual(nextBranches);
		expect(updated.data.map((item) => [item.id, item.branch_id])).toEqual([
			["a", "main"],
			["b", "side"],
		]);
	});
});

it("跨多根、深层和乱序行，树的节点紧随父分支且不隐藏孤立节点", () => {
	const branches = [
		{ branch_id: "c", parent_branch_id: "b" },
		{ branch_id: "a", parent_branch_id: null },
		{ branch_id: "x", parent_branch_id: "hidden" },
		{ branch_id: "b", parent_branch_id: "a" },
		{ branch_id: "d", parent_branch_id: "a" },
	];
	expect(orderLineageBranches(branches).map(({ branch, depth }) => [branch.branch_id, depth])).toEqual([
		["a", 0],
		["b", 1],
		["c", 2],
		["d", 1],
		["x", 0],
	]);
});
