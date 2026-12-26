import type { DisplayProxyModel, ProxyModel } from "../support/ModelModels";
import { modelRecord, modelString } from "../support/ModelModels";
import { parsePeakPricing } from "./ModelPriceTierLogic";
export function transformModels(rows: readonly ProxyModel[]): DisplayProxyModel[] {
	return rows.map((source) => {
		const model: ProxyModel = { ...source, litellm_params: { ...source.litellm_params }, model_info: { ...source.model_info } };
		const name = modelString(model.litellm_params.model) || null;
		const custom = modelString(model.litellm_params.custom_llm_provider);
		const pieces = name?.split("/") ?? [];
		// The deployment response already resolves the provider using the active price snapshot.
		const provider = name
			? custom || (pieces.length === 1 ? modelString(model.model_info.litellm_provider) || "openai" : pieces[0])
			: "-";
		const perMillion = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value) * 1_000_000);
		return {
			...model,
			provider,
			litellm_model_name: name,
			input_cost: perMillion(model.model_info.input_cost_per_token),
			output_cost: perMillion(model.model_info.output_cost_per_token),
			cache_read_input_cost: perMillion(model.model_info.cache_read_input_token_cost),
			peak_pricing: parsePeakPricing(model.model_info.peak_pricing) ?? null,
			max_tokens: model.model_info.max_tokens,
			max_input_tokens: model.model_info.max_input_tokens,
			context_window: model.model_info.max_input_tokens ?? model.model_info.context_window ?? null,
			max_output_tokens: model.model_info.max_output_tokens ?? null,
			api_base: model.litellm_params.api_base,
			cleanedLitellmParams: Object.fromEntries(
				Object.entries(model.litellm_params).filter(([name]) => name !== "model" && name !== "api_base"),
			),
		};
	});
}
export function deploymentIconProps(model: DisplayProxyModel) {
	return {
		model: modelString(model.litellm_params.model) || model.litellm_model_name || model.model_name,
		provider: modelString(model.litellm_params.custom_llm_provider) || model.provider,
		baseModel: modelString(model.model_info.base_model) || modelString(model.litellm_params.base_model),
	};
}
export function modelDisplayName(model: ProxyModel): string {
	const info = modelRecord(model.model_info);
	return modelString(info.team_public_model_name) || model.model_name || "-";
}
export function modelPriceIdentity(model: ProxyModel) {
	return { model_id: model.model_info.id ?? undefined, model_name: model.model_name };
}

/** ModelInfoView normalizes raw detail rows without enriching its overview from the list projection. */
export function normalizeModelDetails(source: ProxyModel): DisplayProxyModel {
	const numeric = (value: unknown): number | null => (value == null ? null : Number(value));
	return {
		...source,
		litellm_params: { ...source.litellm_params },
		model_info: { ...source.model_info },
		provider: modelString(source.provider) || modelString(source.litellm_params.custom_llm_provider),
		litellm_model_name:
			modelString(source.litellm_model_name) ||
			modelString(source.litellm_params.litellm_model_name) ||
			modelString(source.litellm_params.model) ||
			modelString(source.model_info.key) ||
			null,
		input_cost: numeric(source.input_cost),
		output_cost: numeric(source.output_cost),
		cache_read_input_cost: numeric(source.cache_read_input_cost),
		peak_pricing: parsePeakPricing(source.model_info.peak_pricing) ?? null,
		api_base: source.api_base,
		cleanedLitellmParams: modelRecord(source.cleanedLitellmParams),
		max_tokens: source.max_tokens,
		max_input_tokens: source.max_input_tokens,
		context_window: source.context_window ?? source.model_info.max_input_tokens ?? source.model_info.context_window ?? null,
		max_output_tokens: source.max_output_tokens ?? source.model_info.max_output_tokens ?? null,
	};
}
