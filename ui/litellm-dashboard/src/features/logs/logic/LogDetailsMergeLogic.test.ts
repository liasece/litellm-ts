import { mergeLogDetails } from "./LogDetailsMergeLogic";
import type { LogEntry, LogUpstreamAccount } from "../support/LogsModels";

const row: LogEntry = {
	request_id: "req-1",
	startTime: "2026-01-01T00:00:00.000Z",
	status: "success",
	metadata: { status: "success" },
};

const account: LogUpstreamAccount = {
	kind: "subscription",
	id: "account-1",
	label: "codex/owner@example.com",
	provider: "codex",
	trashed: false,
	deleted: false,
};

describe("mergeLogDetails", () => {
	it("已结算详情把最终上游账号带到展示行", () => {
		const merged = mergeLogDetails(row, { status: "success", upstream_account: account });

		expect(merged?.upstream_account).toEqual(account);
	});

	it("账号形状不合法时只丢这个附加字段，详情正文照常展示", () => {
		const merged = mergeLogDetails(row, {
			status: "success",
			messages: [{ role: "user", content: "hello" }],
			upstream_account: { kind: "other" },
		});

		expect(merged?.upstream_account).toBeUndefined();
		expect(merged?.messages).toEqual([{ role: "user", content: "hello" }]);
	});
});
