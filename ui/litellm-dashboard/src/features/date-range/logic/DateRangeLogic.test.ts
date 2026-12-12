import { expect, it } from "vitest";
import { relativeDateOptions } from "../support/DateRangeModels";
import { localDateString, relativeDateRange } from "./DateRangeLogic";

it("counts the end date once when a rolling window crosses a year boundary", () => {
	const now = new Date(2026, 0, 5, 11, 45);
	for (const [label, start] of [
		["7d", "2025-12-30"],
		["30d", "2025-12-07"],
	]) {
		const option = relativeDateOptions.find((item) => item.shortLabel === label);
		if (!option) throw new Error("Missing date range");
		const { from, to } = relativeDateRange(option, now);
		expect(from && localDateString(from)).toBe(start);
		expect(to && localDateString(to)).toBe("2026-01-05");
		expect(to?.getHours()).toBe(23);
	}
});
