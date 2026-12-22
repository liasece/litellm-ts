import { streamFallbackDecisions } from "../../observability/MetricCatalog";
import {
	attachStreamFallbackDecision,
	normalizeStreamFallbackDecision,
	recordStreamFallbackDecision,
	type StreamFallbackDecision,
} from "./StreamFallbackDecision";

describe("stream fallback decisions", () => {
	it("records a low-cardinality metric and snapshots only stable fields", () => {
		const labels = { outcome: "skipped", reason: "answer_committed", protocol: "responses" } as const;
		const before = streamFallbackDecisions.value(labels);
		const decision = recordStreamFallbackDecision(
			{
				outcome: "skipped",
				reason: "answer_committed",
				attempted_models: ["primary"],
				locked_by: { eventType: "response.output_text.delta", kind: "answer", sequenceNumber: 4 },
			},
			"responses",
		);
		expect(streamFallbackDecisions.value(labels)).toBe(before + 1);
		expect(normalizeStreamFallbackDecision({ ...decision, extra: "secret" } as StreamFallbackDecision)).toEqual(decision);
	});

	it("attaches the decision to the thrown error without making it enumerable", () => {
		const error = new Error("upstream failed");
		const decision = recordStreamFallbackDecision(
			{
				outcome: "exhausted",
				reason: "no_fallback_plan",
				attempted_models: ["openkodo/deepseek-v4.1-flash-1214"],
			},
			"responses",
		);
		attachStreamFallbackDecision(error, decision);
		expect(Object.keys(error)).not.toContain("_fallbackDecision");
		expect(normalizeStreamFallbackDecision((error as unknown as Record<string, unknown>)["_fallbackDecision"])).toEqual(decision);
	});

	it("drops malformed external decisions instead of persisting arbitrary metadata", () => {
		expect(normalizeStreamFallbackDecision({ outcome: "made_up", reason: "x", attempted_models: [1] })).toBeUndefined();
		expect(normalizeStreamFallbackDecision("not-an-object")).toBeUndefined();
	});
});
