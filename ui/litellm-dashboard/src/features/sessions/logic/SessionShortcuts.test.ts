import { expect, it } from "vitest";
import { toggleSessionShortcut } from "./SessionShortcuts";
import { sessionActiveFilters, removeSessionFilter } from "./SessionFilters";
import { readSessionsLocation, sessionsQuery } from "./SessionsLocation";

it("快捷范围替换同列冲突上限，撤下后保留其他列和可分享的排序", () => {
	const filters = toggleSessionShortcut({ max_requests: "2", model_exact: ["one", "two"], min_spend: "0.12" }, "requests");
	const url = sessionsQuery({ filters, limit: 30, sort: "spend", order: "asc" });
	expect(url.has("max_requests")).toBe(false);
	const restored = readSessionsLocation(url);
	expect(restored).toMatchObject({
		sort: "spend",
		order: "asc",
		filters: { min_requests: "20", min_spend: "0.12", model_exact: ["one", "two"] },
	});
	expect(sessionActiveFilters(restored.filters).find((f) => f.key === "request_count")).toBeDefined();
	expect(sessionActiveFilters(toggleSessionShortcut(restored.filters, "requests"))).toEqual(
		sessionActiveFilters(removeSessionFilter(restored.filters, "request_count")),
	);
});
