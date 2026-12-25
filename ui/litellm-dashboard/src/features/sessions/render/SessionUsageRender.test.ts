import { describe, it, expect } from "vitest";
import { usageGeometry, usageIndexAt } from "./SessionUsageRender";
import { inputHitRate } from "../logic/SessionDetailLogic";
import type { SessionUsagePoint } from "../data/SessionDetailData";

function point(id: string, prompt: number, events: string[]): SessionUsagePoint {
	return {
		request_id: id,
		startTime: "2026-11-01T00:00:00Z",
		endTime: "2026-11-01T00:00:02Z",
		model: "model",
		prompt_tokens: prompt,
		completion_tokens: 200,
		total_tokens: prompt + 200,
		cache_read_input_tokens: prompt / 4,
		cache_creation_input_tokens: prompt / 2,
		spend: 0.4,
		request_count: 2,
		context_tokens: prompt / 2,
		events,
	};
}
describe("per-session usage", () => {
	it("uses the input denominator once, breaks the line for absent input, retains overlapping event types", () => {
		const points = [point("a", 100, ["model_switch", "retry"]), point("b", 0, ["fork"]), point("c", 200, ["model_switch", "compact"])];
		const geometry = usageGeometry(points);
		expect(inputHitRate(points[0]!)).toBe(25);
		expect(inputHitRate(points[1]!)).toBeNull();
		expect(geometry.cache.stroke.match(/M/g)).toHaveLength(2);
		expect(geometry.contextMax).toBe(100);
		expect(geometry.markers.map((m) => [m.kind, m.indexes])).toEqual([
			["model_switch", [0, 2]],
			["compact", [2]],
			["retry", [0]],
			["fork", [1]],
		]);
	});
	it("maps the final edge and single-request sessions to a valid request", () => {
		expect(usageIndexAt(1, 160)).toBe(159);
		expect(usageIndexAt(-0.1, 1)).toBe(0);
		expect(usageGeometry([point("a", 0, [])]).context.stroke).not.toContain("NaN");
	});
});
