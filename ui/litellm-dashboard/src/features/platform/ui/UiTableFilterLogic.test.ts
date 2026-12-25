import { describe, expect, it } from "vitest";
import type { UiTableActiveFilter } from "../support/UiTableFilterModels";
import { filterRowsByFields, matchesTableFilter } from "./UiTableFilterLogic";

interface Row {
	model: string;
	team: string;
}

function filter(key: string, value: string, match: "exact" | "fuzzy" = "exact"): UiTableActiveFilter {
	return { key, label: key, value, text: value, match };
}

describe("matchesTableFilter", () => {
	it("exact 比较大小写不敏感的全等", () => {
		expect(matchesTableFilter("GPT-4", filter("model", "gpt-4"))).toBe(true);
		expect(matchesTableFilter("gpt-4o", filter("model", "gpt-4"))).toBe(false);
	});

	it("fuzzy 比较包含关系", () => {
		expect(matchesTableFilter("gpt-4o-mini", filter("model", "gpt-4", "fuzzy"))).toBe(true);
	});

	it("空筛选值不过滤", () => {
		expect(matchesTableFilter("anything", filter("model", "  "))).toBe(true);
	});
});

describe("filterRowsByFields", () => {
	const rows: Row[] = [
		{ model: "gpt-4", team: "alpha" },
		{ model: "claude", team: "alpha" },
		{ model: "gpt-4", team: "beta" },
	];

	it("没有条件时返回全部行", () => {
		expect(filterRowsByFields(rows, [], (row) => row.model)).toHaveLength(3);
	});

	it("同一字段多个值是「任一命中」（OR），不是 AND", () => {
		// 多选模型是并集：gpt-4 或 claude 都要留下。按 AND 处理会一行都不剩。
		const kept = filterRowsByFields(rows, [filter("model", "gpt-4"), filter("model", "claude")], (row) => row.model);
		expect(kept).toHaveLength(3);
	});

	it("同一字段的多个值仍受匹配方式约束", () => {
		const kept = filterRowsByFields(rows, [filter("model", "gpt", "fuzzy"), filter("model", "claude", "fuzzy")], (row) => row.model);
		expect(kept).toHaveLength(3);
		const none = filterRowsByFields(rows, [filter("model", "gpt-5"), filter("model", "claude-4")], (row) => row.model);
		expect(none).toHaveLength(0);
	});

	it("不同字段之间是 AND", () => {
		const kept = filterRowsByFields(rows, [filter("model", "gpt-4"), filter("team", "beta")], (row, key) =>
			key === "model" ? row.model : row.team,
		);
		expect(kept).toEqual([{ model: "gpt-4", team: "beta" }]);
	});

	it("同字段 OR 与跨字段 AND 组合", () => {
		// (gpt-4 OR claude) AND team=alpha
		const kept = filterRowsByFields(rows, [filter("model", "gpt-4"), filter("model", "claude"), filter("team", "alpha")], (row, key) =>
			key === "model" ? row.model : row.team,
		);
		expect(kept).toEqual([
			{ model: "gpt-4", team: "alpha" },
			{ model: "claude", team: "alpha" },
		]);
	});
});
