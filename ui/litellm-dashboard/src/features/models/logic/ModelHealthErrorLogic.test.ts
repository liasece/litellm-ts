import { describe, expect, it } from "vitest";
import { healthFailureReason } from "./ModelHealthErrorLogic";
import type { ModelHealthStatus } from "../support/ModelModels";

const statusOf = (patch: Partial<ModelHealthStatus>): ModelHealthStatus => ({
	status: "unhealthy",
	lastCheck: "2026/12/1 10:00:00",
	loading: false,
	...patch,
});

describe("health failure reason shown on the badge tooltip", () => {
	it("prefers the raw error message over the lossy summary", () => {
		expect(healthFailureReason(statusOf({ error: "AuthenticationError: 401", fullError: "Provider returned HTTP 401" }))).toBe(
			"Provider returned HTTP 401",
		);
	});

	it("drops stack frames from a request exception", () => {
		expect(
			healthFailureReason(
				statusOf({
					error: "HttpApiError",
					fullError:
						"HttpApiError: Model or alias is unreachable: demo\n    at async requestJson (HttpApiClient.ts:56:9)\n    at async one (ModelHealthStore.ts:71:20)",
				}),
			),
		).toBe("HttpApiError: Model or alias is unreachable: demo");
	});

	it("falls back to the summary when the store has no raw text", () => {
		expect(healthFailureReason(statusOf({ error: "TimeoutError: 408" }))).toBe("TimeoutError: 408");
	});

	it("explains a failure that carries no error text instead of opening an empty bubble", () => {
		expect(healthFailureReason(statusOf({}))).toBe("No error message was recorded for this health check.");
	});

	it("has no reason to show unless the last check failed", () => {
		expect(healthFailureReason(statusOf({ status: "healthy", error: "stale failure" }))).toBe("");
		expect(healthFailureReason(statusOf({ status: "checking" }))).toBe("");
		expect(healthFailureReason(undefined)).toBe("");
	});
});
