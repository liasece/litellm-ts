import { t } from "@/features/platform/i18n/Locale";
import { modelRecord, modelString, modelStrings, type ProxyModel, type ModelDeploymentRequest } from "../support/ModelModels";
import {
	isSubscriptionProviderSlug,
	providerSlugFromValue,
	subscriptionModelName,
} from "../../subscriptions/logic/SubscriptionProviderLogic";
export type ModelEditDraft = Record<string, unknown>;
export function createModelEditDraft(model: ProxyModel): ModelEditDraft {
	const params = model.litellm_params,
		info = model.model_info;
	// 0 单价是表单留空留下的占位值，不是「免费」；回显成空，保存时删除，交给上游价。
	const cost = (name: string) => {
		const value = params[name] ?? info[name];
		const numeric = Number(value);
		return value == null || !Number.isFinite(numeric) || numeric <= 0 ? null : numeric * 1_000_000;
	};
	return {
		model_name: model.model_name,
		litellm_model_name: params.litellm_model_name ?? params.model ?? info.key ?? null,
		override_model_name: info.override_model_name ?? undefined,
		override_reasoning_effort: info.override_reasoning_effort ?? undefined,
		force_reasoning_effort: info.force_reasoning_effort ?? undefined,
		disabled_reasoning_effort: info.disabled_reasoning_effort ?? undefined,
		api_base: params.api_base,
		custom_llm_provider: params.custom_llm_provider,
		organization: params.organization,
		tpm: params.tpm,
		rpm: params.rpm,
		max_parallel_requests: positiveInteger(params.max_parallel_requests),
		max_retries: params.max_retries,
		timeout: params.timeout,
		stream_timeout: params.stream_timeout,
		input_cost: cost("input_cost_per_token"),
		output_cost: cost("output_cost_per_token"),
		max_input_tokens: info.max_input_tokens ?? null,
		max_output_tokens: info.max_output_tokens ?? null,
		cache_control: Boolean(params.cache_control_injection_points),
		cache_control_injection_points: params.cache_control_injection_points || [],
		model_access_group: modelStrings(info.access_groups),
		enabled_builtin_capabilities: modelStrings(info.enabled_builtin_capabilities),
		guardrails: modelStrings(params.guardrails),
		vector_store_ids: modelStrings(params.vector_store_ids),
		health_check_model: modelString(params.model).includes("*") ? info.health_check_model : undefined,
		litellm_credential_name: params.litellm_credential_name || "",
		api_key: params.api_key ?? "",
		delete_api_key: false,
		model_info: JSON.stringify(info, null, 2),
		litellm_extra_params: JSON.stringify(
			Object.fromEntries(Object.entries(params).filter(([key]) => !["api_key", "litellm_credential_name"].includes(key))),
			null,
			2,
		),
	};
}
/**
 * 表单里的「每 1M token 单价」转成 per-token 单价。
 *
 * 留空（或 0）返回 null，PATCH 合并时删除该键，让上游价接管；只有正数才算配置了价格。
 * @param value - 表单值（每 1M token）
 */
function perTokenCost(value: unknown): number | null {
	const numeric = Number(value);
	return Number.isFinite(numeric) && numeric > 0 ? numeric / 1_000_000 : null;
}

/** 并发上限只接受正整数；留空或非法值回显为空，保存时删除（不限制）。 */
function positiveInteger(value: unknown): number | null {
	const numeric = Number(value);
	return Number.isInteger(numeric) && numeric > 0 ? numeric : null;
}

export function prepareModelUpdate(values: ModelEditDraft, current: ProxyModel): ModelDeploymentRequest {
	let extra: Record<string, unknown>;
	try {
		extra = modelRecord(values.litellm_extra_params ? JSON.parse(modelString(values.litellm_extra_params)) : {});
	} catch {
		throw new Error(t("Invalid JSON in LiteLLM Params"));
	}
	delete extra.litellm_credential_name;
	delete extra.api_key;
	const params: Record<string, unknown> = {
		...modelRecord(values.litellm_params),
		...extra,
		model: values.litellm_model_name,
		api_base: values.api_base,
		custom_llm_provider: values.custom_llm_provider,
		organization: values.organization,
		tpm: values.tpm,
		rpm: values.rpm,
		max_retries: values.max_retries,
		timeout: values.timeout,
		stream_timeout: values.stream_timeout,
		input_cost_per_token: perTokenCost(values.input_cost),
		output_cost_per_token: perTokenCost(values.output_cost),
	};
	const credential = modelString(values.litellm_credential_name),
		replacement = typeof values.api_key === "string" ? values.api_key.trim() : "";
	const provider = providerSlugFromValue(values.custom_llm_provider ?? current.litellm_params.custom_llm_provider ?? "");
	if (isSubscriptionProviderSlug(provider)) {
		// Managed providers own their transport credentials; keep them out of the deployment.
		params.api_base = null;
		params.api_key = null;
		params.litellm_credential_name = null;
		params.custom_llm_provider = provider;
		params.model = subscriptionModelName(provider, modelString(params.model));
	} else if (credential) {
		params.litellm_credential_name = credential;
		params.api_key = null;
	} else {
		params.litellm_credential_name = null;
		if (values.delete_api_key) params.api_key = null;
		else if (replacement) params.api_key = replacement;
		else if (current.litellm_params.litellm_credential_name) throw new MissingManualCredentialError();
		else delete params.api_key;
	}
	if (values.guardrails) params.guardrails = values.guardrails;
	if (values.vector_store_ids !== undefined)
		params.vector_store_ids = Array.isArray(values.vector_store_ids) ? values.vector_store_ids : [];
	if (values.cache_control && Array.isArray(values.cache_control_injection_points) && values.cache_control_injection_points.length)
		params.cache_control_injection_points = values.cache_control_injection_points;
	else delete params.cache_control_injection_points;
	// 并发上限留空就发 null（PATCH 合并时删除该键），回到不限流；显式值必须在
	// extra JSON 覆盖之后再写，否则旧 JSON 里的 max_parallel_requests 会把表单值盖回去。
	const maxParallelRequests = positiveInteger(values.max_parallel_requests);
	params.max_parallel_requests = maxParallelRequests;
	let info: Record<string, unknown>;
	try {
		info = values.model_info ? modelRecord(JSON.parse(modelString(values.model_info))) : { ...current.model_info };
	} catch {
		throw new Error(t("Invalid JSON in Model Info"));
	}
	// 限额字段留空即删除，让上游抓到的值重新生效；填了就以配置为准。
	for (const key of ["max_input_tokens", "max_output_tokens"] as const) {
		const value = values[key];
		if (typeof value === "number" && Number.isFinite(value) && value > 0) info[key] = Math.trunc(value);
		else delete info[key];
	}
	if (values.model_access_group) info = { ...info, access_groups: values.model_access_group };
	if (values.health_check_model !== undefined) info.health_check_model = values.health_check_model;
	info = {
		...info,
		override_model_name: values.override_model_name || null,
		override_reasoning_effort: values.override_reasoning_effort || null,
		force_reasoning_effort: values.force_reasoning_effort || null,
		disabled_reasoning_effort: values.disabled_reasoning_effort || null,
		enabled_builtin_capabilities: Array.isArray(values.enabled_builtin_capabilities) ? values.enabled_builtin_capabilities : [],
	};
	return { model_name: modelString(values.model_name), litellm_params: params, model_info: info };
}
export function mergeModelUpdate(current: ProxyModel, response: Record<string, unknown>, payload: ModelDeploymentRequest): ProxyModel {
	const data = Array.isArray(response.data) ? response.data[0] : (response.data ?? response.model ?? response);
	const returned = modelRecord(data);
	if (!Object.keys(returned).length) return { ...current, ...payload, model_info: { ...current.model_info, ...payload.model_info } };
	return {
		...current,
		...returned,
		model_name: modelString(returned.model_name) || current.model_name,
		litellm_params: { ...current.litellm_params, ...modelRecord(returned.litellm_params) },
		model_info: { ...current.model_info, ...modelRecord(returned.model_info) },
	};
}
export function isCodexReasoningModel(provider: unknown, model: unknown): boolean {
	const name = modelString(model).toLowerCase(),
		slug = modelString(provider).toLowerCase();
	if (slug === "anthropic" || name.includes("claude")) return false;
	return slug === "openai" || slug === "codex-subscription" || name.includes("codex") || name.startsWith("gpt-") || /^o\d/.test(name);
}
export interface ModelBasicField {
	key: string;
	label: string;
	editLabel?: string;
	kind: string;
	source?: string;
	tooltip?: string;
	placeholder?: string;
	/** 上游信息里对应的字段名；设置后在标签后显示可 hover 的上游提示。 */
	hint?: string;
	/** 数字输入框的可选语义：步长/最小值/小数位；缺省沿用历史 0.01 步长。 */
	step?: number;
	min?: number;
	precision?: number;
}
export const basicModelFields: readonly ModelBasicField[] = [
	{
		key: "model_name",
		get label() {
			return t("Model Name");
		},
		kind: "suggestion",
		source: "model_name",
	},
	{
		key: "litellm_model_name",
		get label() {
			return t("LiteLLM Model Name");
		},
		kind: "suggestion",
		source: "model",
	},
	{
		key: "override_model_name",
		get label() {
			return t("Model Override");
		},
		kind: "override",
		get tooltip() {
			return t(
				"Always route requests for this model to the selected target first, then fall back along the chain configured on that target.",
			);
		},
	},
	{
		key: "force_reasoning_effort",
		get label() {
			return t("Forced Reasoning Effort");
		},
		kind: "effort",
		get placeholder() {
			return t("Do not force");
		},
		get tooltip() {
			return t(
				"When set, replaces the caller's reasoning effort on the final request sent to the model server, whether or not the request sets one. Takes precedence over the default.",
			);
		},
	},
	{
		key: "override_reasoning_effort",
		get label() {
			return t("Default Reasoning Effort");
		},
		kind: "effort",
		get placeholder() {
			return t("Preserve request value");
		},
		get tooltip() {
			return t(
				"Applies to the final request sent to the model server only when the request does not set a reasoning effort; a caller that chose an effort keeps it.",
			);
		},
	},
	{
		key: "disabled_reasoning_effort",
		get label() {
			return t("Reasoning Effort When Disabled");
		},
		kind: "effort",
		get placeholder() {
			return t("Honor the request to turn thinking off");
		},
		get tooltip() {
			return t(
				"Used when the request explicitly turns thinking off (effort none/off or thinking disabled) but the model cannot disable it: the off request is rewritten to this effort. Leave empty to forward the off request unchanged.",
			);
		},
	},
	{
		key: "input_cost",
		get placeholder() {
			return t("Auto from upstream");
		},
		get label() {
			return t("Input Cost (per 1M tokens)");
		},
		editLabel: "Input Cost (USD / 1M tokens)",
		kind: "number",
		source: "input_cost_per_token",
		hint: "input_cost_per_token",
		get tooltip() {
			return t("Leave empty to use the upstream price; a positive value always wins. 0 is treated as unset.");
		},
	},
	{
		key: "output_cost",
		get placeholder() {
			return t("Auto from upstream");
		},
		get label() {
			return t("Output Cost (per 1M tokens)");
		},
		editLabel: "Output Cost (USD / 1M tokens)",
		kind: "number",
		source: "output_cost_per_token",
		hint: "output_cost_per_token",
		get tooltip() {
			return t("Leave empty to use the upstream price; a positive value always wins. 0 is treated as unset.");
		},
	},
	{
		key: "max_input_tokens",
		get placeholder() {
			return t("Auto from upstream");
		},
		get label() {
			return t("Context Window (tokens)");
		},
		kind: "number",
		source: "max_input_tokens",
		hint: "max_input_tokens",
		get tooltip() {
			return t("Leave empty to use the context window fetched from the upstream; a configured value always wins.");
		},
	},
	{
		key: "max_output_tokens",
		get placeholder() {
			return t("Auto from upstream");
		},
		get label() {
			return t("Max Output Tokens");
		},
		kind: "number",
		source: "max_output_tokens",
		hint: "max_output_tokens",
		get tooltip() {
			return t("Leave empty to use the output limit fetched from the upstream; requests above it are rejected.");
		},
	},
	{
		key: "api_base",
		get placeholder() {
			return t("Enter API base");
		},
		get label() {
			return t("API Base");
		},
		kind: "text",
		source: "api_base",
	},
	{
		key: "custom_llm_provider",
		get label() {
			return t("Custom LLM Provider");
		},
		kind: "provider",
		source: "custom_llm_provider",
	},
	{
		key: "organization",
		get placeholder() {
			return t("Enter organization");
		},
		get label() {
			return t("Organization");
		},
		kind: "text",
		source: "organization",
	},
	{
		key: "tpm",
		get placeholder() {
			return t("Enter TPM");
		},
		get label() {
			return t("TPM (Tokens per Minute)");
		},
		kind: "number",
		source: "tpm",
	},
	{
		key: "rpm",
		get placeholder() {
			return t("Enter RPM");
		},
		get label() {
			return t("RPM (Requests per Minute)");
		},
		kind: "number",
		source: "rpm",
	},
	{
		key: "max_parallel_requests",
		get placeholder() {
			return t("Unlimited");
		},
		get label() {
			return t("Max Concurrent Requests");
		},
		get tooltip() {
			return t("Leave empty for no limit. When the limit is reached, new requests wait and are served in arrival order.");
		},
		kind: "number",
		source: "max_parallel_requests",
		step: 1,
		min: 1,
		precision: 0,
	},
	{
		key: "max_retries",
		get placeholder() {
			return t("Enter max retries");
		},
		get label() {
			return t("Max Retries");
		},
		kind: "number",
		source: "max_retries",
	},
	{
		key: "timeout",
		get placeholder() {
			return t("Enter timeout");
		},
		get label() {
			return t("Timeout (seconds)");
		},
		kind: "number",
		source: "timeout",
	},
	{
		key: "stream_timeout",
		get placeholder() {
			return t("Enter stream timeout");
		},
		get label() {
			return t("Stream Timeout (seconds)");
		},
		kind: "number",
		source: "stream_timeout",
	},
];

export class MissingManualCredentialError extends Error {
	constructor() {
		super(t("Enter a new API key before switching to Manual credentials"));
	}
}
