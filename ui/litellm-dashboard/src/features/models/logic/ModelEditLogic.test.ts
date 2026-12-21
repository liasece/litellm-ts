import { describe, expect, it } from "vitest";
import { createModelEditDraft, prepareModelUpdate } from "./ModelEditLogic";
import type { ProxyModel } from "../support/ModelModels";

function model(maxParallelRequests?: number): ProxyModel {
	return {
		model_name: "demo",
		litellm_params: {
			model: "openai/demo",
			api_key: "test-key",
			...(maxParallelRequests === undefined ? {} : { max_parallel_requests: maxParallelRequests }),
		},
		model_info: { id: "demo-deployment" },
	} as never;
}

describe("model edit concurrency limit", () => {
	it("reads the stored limit and sends an explicit positive value", () => {
		const current = model(3);
		const draft = createModelEditDraft(current);
		expect(draft["max_parallel_requests"]).toBe(3);

		const update = prepareModelUpdate({ ...draft, max_parallel_requests: 5 }, current);
		expect(update.litellm_params["max_parallel_requests"]).toBe(5);
	});

	it("sends null when cleared so the PATCH merge removes an old value hidden in extra params", () => {
		const current = model(3);
		const draft = createModelEditDraft(current);
		const update = prepareModelUpdate({ ...draft, max_parallel_requests: null }, current);
		expect(update.litellm_params["max_parallel_requests"]).toBeNull();
	});
});
