import { describe, expect, it } from "vitest";
import { countHealthBuckets, healthBucket, matchesHealthFilter, type ModelHealthFilter } from "./ModelListFilterLogic";
import type { DisplayProxyModel, ModelHealthStatus } from "../support/ModelModels";

function model(id: string): DisplayProxyModel {
	return {
		model_name: "gpt-5",
		model_info: { id },
		litellm_params: {},
		provider: "openai",
		litellm_model_name: "openai/gpt-5",
		input_cost: 1,
		output_cost: 2,
		cache_read_input_cost: null,
		api_base: undefined,
		cleanedLitellmParams: {},
		max_tokens: null,
		max_input_tokens: null,
	} as DisplayProxyModel;
}

const status = (value: ModelHealthStatus["status"]): ModelHealthStatus => ({ status: value, lastCheck: "None", loading: false });

describe("model list health filter", () => {
	it("treats never-checked and unknown as one bucket so both are selectable", () => {
		expect(healthBucket(undefined)).toBe("unknown");
		expect(healthBucket("none")).toBe("unknown");
		expect(healthBucket("unknown")).toBe("unknown");
		expect(healthBucket("healthy")).toBe("healthy");
		expect(healthBucket("unhealthy")).toBe("unhealthy");
		expect(healthBucket("checking")).toBe("checking");
	});

	it("matches only the selected bucket and passes everything for all", () => {
		expect(matchesHealthFilter("healthy", "healthy")).toBe(true);
		expect(matchesHealthFilter("healthy", "unhealthy")).toBe(false);
		expect(matchesHealthFilter(undefined, "unknown")).toBe(true);
		const filters: ModelHealthFilter[] = ["all"];
		expect(matchesHealthFilter(undefined, filters[0])).toBe(true);
	});

	it("counts loaded rows by the same buckets the filter uses", () => {
		const statuses = { a: status("healthy"), b: status("unhealthy"), c: status("checking") };
		expect(countHealthBuckets([model("a"), model("b"), model("c"), model("d")], statuses)).toEqual({
			healthy: 1,
			unhealthy: 1,
			checking: 1,
			unknown: 1,
			total: 4,
		});
	});
});
