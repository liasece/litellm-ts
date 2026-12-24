import { stringifyQuery } from "vue-router";
import { describe, it, expect } from "vitest";
import { readSessionsLocation, sessionsUrl, sessionsQuery, sessionTimeFilters, sessionTimeSelection } from "./SessionsLocation";

describe("会话 URL", () => {
	it("组合筛选和游标在往返日志详情后保留，详情分支和标签不改变列表请求", () => {
		const params = new URLSearchParams({
			cursor: "p+/=",
			q: "abc",
			model: "gpt",
			key_alias: "display",
			client: "Claude Code",
			user: "me",
			team_id: "team",
			status: "active",
			health: "split",
			min_requests: "1",
			max_branches: "4",
			min_spend: "0",
			max_spend: "0.83",
			limit: "50",
			start_date: "2026-01-01T00:00:00.000Z",
		});
		const page = readSessionsLocation(params);
		const detail = { group: { type: "claude_code_user_id" as const, id: "user+ID" }, branchId: "b_123", tab: "usage" as const };
		const query = sessionsQuery({ ...page, detail });
		params.sort();
		expect(query.toString()).toBe(params.toString());
		expect(readSessionsLocation(new URLSearchParams(stringifyQuery(sessionsUrl({ ...page, detail }))))).toEqual({ ...page, detail });
	});
	it("多选、包含、精确值以及排序和游标经路由往返时不丢值或拆分特殊字符", () => {
		const params = new URLSearchParams(
			"client=DSH&client=Codex&client=DSH&status=idle&status=active&health=healthy&health=merge&model=gpt&model=claude&min_compactions=2&max_tokens=14000&min_duration=.3&max_duration=50.1&sort=duration&order=asc&cursor=next",
		);
		params.append("model_exact", "vendor/a+b,2");
		params.append("model_exact", "vendor/c#3");
		const location = readSessionsLocation(params);
		expect(location.filters).toEqual({
			client: ["DSH", "Codex"],
			status: ["idle", "active"],
			health: ["healthy", "merge"],
			model: ["gpt", "claude"],
			model_exact: ["vendor/a+b,2", "vendor/c#3"],
			min_compactions: "2",
			max_tokens: "14000",
			min_duration: ".3",
			max_duration: "50.1",
		});
		const roundTrip = readSessionsLocation(new URLSearchParams(stringifyQuery(sessionsUrl(location))));
		expect(roundTrip).toEqual(location);
		const request = sessionsQuery(roundTrip);
		expect(request.getAll("model_exact")).toEqual(location.filters.model_exact);
		expect(request.getAll("model")).toEqual(location.filters.model);
		expect(request.get("sort")).toBe("duration");
		expect(request.get("order")).toBe("asc");
		expect(request.get("cursor")).toBe("next");
	});
	it("无效范围与疑似密钥不进入查询、标签或分享链接", () => {
		const location = readSessionsLocation(
			new URLSearchParams(
				"page=logs&log=hidden&key_alias=sk-sample&min_requests=1.5&max_branches=-3&limit=900&client=not-valid&health=no",
			),
		);
		expect(sessionsQuery(location).toString()).toBe("limit=30");
		expect(sessionsUrl({ ...location, filters: { key_alias: ["sk-placeholder"] } })).toEqual({});
	});
	it("最后活跃时间按本地选择往返 ISO，开区间不补写当前时间", () => {
		const range = sessionTimeFilters({
			startTime: "2026-11-03T09:35",
			endTime: "",
			startUnbounded: false,
			endUnbounded: true,
			preset: null,
		});
		expect(range.start_date).toBe(new Date(2026, 10, 3, 9, 35).toISOString());
		expect(range.end_date).toBeUndefined();
		expect(sessionTimeSelection(range)).toMatchObject({ startTime: "2026-11-03T09:35", endUnbounded: true });
	});
});
