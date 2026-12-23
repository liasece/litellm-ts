import { describe, expect, it } from "vitest";
import { localDateTime, subtractInterval, utcApiDate } from "./LogsDateLogic";
import { logsQuery } from "./LogsQueryLogic";
import { readLogsUrlState, writeLogsUrlState } from "./LogsUrlLogic";
import { FILTER_KEYS } from "./LogsFilterLogic";
import {
	computeTimeWindow,
	customTimeDraft,
	defaultTimeDraft,
	formatDuration,
	formatTimeRangeText,
	presetTimeDraft,
	ratioForTime,
	snapTime,
	timeAtRatio,
	timeTicks,
	validateTimeRange,
} from "./LogsTimeRangeLogic";

const NOW = new Date(2026, 10, 23, 14, 30);
const DEFAULTS = { startTime: "2026-11-20T10:00", endTime: "2026-11-23T14:30" };

describe("logs time range drafts", () => {
	it("keeps presets as finite start plus unlimited end", () => {
		const draft = presetTimeDraft({ value: 1, unit: "hours" }, NOW);
		expect(draft.startUnbounded).toBe(false);
		expect(draft.endUnbounded).toBe(true);
		expect(draft.startTime).toBe(subtractInterval(1, "hours", NOW));
		expect(draft.endTime).toBe(localDateTime(NOW));
	});

	it("canonicalizes All Time to two unlimited sides", () => {
		const draft = defaultTimeDraft(NOW);
		expect(draft.startUnbounded).toBe(true);
		expect(draft.endUnbounded).toBe(true);
		expect(draft.preset).toEqual({ value: 0, unit: "all" });
	});

	it("rejects invalid, equal and reversed finite ranges", () => {
		expect(validateTimeRange(customTimeDraft("", DEFAULTS.endTime))).toBe("Start time is invalid");
		expect(validateTimeRange(customTimeDraft("2026-11-23T10:00", "2026-11-23T10:00"))).toBe("Start must be before end");
		expect(validateTimeRange(customTimeDraft("2026-11-23T11:00", "2026-11-23T10:00"))).toBe("Start must be before end");
		expect(validateTimeRange(customTimeDraft("", DEFAULTS.endTime, true, false))).toBeNull();
	});
});

describe("logs time range text and duration", () => {
	it("writes From / Until only when one side is genuinely unlimited", () => {
		expect(formatTimeRangeText(customTimeDraft("2026-11-17T10:00", "2026-11-23T13:00"))).toContain("→");
		expect(formatTimeRangeText(customTimeDraft("2026-11-17T10:00", "2026-11-23T13:00", false, true))).toMatch(/^From /);
		expect(formatTimeRangeText(customTimeDraft("2026-11-17T10:00", "2026-11-23T13:00", true, false))).toMatch(/^Until /);
		expect(formatTimeRangeText(customTimeDraft("", "", true, true))).toBe("All Time");
	});

	it("formats a closed duration without inventing open-ended hours", () => {
		expect(formatDuration("2026-11-17T07:00", "2026-11-17T13:00", false, false)).toBe("6h 0m");
		expect(formatDuration("", "", true, true)).toBe("All time");
		expect(formatDuration("2026-11-17T10:00", "", false, true)).toMatch(/^From /);
	});
});

describe("logs time timeline", () => {
	it("fits the selected range into the view and keeps ratios reversible", () => {
		const draft = customTimeDraft("2026-11-17T10:00", "2026-11-23T13:00");
		const view = computeTimeWindow(draft, "week", NOW);
		expect(view.start).toBeLessThan(new Date("2026-11-17T10:00").getTime());
		expect(view.end).toBeGreaterThan(new Date("2026-11-23T13:00").getTime());
		const at = timeAtRatio(0.37, view);
		expect(ratioForTime(at, view)).toBeCloseTo(0.37, 5);
	});

	it("centers a preset window on now instead of start plus one scale span", () => {
		const view = computeTimeWindow(presetTimeDraft({ value: 1, unit: "hours" }, NOW), "week", NOW);
		expect(view.start).toBeLessThan(NOW.getTime());
		expect(view.end - NOW.getTime()).toBeLessThan(4 * 86_400_000);
	});

	it("shows a recent window when both sides are unlimited", () => {
		const view = computeTimeWindow(defaultTimeDraft(NOW), "week", NOW);
		expect(view.start).toBeLessThan(NOW.getTime());
		expect(view.end).toBeGreaterThanOrEqual(NOW.getTime());
		expect(timeTicks(view, "week")).toHaveLength(4);
	});

	it("snaps drag values by the active scale", () => {
		const exact = new Date(2026, 10, 23, 10, 0).getTime();
		expect(snapTime(exact + 7 * 60_000, "week")).toBe(exact);
		expect(snapTime(exact + 8 * 60_000, "week")).toBe(exact + 15 * 60_000);
		expect(snapTime(exact + 2 * 3_600_000, "month")).toBe(exact + 2 * 3_600_000);
	});
});

describe("logs time URL and query", () => {
	it("restores an open start from explicit flags", () => {
		const state = readLogsUrlState("?logs_custom_date=1&logs_start_unbounded=1&logs_end=2026-11-23T13:00", DEFAULTS);
		expect(state.isCustomDate).toBe(true);
		expect(state.startUnbounded).toBe(true);
		expect(state.endUnbounded).toBe(false);
		expect(state.endTime).toBe("2026-11-23T13:00");
	});

	it("writes only the finite side and round-trips the flag", () => {
		const state = readLogsUrlState("?logs_custom_date=1&logs_start_unbounded=1&logs_end=2026-11-23T13:00", DEFAULTS);
		const params = writeLogsUrlState(new URLSearchParams("page=logs"), state);
		expect(params.get("logs_start")).toBeNull();
		expect(params.get("logs_start_unbounded")).toBe("1");
		expect(params.get("logs_end")).toBe("2026-11-23T13:00");
		const restored = readLogsUrlState("?" + params.toString(), DEFAULTS);
		expect(restored.startUnbounded).toBe(true);
		expect(restored.isCustomDate).toBe(true);
	});

	it("sends only the dates that are finite", () => {
		const openStart = readLogsUrlState("?logs_custom_date=1&logs_start_unbounded=1&logs_end=2026-11-23T13:00", DEFAULTS);
		const startQuery = logsQuery(openStart, { userId: "u", role: "Admin" });
		expect(startQuery.has("start_date")).toBe(false);
		expect(startQuery.get("end_date")).toBe(utcApiDate("2026-11-23T13:00"));

		const preset = readLogsUrlState("?logs_time_value=1&logs_time_unit=hours", DEFAULTS);
		const presetQuery = logsQuery(preset, { userId: "u", role: "Admin" });
		expect(presetQuery.has("start_date")).toBe(true);
		expect(presetQuery.has("end_date")).toBe(false);

		const allTime = readLogsUrlState("", DEFAULTS);
		const allQuery = logsQuery(allTime, { userId: "u", role: "Admin" });
		expect(allQuery.has("start_date")).toBe(false);
		expect(allQuery.has("end_date")).toBe(false);
	});
});

describe("logs model multi-value filter", () => {
	it("从重复的 model_id 参数恢复多个部署 ID", () => {
		const state = readLogsUrlState("?model_id=gpt-4-0613&model_id=claude-3-7", DEFAULTS);
		expect(state.filters[FILTER_KEYS.MODEL]).toEqual(["gpt-4-0613", "claude-3-7"]);
	});

	it("单个 model_id 也恢复成数组，空值被忽略", () => {
		expect(readLogsUrlState("?model_id=gpt-4-0613", DEFAULTS).filters[FILTER_KEYS.MODEL]).toEqual(["gpt-4-0613"]);
		expect(readLogsUrlState("?model_id=", DEFAULTS).filters[FILTER_KEYS.MODEL]).toEqual([]);
		expect(readLogsUrlState("", DEFAULTS).filters[FILTER_KEYS.MODEL]).toEqual([]);
	});

	it("把多个部署 ID 写回重复参数并保留顺序", () => {
		const state = readLogsUrlState("", DEFAULTS);
		state.filters[FILTER_KEYS.MODEL] = ["gpt-4-0613", "claude-3-7"];
		const params = writeLogsUrlState(new URLSearchParams("page=logs"), state);
		expect(params.getAll("model_id")).toEqual(["gpt-4-0613", "claude-3-7"]);
	});

	it("查询参数为每个部署 ID 各发一个 model_id", () => {
		const state = readLogsUrlState("?model_id=gpt-4-0613&model_id=claude-3-7", DEFAULTS);
		const query = logsQuery(state, { userId: "u", role: "Admin" });
		expect(query.getAll("model_id")).toEqual(["gpt-4-0613", "claude-3-7"]);
	});

	it("没有模型筛选时不发送 model_id", () => {
		const state = readLogsUrlState("", DEFAULTS);
		const query = logsQuery(state, { userId: "u", role: "Admin" });
		expect(query.has("model_id")).toBe(false);
	});
});
