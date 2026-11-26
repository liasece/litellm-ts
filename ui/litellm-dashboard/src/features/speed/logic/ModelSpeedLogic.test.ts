import { describe, expect, it } from "vitest";
import {
	buildSpeedStrokeStops,
	normalizeSpeedSaturationTps,
	SPEED_FULL_SATURATION_TPS,
	SPEED_SATURATION_TPS_MAX,
	SPEED_SATURATION_TPS_MIN,
	speedStrokeColor,
} from "./ModelSpeedLogic";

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
