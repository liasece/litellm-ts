import { describe, expect, it } from "vitest";
import { MAX_COMPARE_DEPLOYMENTS, compareReady, toggleCompareSelection } from "./ModelCompareLogic";

describe("deployment comparison selection", () => {
	it("toggles a deployment in and out while preserving order", () => {
		expect(toggleCompareSelection([], "a").ids).toEqual(["a"]);
		expect(toggleCompareSelection(["a", "b"], "c").ids).toEqual(["a", "b", "c"]);
		expect(toggleCompareSelection(["a", "b", "c"], "b").ids).toEqual(["a", "c"]);
	});

	it("keeps the existing columns when the limit is reached instead of dropping the oldest", () => {
		const full = Array.from({ length: MAX_COMPARE_DEPLOYMENTS }, (_, index) => "model-" + index);
		const result = toggleCompareSelection(full, "overflow");
		expect(result.rejected).toBe(true);
		expect(result.ids).toEqual(full);
	});

	it("requires at least two columns to open the comparison", () => {
		expect(compareReady([])).toBe(false);
		expect(compareReady(["a"])).toBe(false);
		expect(compareReady(["a", "b"])).toBe(true);
	});
});
