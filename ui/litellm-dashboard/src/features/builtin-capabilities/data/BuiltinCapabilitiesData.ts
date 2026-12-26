import { queryCredentials } from "../../models/data/ModelQueries";
import { z } from "zod";
import { requestJson } from "../../gateway/data/Requests";
import type { Capabilities } from "../support/BuiltinCapabilitiesModels";
const executor = z.discriminatedUnion("type", [
	z.object({ type: z.literal("model"), model: z.string(), max_output_tokens: z.number().optional() }).passthrough(),
	z
		.object({
			type: z.literal("deepseek_tools"),
			api_base: z.string(),
			credential_name: z.string(),
			timeout_ms: z.number(),
			search_count: z.number(),
			search_need_content: z.boolean(),
			localization: z.string(),
		})
		.passthrough(),
]);
const settings = z
	.object({
		enabled: z.boolean(),
		always_inject: z.boolean(),
		handler_model: z.string(),
		executors: z.array(executor),
		max_iterations: z.number(),
		max_output_tokens: z.number(),
	})
	.passthrough();
const candidate = z.object({ model_name: z.string(), type: z.enum(["model", "alias"]), mode: z.string() }).passthrough();
const response = z
	.object({
		capabilities: z.object({ vision: settings, image_generation: settings, web: settings }),
		available_models: z.array(candidate),
		image_generation_available_models: z.array(candidate),
		web_available_models: z.array(candidate),
	})
	.passthrough();
const path = "/builtin-capabilities";
export function queryCapabilities(signal?: AbortSignal) {
	return requestJson(path, { signal });
}
export const builtinCapabilitiesApi = {
	load: async (signal?: AbortSignal) => response.parse(await queryCapabilities(signal)),
	save: (capabilities: Capabilities) =>
		requestJson(path, { method: "PUT", body: JSON.stringify(capabilities) }, (raw) => response.parse(raw)),
	credentials: async (signal?: AbortSignal) => {
		const result = await queryCredentials(signal);
		return z
			.object({ credentials: z.array(z.object({ credential_name: z.string() }).passthrough()) })
			.passthrough()
			.parse(result)
			.credentials.map(({ credential_name }) => ({ value: credential_name, label: credential_name }));
	},
};
export type BuiltinCapabilitiesApi = typeof builtinCapabilitiesApi;
