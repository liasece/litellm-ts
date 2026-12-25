import { describe, expect, it, vi } from "vitest";
import { HttpApiError } from "../../platform/support/HttpApiErrorSupport";
import { sessionDetailPath, type SessionDetailData } from "../data/SessionDetailData";
import { createSessionDetailStore } from "./SessionDetailStore";

function page(requests: string[], next_cursor: string | null = null): SessionDetailData {
	return {
		next_cursor,
		usage: [],
		anomalies: [],
		branches: [],
		requests: requests.map((request_id) => ({
			request_id,
			startTime: "2026-11-01T00:00:00Z",
			endTime: null,
			model: "example",
			prompt_tokens: 1,
			completion_tokens: 1,
			total_tokens: 2,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
			spend: 1,
			status: "success",
			call_type: "amessages",
			branch_id: null,
			session_kind: "main",
			error_code: null,
		})),
	};
}
const group = { type: "session_id" as const, id: "session-1" };

describe("session detail", () => {
	it("preserves the team, branch and opaque request cursor", () => {
		const query = new URL(sessionDetailPath({ group, teamId: "a+b", branchId: "b_child" }, "a/b="), "https://example.test")
			.searchParams;
		expect(Object.fromEntries(query)).toMatchObject({
			session_group_id: "session-1",
			session_group_type: "session_id",
			team_id: "a+b",
			lineage_branch_id: "b_child",
			before: "a/b=",
		});
	});
	it("drops stale records immediately on scope change even if an old query resolves late", async () => {
		let finish!: (result: SessionDetailData) => void;
		const delayed = new Promise<SessionDetailData>((resolve) => {
			finish = resolve;
		});
		const fetch = vi
			.fn()
			.mockReturnValueOnce(delayed)
			.mockResolvedValueOnce(page(["current"]));
		const store = createSessionDetailStore(fetch);
		const first = store.bind({ group, teamId: "first" });
		await store.bind({ group, teamId: "next" });
		expect(fetch.mock.calls[0]?.[1].aborted).toBe(true);
		finish(page(["old"]));
		await first;
		expect(store.state.data?.requests.map((r) => r.request_id)).toEqual(["current"]);
		store.close();
		expect(store.state.data).toBeUndefined();
	});
	it("continues only the loaded branch cursor after a live refresh without hiding older records", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(page(["c", "b"], "cursor-b"))
			.mockResolvedValueOnce(page(["b", "a"], "cursor-a"))
			.mockResolvedValueOnce(page(["d", "c"], "cursor-c"))
			.mockResolvedValueOnce(page(["z"]));
		const store = createSessionDetailStore(fetch);
		await store.bind({ group, branchId: "child" });
		await store.more();
		await store.refresh();
		expect(store.state.data?.requests.map((r) => r.request_id)).toEqual(["d", "c", "b", "a"]);
		await store.more();
		expect(fetch).toHaveBeenLastCalledWith({ group, branchId: "child" }, expect.any(AbortSignal), "cursor-a");
		expect(store.state.data?.next_cursor).toBeNull();
	});
	it("clears the visible session if its permissions change", async () => {
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(page(["sensitive"]))
			.mockRejectedValue(new HttpApiError("denied", 403));
		const store = createSessionDetailStore(fetch);
		await store.bind({ group });
		await store.refresh();
		expect(store.state.denied).toBe(true);
		expect(store.state.data).toBeUndefined();
	});
});
