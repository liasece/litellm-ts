import { describe, expect, it } from "vitest";
import { h } from "vue";
import { renderToString } from "vue/server-renderer";
import { parseLogEntry } from "../api/LogsSchemas";
import LogsTypeBadge from "./LogsTypeBadgeComponent.vue";

describe("日志类型角标", () => {
	it("单次请求的分支仍展示自身次数，并保留会话总数提示", async () => {
		const row = parseLogEntry({
			request_id: "r",
			startTime: "2026-01-01",
			branch_id: "branch-A",
			branch_total_count: 1,
			session_total_count: 42,
		});
		const html = await renderToString(
			h(LogsTypeBadge, { branchId: row.branch_id, branchCount: row.branch_total_count, sessionCount: row.session_total_count }),
		);
		expect(html).toContain("branch-A");
		expect(html).toContain("42");
		expect(html.replace(/<[^>]+>/g, "").trim()).toContain("1");
		const legacy = await renderToString(h(LogsTypeBadge, { sessionCount: 42 }));
		expect(legacy.replace(/<[^>]+>/g, "").trim()).toBe("42");
	});
});
