import { describe, expect, it } from "vitest";
import { crossActivitySeries, crossDetailView, crossDimensionKind, crossDimensions, hasCrossData } from "./UsageCrossLogic";
import type { SpendMetrics, UsageCrossBreakdown, UsageDetailItem } from "../support/UsageModels";

function metrics(spend: number, totalTokens: number): SpendMetrics {
	return {
		spend,
		prompt_tokens: totalTokens,
		completion_tokens: 0,
		total_tokens: totalTokens,
		api_requests: 1,
		successful_requests: 1,
		failed_requests: 0,
		cache_read_input_tokens: 0,
		cache_creation_input_tokens: 0,
	};
}

function item(
	key: string,
	total: SpendMetrics,
	daily: [string, SpendMetrics][],
	extra: { label?: string; metadata?: Record<string, unknown> } = {},
): UsageDetailItem {
	return {
		key,
		metrics: total,
		label: extra.label,
		metadata: extra.metadata,
		daily: daily.map(([date, value]) => ({ date, metrics: value })),
	};
}

describe("交叉拆分的维度选择", () => {
	it("按实体种类收敛到对应的明细视图", () => {
		expect(crossDetailView("model")).toBe("models");
		expect(crossDetailView("key")).toBe("api_keys");
		expect(crossDetailView("account")).toBe("upstream_accounts");
	});

	it("排除当前维度本身，只留“其它维度”", () => {
		// 上游账号页展开的是一张账号，列表本身已经把这个账号的全部用量排好了。
		expect(crossDimensions("account", true)).toEqual(["models", "api_keys", "endpoints"]);
		expect(crossDimensions("model", true)).toEqual(["api_keys", "endpoints", "upstream_accounts"]);
		expect(crossDimensions("key", true)).toEqual(["models", "endpoints", "upstream_accounts"]);
	});

	it("普通用户拿不到上游账号维度，请求里也不再带上它", () => {
		expect(crossDimensions("model", false)).toEqual(["api_keys", "endpoints"]);
		expect(crossDimensions("key", false)).toEqual(["models", "endpoints"]);
	});

	it("维度名词与图表实体类型同一套说法", () => {
		expect(crossDimensionKind("models")).toBe("model");
		expect(crossDimensionKind("api_keys")).toBe("key");
		expect(crossDimensionKind("endpoints")).toBe("endpoint");
		expect(crossDimensionKind("upstream_accounts")).toBe("account");
	});
});

describe("交叉拆分的每日序列", () => {
	const breakdown: UsageCrossBreakdown = {
		models: [
			item("model-a", metrics(3, 100), [
				["2026-11-17", metrics(1, 40)],
				["2026-11-18", metrics(2, 60)],
			]),
			item("model-b", metrics(0.5, 10), [["2026-11-17", metrics(0.5, 10)]]),
		],
		api_keys: [
			item("key-one", metrics(3, 100), [["2026-11-17", metrics(1, 40)]], {
				metadata: { key_alias: "Team Key", key_name: null, team_id: null },
			}),
			item("key-hidden", metrics(0.5, 10), [["2026-11-17", metrics(0.5, 10)]], { label: "Shared Team Key" }),
		],
	};

	it("每个维度各自出花费与 Token 两张图，日序列按天落位", () => {
		const series = crossActivitySeries(breakdown, "models", []);
		expect(series.spend.categories).toEqual(["model-a", "model-b"]);
		expect(series.spend.rows).toEqual([
			{ date: "2026-11-17", "model-a": 1, "model-b": 0.5 },
			// 当天没有请求就留空：柱高与 0 一样，但悬浮明细不会把没调的模型列成 $0.00。
			{ date: "2026-11-18", "model-a": 2, "model-b": null },
		]);
		expect(series.tokens.categories).toEqual(["model-a", "model-b"]);
		expect(series.tokens.rows[0]).toEqual({ date: "2026-11-17", "model-a": 40, "model-b": 10 });
		// 一天的各段之和就是这一天这个实体的用量。
		expect(series.spend.slices.reduce((sum, slice) => sum + slice.spend, 0)).toBeCloseTo(3.5, 10);
	});

	it("展示名优先使用后端给的 label，不再显示内部 key", () => {
		const series = crossActivitySeries(breakdown, "api_keys", []);
		expect(series.spend.categories).toEqual(["Team Key", "Shared Team Key"]);
		expect(series.spend.slices.map((slice) => slice.label)).toEqual(["Team Key", "Shared Team Key"]);
	});

	it("缺席的维度得到空图，交给卡片去显示没有用量", () => {
		const series = crossActivitySeries(breakdown, "endpoints", []);
		expect(series.spend.categories).toEqual([]);
		expect(series.spend.rows).toEqual([]);
		expect(hasCrossData(breakdown, ["models", "api_keys", "endpoints"])).toBe(true);
		expect(hasCrossData(breakdown, ["endpoints"])).toBe(false);
		expect(hasCrossData(null, ["models"])).toBe(false);
	});
});
