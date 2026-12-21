import { describe, expect, it } from "vitest";
import { requestComposition } from "./UsageRequestCompositionLogic";

describe("request composition", () => {
	it("makes the missing bucket explicit from the daily-activity summary snapshot", () => {
		const composition = requestComposition({
			total_api_requests: 77814,
			total_successful_requests: 76747,
			total_failed_requests: 394,
		});
		expect(composition.unclassified).toBe(673);
		expect(composition.total).toBe(composition.successful + composition.failed + composition.unclassified);
		expect(composition.successRate).toBeCloseTo(98.63, 2);
		expect(composition.unclassifiedShare).toBeCloseTo(0.865, 2);
	});

	it("has no undefined percentage when the selected range contains no requests", () => {
		expect(requestComposition({ total_api_requests: 0, total_successful_requests: 0, total_failed_requests: 0 })).toEqual({
			total: 0,
			successful: 0,
			failed: 0,
			unclassified: 0,
			successRate: null,
			unclassifiedShare: null,
		});
	});

	it("never invents a negative bucket when inconsistent inputs arrive", () => {
		const composition = requestComposition({
			total_api_requests: 10,
			total_successful_requests: 8,
			total_failed_requests: 4,
		});
		expect(composition.unclassified).toBe(0);
	});
});
