import { describe, expect, it } from "vitest";
import {
	buildSpeedChartRows,
	speedTooltipRows,
	buildSpeedStrokeStops,
	formatTtft,
	normalizeSpeedSaturationTps,
	speedChartAxisEnd,
	SPEED_FULL_SATURATION_TPS,
	SPEED_SATURATION_TPS_MAX,
	SPEED_SATURATION_TPS_MIN,
	speedStrokeColor,
} from "./ModelSpeedLogic";
import { speedScales } from "./SpeedScaleLogic";
import { metricGeometry, speedChartGeometry } from "./SpeedChartGeometryLogic";

describe("Speed 颜色上限", () => {
	it("默认在 250 TPS 达到纯红，超过上限不再更红", () => {
		expect(SPEED_FULL_SATURATION_TPS).toBe(250);
		expect(speedStrokeColor(SPEED_FULL_SATURATION_TPS, SPEED_FULL_SATURATION_TPS)).toBe(
			speedStrokeColor(SPEED_FULL_SATURATION_TPS * 2, SPEED_FULL_SATURATION_TPS),
		);
		expect(speedStrokeColor(SPEED_FULL_SATURATION_TPS / 2, SPEED_FULL_SATURATION_TPS)).not.toBe(
			speedStrokeColor(SPEED_FULL_SATURATION_TPS, SPEED_FULL_SATURATION_TPS),
		);
	});

	it("自定义上限会同时改变颜色和渐变拐点", () => {
		const limit = 275;
		expect(speedStrokeColor(limit, limit)).toBe(speedStrokeColor(limit * 2, limit));
		expect(speedStrokeColor(limit / 2, limit)).not.toBe(speedStrokeColor(limit, limit));
		const stops = buildSpeedStrokeStops(0, 1000, limit);
		expect(stops.some((stop) => stop.color === speedStrokeColor(limit, limit))).toBe(true);
	});

	it("把空值、非法值和越界值收敛到可用范围", () => {
		expect(normalizeSpeedSaturationTps(null)).toBe(250);
		expect(normalizeSpeedSaturationTps("")).toBe(250);
		expect(normalizeSpeedSaturationTps("not-a-number")).toBe(250);
		expect(normalizeSpeedSaturationTps(0)).toBe(250);
		expect(normalizeSpeedSaturationTps(-20)).toBe(250);
		expect(normalizeSpeedSaturationTps("300")).toBe(300);
		expect(normalizeSpeedSaturationTps(0.4)).toBe(SPEED_SATURATION_TPS_MIN);
		expect(normalizeSpeedSaturationTps(SPEED_SATURATION_TPS_MAX + 1)).toBe(SPEED_SATURATION_TPS_MAX);
	});
});

const bucketedPoint = (bucket: string, avgTps: number, avgTtft: number | null) => ({
	bucket,
	avg_tps: avgTps,
	// 中位数刻意与平均不同：曲线取中位数，测试才能区分两者
	p50_tps: Number((avgTps * 0.9).toFixed(2)),
	avg_ttft: avgTtft,
	p50_ttft: avgTtft === null ? null : Number((avgTtft * 0.8).toFixed(2)),
	requests: 4,
});

describe("Speed TTFT 第二条线", () => {
	const buckets = ["2026-11-02T00:00:00.000Z", "2026-11-02T01:00:00.000Z", "2026-11-02T02:00:00.000Z"];

	it("曲线取中位数，平均值只保留给 tooltip；缺失的 TTFT 保持为 null，曲线在缺口处断开而不是画成 0 秒", () => {
		const rows = buildSpeedChartRows(
			[bucketedPoint(buckets[0]!, 100, 1.5), bucketedPoint(buckets[2]!, 80, null)],
			buckets,
			"hour",
			"UTC",
		);
		expect(rows.map((row) => row.ttft)).toEqual([1.2, null, null]);
		expect(rows.map((row) => row.avgTtft)).toEqual([1.5, null, null]);
		expect(rows.map((row) => row.tps)).toEqual([90, null, 72]);
		expect(rows.map((row) => row.avgTps)).toEqual([100, null, 80]);
	});

	it("兼容旧响应：没有 avg_ttft / p50_ttft 字段时按缺失处理", () => {
		const legacy = { bucket: buckets[0]!, avg_tps: 90, p50_tps: 80, requests: 3 };
		const rows = buildSpeedChartRows([legacy as never], buckets, "hour", "UTC");
		expect(rows[0]!.ttft).toBeNull();
		expect(rows[0]!.avgTtft).toBeNull();
		expect(rows[0]!.tps).toBe(80);
		expect(rows[0]!.avgTps).toBe(90);
	});

	it("两项色带以 P1 和 P99 为界，真实极值不拉高跨模型共用的刻度", () => {
		const point = {
			...bucketedPoint(buckets[0]!, 100, 1),
			tps_quantiles: [1, 20, 30, 50, 70, 90, 100, 110, 120, 130, 9000],
			p01_tps: 12,
			p99_tps: 520,
			p01_ttft: 0.15,
			p99_ttft: 10,
			ttft_quantiles: [0.1, 0.2, 0.3, 0.4, 0.6, 0.8, 1, 2, 3, 4, 500],
		};
		const model = {
			model: "test",
			provider: "",
			calls: 20,
			requests: 20,
			avg_tps: 100,
			p50_tps: 90,
			avg_ttft: 1,
			p50_ttft: 0.8,
			points: [point],
		};
		const models = [model, { ...model, model: "other", points: [bucketedPoint(buckets[0]!, 150, 2)] }];
		const axes = speedScales(models, true);
		for (const [axis, p99, extreme, typical] of [
			[axes.tps, 520, 9000, 90],
			[axes.ttft, 10, 500, 0.8],
		] as const) {
			expect(axis.project(p99)).toBeLessThanOrEqual(axis.maximum);
			expect(axis.project(extreme)).toBeGreaterThan(axis.maximum);
			expect(axis.project(typical)).toBeGreaterThan(axis.maximum * 0.15);
			expect(axis.unproject(axis.project(typical))).toBeCloseTo(typical);
		}
		const lines = speedScales(models, false);
		expect(lines.tps.maximum).toBeGreaterThanOrEqual(135);
		expect(lines.tps.maximum).toBeLessThan(200);
		const rows = buildSpeedChartRows([point, { ...point, bucket: buckets[2]! }], buckets, "hour", "UTC");
		const layout = speedChartGeometry({
			rows,
			width: 320,
			bucket: "hour",
			timezone: "UTC",
			measureLabel: (label) => ({ width: label.length * 6, height: 15 }),
		});
		for (const metric of ["tps", "ttft"] as const) {
			const chart = metricGeometry(rows, layout, metric, axes[metric]);
			const q =
				metric === "tps" ? [12, 20, 30, 50, 70, 90, 100, 110, 120, 130, 520] : [0.15, 0.2, 0.3, 0.4, 0.6, 0.8, 1, 2, 3, 4, 10];
			expect(chart.quantiles).toEqual([q, undefined, q]);
			expect(chart.isolated).toHaveLength(2);
			expect(chart.points[1]).toBeNull();
		}
		expect(layout.gaps).toHaveLength(1);
	});
	it("精简提示可对照真实极值、色带边界和中位数，旧数据不虚构 P1 或 P99", () => {
		const point = {
			...bucketedPoint(buckets[0]!, 100, 1),
			tps_quantiles: [1, 20, 30, 50, 70, 90, 100, 110, 120, 130, 9000],
			ttft_quantiles: [0.1, 0.2, 0.3, 0.4, 0.6, 0.8, 1, 2, 3, 4, 500],
		};
		const [row, legacy] = buildSpeedChartRows(
			[
				{ ...point, p01_tps: 12, p99_tps: 520, p01_ttft: 0.15, p99_ttft: 10 },
				{ ...point, bucket: buckets[1]! },
			],
			buckets,
			"hour",
			"UTC",
		);
		expect(speedTooltipRows(row!, true).map(({ percentile, tps, ttft }) => [percentile, tps, ttft])).toEqual([
			[100, 9000, 500],
			[99, 520, 10],
			[90, 130, 4],
			[50, 90, 0.8],
			[10, 20, 0.2],
			[1, 12, 0.15],
			[0, 1, 0.1],
		]);
		expect(speedTooltipRows(row!, false)).toEqual([{ percentile: 50, tps: 90, ttft: 0.8 }]);
		expect(legacy!.tpsDistribution?.band).toBeUndefined();
		expect(speedTooltipRows(legacy!, true).map((r) => r.percentile)).toEqual([100, 90, 50, 10, 0]);
	});
	it("首字延迟的提示保留两位小数", () => {
		expect(formatTtft(null)).toBe("-");
		expect(formatTtft(0.456)).toBe("0.46");
	});
});

describe("Speed 横轴右端", () => {
	it("区间包含今天时右端是此刻，历史区间沿用它自己的最后一个桶", () => {
		const now = new Date("2026-11-02T05:35:00.000Z");
		expect(speedChartAxisEnd("2026-11-02", "UTC", now)).toBe(now.getTime());
		// 昨天结束的区间没有「现在」的位置，交给调用方沿用最后一个桶
		expect(speedChartAxisEnd("2026-11-01", "UTC", now)).toBeNull();
		expect(speedChartAxisEnd("", "UTC", now)).toBeNull();
	});

	it("按分桶时区判断今天，而不是按浏览器时区", () => {
		// 2026-11-02T16:30Z 已经是上海的 11 月 3 日 00:30
		const now = new Date("2026-11-02T16:30:00.000Z");
		expect(speedChartAxisEnd("2026-11-03", "Asia/Shanghai", now)).toBe(now.getTime());
		expect(speedChartAxisEnd("2026-11-02", "Asia/Shanghai", now)).toBeNull();
	});

	it("最后一个未走完的桶画在桶起点，右端延伸到此刻而不是下一个整点", () => {
		const buckets = ["2026-11-02T04:00:00.000Z", "2026-11-02T05:00:00.000Z"];
		const rows = buildSpeedChartRows([bucketedPoint(buckets[0]!, 100, 1), bucketedPoint(buckets[1]!, 80, 1)], buckets, "hour", "UTC");
		const now = Date.parse("2026-11-02T05:35:00.000Z");
		const geometry = speedChartGeometry({
			rows,
			width: 320,

			bucket: "hour",
			timezone: "UTC",
			axisEnd: now,
			measureLabel: (label) => ({ width: label.length * 6, height: 15 }),
		});
		const plotWidth = geometry.width - geometry.left - geometry.right;
		// 最后一个桶在 05:00，距右端还有 35 分钟，因此不会贴在右边缘
		const lastCoordinate = geometry.coordinates[geometry.coordinates.length - 1]!;
		expect(lastCoordinate).toBeLessThan(geometry.left + plotWidth - 1);
		// 整段跨度是 04:00–05:35，05:00 落在 60/95 的位置
		expect(lastCoordinate).toBeCloseTo(geometry.left + (plotWidth * 60) / 95, 6);
	});
});
