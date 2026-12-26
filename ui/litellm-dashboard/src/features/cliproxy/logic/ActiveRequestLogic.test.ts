import { describe, expect, it } from "vitest";
import { activeRequestsForAccount, countActiveRequests } from "./ActiveRequestLogic";
import type { LogEntry } from "../../logs/support/LogsModels";

function request(requestId: string, account: { kind: "subscription" | "credential"; id: string } | null): LogEntry {
	return {
		request_id: requestId,
		startTime: "2026-11-29T03:00:00.000Z",
		status: "in_progress",
		upstream_account:
			account === null
				? null
				: { kind: account.kind, id: account.id, label: account.id, provider: "codex", trashed: false, deleted: false },
	};
}

describe("activeRequestsForAccount", () => {
	it("只返回账号 ID 完全相等的订阅请求", () => {
		const rows = [
			request("req-1", { kind: "subscription", id: "acct-a" }),
			request("req-2", { kind: "subscription", id: "acct-b" }),
			request("req-3", { kind: "credential", id: "acct-a" }),
			request("req-4", null),
		];

		expect(countActiveRequests(rows)).toEqual(
			new Map([
				["acct-a", 1],
				["acct-b", 1],
			]),
		);
		expect(activeRequestsForAccount(rows, "acct-a").map((row) => row.request_id)).toEqual(["req-1"]);
	});

	it("没有快照时不返回任何请求", () => {
		expect(activeRequestsForAccount([], "acct-a")).toEqual([]);
	});
});
