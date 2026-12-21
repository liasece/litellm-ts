import { describe, expect, it } from "vitest";
import { activitySeries, activityTooltipRows } from "./UsageSeriesLogic";
import type { SpendMetrics, UsageDetailItem, UsageDetailResponse } from "../support/UsageModels";

function metrics(fields: Partial<SpendMetrics>): SpendMetrics {
	return {
		spend: fields.spend ?? 0,
		prompt_tokens: fields.prompt_tokens ?? 0,
		completion_tokens: fields.completion_tokens ?? 0,
		total_tokens: fields.total_tokens ?? (fields.prompt_tokens ?? 0) + (fields.completion_tokens ?? 0),
		api_requests: fields.api_requests ?? 1,
		successful_requests: fields.successful_requests ?? 1,
		failed_requests: fields.failed_requests ?? 0,
		cache_read_input_tokens: fields.cache_read_input_tokens ?? 0,
		cache_creation_input_tokens: fields.cache_creation_input_tokens ?? 0,
	};
}

function detail(items: UsageDetailItem[], dates: string[]): UsageDetailResponse {
	return {
		view: "models",
		results: dates.map((date) => ({ date, metrics: metrics({}) })),
		items,
		metadata: {
			total_spend: 0,
			total_prompt_tokens: 0,
			total_completion_tokens: 0,
			total_tokens: 0,
			total_api_requests: 0,
			total_successful_requests: 0,
			total_failed_requests: 0,
			total_cache_read_input_tokens: 0,
			total_cache_creation_input_tokens: 0,
			total_pages: 0,
			has_more: false,
			page: 0,
			total_count: items.length,
		},
	};
}

describe("Activity 命中率趋势", () => {
	it("每日命中率用当天全部 token 作分母，没有 token 的日子留空", () => {
		const series = activitySeries(
			detail(
				[
					{
						key: "model-a",
						metrics: metrics({ prompt_tokens: 1000, completion_tokens: 1000, cache_read_input_tokens: 500, spend: 3 }),
						daily: [
							{
								date: "2026-11-28",
								metrics: metrics({ prompt_tokens: 1000, completion_tokens: 1000, cache_read_input_tokens: 500, spend: 1 }),
							},
							// 当天只有花费、没有 token：命中率没有分母，线在这里断开而不是记 0%。
							{ date: "2026-11-29", metrics: metrics({ spend: 2 }) },
						],
					},
					{
						key: "model-b",
						metrics: metrics({ prompt_tokens: 100, completion_tokens: 100, spend: 1 }),
						daily: [{ date: "2026-11-29", metrics: metrics({ prompt_tokens: 100, completion_tokens: 100, spend: 1 }) }],
					},
				],
				["2026-11-28", "2026-11-29"],
			),
			[],
			false,
		);
		const [first, second] = series.hitRate.slices;
		expect(first).toMatchObject({ label: "model-a", cacheRead: 500, tokens: 2000, rate: 25 });
		expect(second).toMatchObject({ label: "model-b", cacheRead: 0, tokens: 200, rate: 0 });
		expect(series.hitRate.rows).toEqual([
			{ date: "2026-11-28", "model-a": 25, "model-b": null },
			{ date: "2026-11-29", "model-a": null, "model-b": 0 },
		]);
	});
});

describe("Activity 花费趋势里的免费用量", () => {
	/**
	 * 三个模型覆盖三种记账：正常付费、只有花费没有 Token（图片类）、有用量但花费为 0（免费）。
	 * 日期里还留了一天完全没有请求（11-30），用来区分“没请求”和“请求了但 $0”。
	 */
	const series = activitySeries(
		detail(
			[
				{
					key: "paid-model",
					metrics: metrics({ spend: 5, prompt_tokens: 100 }),
					daily: [{ date: "2026-11-28", metrics: metrics({ spend: 5, prompt_tokens: 100 }) }],
				},
				{
					key: "image-model",
					metrics: metrics({ spend: 2 }),
					daily: [{ date: "2026-11-28", metrics: metrics({ spend: 2 }) }],
				},
				{
					key: "free-model",
					metrics: metrics({ prompt_tokens: 1900 }),
					daily: [
						{ date: "2026-11-28", metrics: metrics({ prompt_tokens: 900 }) },
						{ date: "2026-11-29", metrics: metrics({ prompt_tokens: 1000 }) },
					],
				},
			],
			["2026-11-28", "2026-11-29", "2026-11-30"],
		),
		[],
		false,
	);

	it("免费模型留在花费图里，记成 $0", () => {
		// 免费的 hy4-flash-free 这类实体按 $0 记账：从花费图里剔掉它，卡片只会喊“没有用量”。
		expect(series.spend.categories).toEqual(["paid-model", "image-model", "free-model"]);
		expect(series.spend.slices.map((slice) => [slice.label, slice.spend])).toEqual([
			["paid-model", 5],
			["image-model", 2],
			["free-model", 0],
		]);
		expect(series.spend.rows).toEqual([
			{ date: "2026-11-28", "paid-model": 5, "image-model": 2, "free-model": 0 },
			// 没有请求的日子留空，与“有请求、花费为 0”分开，悬浮明细才能各说各话。
			{ date: "2026-11-29", "paid-model": null, "image-model": null, "free-model": 0 },
			{ date: "2026-11-30", "paid-model": null, "image-model": null, "free-model": null },
		]);
	});

	it("Token 图只列有 Token 的实体，免费模型照样在图例里", () => {
		expect(series.tokens.categories).toEqual(["free-model", "paid-model"]);
	});

	it("悬浮明细列出当天的 $0 用量，不把没有请求的日子列成 0", () => {
		const [requests, freeOnly, idle] = series.spend.rows.map((row) =>
			activityTooltipRows(series.spend, row).map((entry) => [entry.label, entry.value]),
		);
		expect(requests).toEqual([
			["paid-model", 5],
			["image-model", 2],
			["free-model", 0],
		]);
		expect(freeOnly).toEqual([["free-model", 0]]);
		expect(idle).toEqual([]);
	});
});

describe("Activity 全量实体", () => {
	function item(key: string, dayMetrics: SpendMetrics): UsageDetailItem {
		return { key, metrics: dayMetrics, daily: [{ date: "2026-11-28", metrics: dayMetrics }] };
	}

	const free = item("free-model", metrics({ prompt_tokens: 9000, spend: 0 }));
	const expensive = item("image-model", metrics({ spend: 90 }));
	const middle = Array.from({ length: 6 }, (_, index) => item(`middle-${index}`, metrics({ prompt_tokens: 400, spend: 1 })));
	const small = [
		item("small-a", metrics({ prompt_tokens: 50, spend: 0.1 })),
		item("small-b", metrics({ prompt_tokens: 50, spend: 0.1 })),
	];
	const items = [...middle, small[0]!, small[1]!, free, expensive];

	it("超过八个实体时也逐个列出，不把余量合并成 Other", () => {
		const series = activitySeries(detail(items, ["2026-11-28"]), [], false);
		expect(series.tokens.categories).toEqual(
			expect.arrayContaining(items.filter((row) => row.key !== "image-model").map((row) => row.key)),
		);
		expect(series.spend.categories).toEqual(expect.arrayContaining(items.map((row) => row.key)));
		expect(series.hitRate.categories).toEqual(
			expect.arrayContaining(items.filter((row) => row.key !== "image-model").map((row) => row.key)),
		);
		const labels = [...series.tokens.categories, ...series.spend.categories, ...series.hitRate.categories];
		expect(labels.some((label) => label.startsWith("Other ("))).toBe(false);
	});

	it("keeps every original entity in the detail table data and keeps chart sums equal to all entities", () => {
		const series = activitySeries(detail(items, ["2026-11-28"]), [], false);
		expect(series.entities).toHaveLength(10);
		expect(series.entities.find((row) => row.label === "free-model")).toMatchObject({ tokens: 9000, spend: 0 });
		expect(series.entities.find((row) => row.label === "image-model")).toMatchObject({ tokens: 0, spend: 90, rate: null });
		const sum = (row: Record<string, unknown>, keys: readonly string[]) =>
			keys.reduce((total, key) => total + (Number(row[key]) || 0), 0);
		const tokenRow = series.tokens.rows[0]!;
		const spendRow = series.spend.rows[0]!;
		expect(sum(tokenRow, series.tokens.categories)).toBe(9000 + 6 * 400 + 100);
		expect(sum(spendRow, series.spend.categories)).toBeCloseTo(90 + 6 + 0.2, 8);
	});
});
