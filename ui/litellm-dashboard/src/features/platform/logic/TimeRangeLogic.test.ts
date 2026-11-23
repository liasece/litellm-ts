import { describe, expect, it } from "vitest";
import {
	ALL_TIME_UNIT,
	customTimeDraft,
	defaultTimeDraft,
	formatTimeRangeText,
	intervalLabel,
	presetTimeDraft,
	validateTimeRange,
} from "./TimeRangeLogic";
import { DATE_RANGE_PRESETS, timestampMs, useTimeRangeFilter } from "../ui/useTimeRangeFilter";

const PRESETS = [
	{ label: "All Time", value: 0, unit: ALL_TIME_UNIT },
	{ label: "Last 7 Days", value: 7, unit: "days" },
	{ label: "Last 30 Days", value: 30, unit: "days" },
];

describe("platform time range presets", () => {
	it("reads labels from the caller's preset table instead of a global one", () => {
		expect(intervalLabel({ value: 7, unit: "days" }, PRESETS)).toBe("Last 7 Days");
		expect(intervalLabel({ value: 7, unit: "days" })).toBe("Custom");
	});

	it("uses the preset label for chips and falls back to concrete bounds for custom ranges", () => {
		expect(formatTimeRangeText(presetTimeDraft({ value: 7, unit: "days" }, new Date(2026, 10, 23, 14, 30)), PRESETS)).toBe(
			"Last 7 Days",
		);
		expect(formatTimeRangeText(customTimeDraft("2026-11-17T10:00", "2026-11-23T13:00"), PRESETS)).toContain("→");
		expect(formatTimeRangeText(customTimeDraft("2026-11-17T10:00", "", false, true), PRESETS)).toMatch(/^From /);
		expect(formatTimeRangeText(customTimeDraft("", "", true, true), PRESETS)).toBe("All Time");
	});

	it("keeps a 30-day preset readable in the chip instead of falling back to Custom", () => {
		const filter = useTimeRangeFilter<Record<string, unknown>>({
			key: "created_at",
			label: "Created At",
			presets: DATE_RANGE_PRESETS,
			getValue: (row) => row.created_at,
		});
		filter.apply(presetTimeDraft({ value: 30, unit: "days" }, new Date(2026, 10, 23, 14, 30)));
		expect(filter.activeFilter?.text).toBe("Last 30 Days");
	});

	it("keeps All Time as two unbounded sides and rejects reversed finite ranges", () => {
		const all = defaultTimeDraft(new Date(2026, 10, 23, 14, 30));
		expect(all.startUnbounded).toBe(true);
		expect(all.endUnbounded).toBe(true);
		expect(all.preset?.unit).toBe(ALL_TIME_UNIT);
		expect(validateTimeRange(customTimeDraft("2026-11-23T10:00", "2026-11-23T10:00"))).toBe("Start must be before end");
		expect(validateTimeRange(customTimeDraft("", "2026-11-23T10:00", true, false))).toBeNull();
	});
});

describe("platform time value normalization", () => {
	it("accepts ISO strings, second and millisecond timestamps, and rejects empty values", () => {
		expect(timestampMs("2026-11-23T13:00:00.000Z")).toBe(Date.parse("2026-11-23T13:00:00.000Z"));
		expect(timestampMs(1_763_902_800)).toBe(1_763_902_800_000);
		expect(timestampMs(1_763_902_800_000)).toBe(1_763_902_800_000);
		expect(timestampMs(null)).toBeNull();
		expect(timestampMs("")).toBeNull();
		expect(timestampMs("not a date")).toBeNull();
	});
});
