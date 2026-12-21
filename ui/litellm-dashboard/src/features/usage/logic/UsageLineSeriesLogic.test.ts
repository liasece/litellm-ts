import { describe, expect, it } from "vitest";
import { usageLineDash } from "./UsageLineSeriesLogic";

describe("usage line visual encoding", () => {
	it("gives the up-to-nine rates distinct dash patterns including a solid first line, and wraps by its own index", () => {
		const patterns = Array.from({ length: 9 }, (_, index) => usageLineDash(index).join(","));
		expect(new Set(patterns).size).toBe(9);
		expect(patterns[0]).toBe("");
		expect(usageLineDash(9)).toEqual(usageLineDash(0));
	});
});
