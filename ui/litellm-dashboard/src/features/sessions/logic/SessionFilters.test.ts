import { expect, it } from "vitest";
import { toActiveFilter } from "../../platform/support/UiTableFilterModels";
import {
	applySessionFilters,
	removeSessionFilter,
	sessionActiveFilters,
	sessionFilterError,
	sessionFilterFields,
	sessionRangePatch,
} from "./SessionFilters";
import { readSessionsLocation, sessionsQuery } from "./SessionsLocation";

const fields = sessionFilterFields({ models: ["a", "b"], aliases: ["demo"], users: ["owner"] });
const [model] = fields.models;
const [alias, user, team] = fields.identity;
const [status, health] = fields.status;

it("逐列提交时其他列和旧链接包含条件保持，取消一项不会移除其余模型", () => {
	const base = { model: ["old"], min_requests: "5" };
	const first = applySessionFilters(base, [toActiveFilter(model, "a"), toActiveFilter(model, "b")]);
	const second = applySessionFilters(first, [toActiveFilter(alias, "demo"), toActiveFilter(user, "owner"), toActiveFilter(team, " t ")]);
	const final = applySessionFilters(second, [toActiveFilter(status, "active"), toActiveFilter(health, "healthy")]);
	const chips = sessionActiveFilters(final);
	expect(chips.find((chip) => chip.value === "old")).toMatchObject({ key: "model", match: "fuzzy" });
	const chip = chips.find((chip) => chip.value === "a");
	expect(chip).toMatchObject({ key: "model_exact", match: "exact", iconKey: "a" });
	if (!chip) throw new Error("Missing model chip");
	const filters = removeSessionFilter(final, chip.key, chip.value);
	expect(filters).toEqual({
		...base,
		model_exact: ["b"],
		key_alias_exact: ["demo"],
		user_exact: ["owner"],
		team_id: "t",
		status: ["active"],
		health: ["healthy"],
	});
	const cleared = applySessionFilters(filters, [toActiveFilter(alias, ""), toActiveFilter(user, ""), toActiveFilter(team, "")]);
	expect(cleared).toEqual({ ...base, model_exact: ["b"], status: ["active"], health: ["healthy"] });
	expect(final.model_exact).toEqual(["a", "b"]);
});

it("数值范围覆盖旧上界，保留零与秒数小数，移除时间与范围标签只清理对应两端", () => {
	const filters = {
		max_duration: "99",
		min_tokens: "12",
		start_date: "2026-01-01T00:00:00.000Z",
		...sessionRangePatch("duration", "0", "0.25"),
	};
	expect(sessionActiveFilters(filters).map((entry) => entry.key)).toEqual(
		expect.arrayContaining(["duration", "total_tokens", "last_seen"]),
	);
	const bounded = { ...filters, ...sessionRangePatch("duration", "0", "") };
	expect(sessionsQuery({ limit: 30, filters: bounded }).get("max_duration")).toBeNull();
	expect(sessionsQuery({ limit: 30, filters: bounded }).get("min_duration")).toBe("0");
	expect(removeSessionFilter(removeSessionFilter(filters, "last_seen"), "duration")).toEqual({ min_tokens: "12" });
	expect(sessionRangePatch("total_tokens", "1.2", "")).toBeNull();
	expect(sessionRangePatch("compression_count", "10", "9")).toBeNull();
	expect(sessionRangePatch("spend", "-1", "")).toBeNull();
});

it("表头拒绝越界与疑似凭据，不能把无效输入写入分享链接", () => {
	const base = { q: "session" };
	const invalid = [toActiveFilter(alias, "sk-sample")];
	expect(sessionFilterError(invalid)).toBeTruthy();
	expect(applySessionFilters(base, invalid)).toEqual(base);
	expect(sessionFilterError([toActiveFilter(team, "x".repeat(513))])).toBeTruthy();
	const entries = Array.from({ length: 100 }, (_, i) => toActiveFilter(model, String(i)));
	expect(sessionFilterError([...entries, toActiveFilter(user, "owner")])).toBeUndefined();
	expect(sessionFilterError([...entries, toActiveFilter(model, "101")])).toBeTruthy();
});

it("带首尾空白的精确候选必须原样传给接口，不能与同名的其他别名归并", () => {
	const entries = ["demo", " demo "].map((value) => ({ ...toActiveFilter(alias, value), value }));
	const filters = applySessionFilters({}, entries);
	const query = sessionsQuery({ limit: 30, filters });
	expect(query.getAll("key_alias_exact")).toEqual(["demo", " demo "]);
	expect(readSessionsLocation(query).filters).toEqual(filters);
	expect(removeSessionFilter(filters, "key_alias_exact", " demo ")).toEqual({ key_alias_exact: ["demo"] });
});
