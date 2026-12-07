import { describe, expect, it } from "vitest";
import {
	buildSpeedChartRows,
	buildSpeedStrokeStops,
	formatTtft,
	formatTtftAxis,
	normalizeSpeedSaturationTps,
	resolveSpeedTtftMax,
	SPEED_FULL_SATURATION_TPS,
	SPEED_SATURATION_TPS_MAX,
	SPEED_SATURATION_TPS_MIN,
	speedStrokeColor,
} from "./ModelSpeedLogic";
import { speedChartGeometry } from "./SpeedChartGeometryLogic";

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
	p50_tps: avgTps,
	avg_ttft: avgTtft,
	p50_ttft: avgTtft === null ? null : Number((avgTtft * 0.8).toFixed(2)),
	requests: 4,
});

describe("Speed TTFT 第二条线", () => {
	const buckets = ["2026-11-02T00:00:00.000Z", "2026-11-02T01:00:00.000Z", "2026-11-02T02:00:00.000Z"];

	it("把缺失的 TTFT 保持为 null，曲线在缺口处断开而不是画成 0 秒", () => {
		const rows = buildSpeedChartRows(
			[bucketedPoint(buckets[0]!, 100, 1.5), bucketedPoint(buckets[2]!, 80, null)],
			buckets,
			"hour",
			"UTC",
		);
		expect(rows.map((row) => row.ttft)).toEqual([1.5, null, null]);
		expect(rows.map((row) => row.p50Ttft)).toEqual([1.2, null, null]);
		// TPS 曲线不受 TTFT 缺失影响
		expect(rows.map((row) => row.tps)).toEqual([100, null, 80]);
	});

	it("兼容旧响应：没有 avg_ttft 字段时按缺失处理", () => {
		const legacy = { bucket: buckets[0]!, avg_tps: 90, p50_tps: 80, requests: 3 };
		const rows = buildSpeedChartRows([legacy as never], buckets, "hour", "UTC");
		expect(rows[0]!.ttft).toBeNull();
		expect(rows[0]!.tps).toBe(90);
	});

	it("跨卡片共用同一个 TTFT 上限，并忽略没有样本的模型", () => {
		expect(resolveSpeedTtftMax([])).toBe(0);
		expect(resolveSpeedTtftMax([{ points: [{ avg_ttft: 2 }, { avg_ttft: null }] }, { points: [{ avg_ttft: 7.5 }] }] as never)).toBe(
			7.5,
		);
	});

	it("右轴按 TTFT 上限生成刻度，并给右侧标签预留边距", () => {
		const rows = buildSpeedChartRows([bucketedPoint(buckets[0]!, 100, 1), bucketedPoint(buckets[1]!, 50, 4)], buckets, "hour", "UTC");
		const withoutTtft = speedChartGeometry({
			rows,
			width: 320,
			maximum: 100,
			bucket: "hour",
			timezone: "UTC",
			measureLabel: (label) => ({ width: label.length * 6, height: 15 }),
		});
		const withTtft = speedChartGeometry({
			rows,
			width: 320,
			maximum: 100,
			ttftMaximum: 4,
			bucket: "hour",
			timezone: "UTC",
			measureLabel: (label) => ({ width: label.length * 6, height: 15 }),
		});
		expect(withoutTtft.ttftMaximum).toBe(0);
		expect(withoutTtft.ttftTicks).toEqual([]);
		expect(withoutTtft.ttftPath).toBe("");
		expect(withTtft.ttftMaximum).toBe(4);
		expect(withTtft.ttftTicks.length).toBeGreaterThan(1);
		// 最大值落在绘图区顶端，0 落在底端
		const top = withTtft.top,
			bottom = withTtft.height - withTtft.bottom;
		const ticks = withTtft.ttftTicks;
		expect(Math.min(...ticks.map((tick) => tick.coordinate))).toBeCloseTo(top, 6);
		expect(Math.max(...ticks.map((tick) => tick.coordinate))).toBeCloseTo(bottom, 6);
		expect(withTtft.right).toBeGreaterThan(withoutTtft.right);
		expect(withTtft.ttftDots).toHaveLength(2);
		expect(withTtft.ttftPath).not.toBe("");
	});

	it("TTFT 显示保留两位小数，右轴刻度更紧凑", () => {
		expect(formatTtft(null)).toBe("-");
		expect(formatTtft(0.456)).toBe("0.46");
		expect(formatTtftAxis(0)).toBe("0");
		expect(formatTtftAxis(0.456)).toBe("0.5s");
		expect(formatTtftAxis(12.4)).toBe("12s");
	});
});
