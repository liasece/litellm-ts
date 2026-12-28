import {
	createCredentialRecord,
	queryAvailableModels,
	queryModelGroups,
	queryModelPage,
	queryCredentials,
	queryRoutableModels,
} from "./ModelQueries";
import { queryConfig, proxyConfigApi } from "../../proxy-config/data/ProxyConfigData";
import { queryCapabilities } from "../../builtin-capabilities/data/BuiltinCapabilitiesData";
import { z } from "zod";
import { requestJson } from "../../gateway/data/Requests";
import type {
	ModelCredential,
	ModelDeploymentRequest,
	ModelHealthResponse,
	ModelListQuery,
	ModelPage,
	ProxyModel,
	ProviderMetadata,
} from "../support/ModelModels";
const recordSchema = z.record(z.string(), z.unknown());
export const modelCooldownSchema = z
	.object({
		deployment_id: z.string(),
		duration_ms: z.number().nonnegative(),
		remaining_ms: z.number().nonnegative(),
		expires_at: z.string(),
	})
	.passthrough();
export const proxyModelSchema = z
	.object({
		model_name: z.string(),
		litellm_params: recordSchema.nullish().transform((value) => value ?? {}),
		model_info: recordSchema.nullish().transform((value) => value ?? {}),
		cooldown: modelCooldownSchema.nullish().transform((value) => value ?? undefined),
	})
	.passthrough();
const pageSchema = z
	.object({
		data: z.array(proxyModelSchema),
		total_count: z.number().default(0),
		current_page: z.number().default(1),
		total_pages: z.number().default(1),
		size: z.number().default(50),
	})
	.passthrough();
const credentialSchema = z
	.object({ credential_name: z.string(), credential_values: recordSchema.default({}), credential_info: recordSchema.default({}) })
	.passthrough();
const healthSchema = z
	.object({
		healthy_count: z.number(),
		unhealthy_count: z.number(),
		healthy_endpoints: z.array(recordSchema).optional(),
		unhealthy_endpoints: z.array(recordSchema).optional(),
	})
	.passthrough();
function write(path: string, value: Record<string, unknown>, method = "POST"): Promise<Record<string, unknown>> {
	return requestJson(path, { method, body: JSON.stringify(value) }, (payload) => recordSchema.parse(payload));
}
export async function listModels(query: ModelListQuery, signal?: AbortSignal): Promise<ModelPage> {
	return queryModelPage(query, signal).then((payload) => pageSchema.parse(payload) as ModelPage);
}
export function fetchModelInfo(id: string): Promise<ProxyModel | undefined> {
	return requestJson(
		"/v1/model/info?model_id=" + encodeURIComponent(id),
		{},
		(payload) => z.object({ data: z.array(proxyModelSchema) }).parse(payload).data[0] as ProxyModel | undefined,
	);
}
export function fetchRawModel(id: string, signal?: AbortSignal): Promise<unknown> {
	return requestJson("/model/" + encodeURIComponent(id) + "/raw", { signal });
}
export async function createModel(value: ModelDeploymentRequest): Promise<Record<string, unknown>> {
	const result = await write("/model/new", { ...value });
	return result;
}
export function patchModel(id: string, value: Record<string, unknown>): Promise<Record<string, unknown>> {
	return write("/model/" + encodeURIComponent(id) + "/update", value, "PATCH");
}
export function deleteModel(id: string): Promise<Record<string, unknown>> {
	return write("/model/delete", { id });
}
export function fetchModelProviders(signal?: AbortSignal): Promise<Record<string, string>> {
	return requestJson("/public/litellm_model_cost_map?view=providers", { signal }, (payload) =>
		z.record(z.string(), z.string()).parse(payload),
	);
}
export function fetchModelHub(signal?: AbortSignal): Promise<unknown> {
	return queryModelGroups(false, signal);
}
export function fetchAvailableModels(teamId?: string, onlyGroups = false, signal?: AbortSignal): Promise<string[]> {
	return queryAvailableModels(teamId, onlyGroups ? "groups" : "expanded", signal).then((payload) =>
		z
			.object({ data: z.array(z.object({ id: z.string() }).passthrough()) })
			.parse(payload)
			.data.map((model) => model.id),
	);
}
export function fetchCredentials(signal?: AbortSignal): Promise<ModelCredential[]> {
	return queryCredentials(signal).then(
		(payload) =>
			z
				.object({ credentials: z.array(credentialSchema).default([]) })
				.passthrough()
				.parse(payload).credentials,
	);
}
export function fetchCredential(name: string | null, modelId?: string, signal?: AbortSignal): Promise<ModelCredential> {
	const path = name ? "/credentials/by_name/" + encodeURIComponent(name) : "/credentials/by_model/" + encodeURIComponent(modelId || "");
	return requestJson(path, { signal }, (payload) => credentialSchema.parse(payload));
}
export function saveCredential(value: Record<string, unknown>): Promise<Record<string, unknown>> {
	return createCredentialRecord(value).then((payload) => recordSchema.parse(payload));
}
export function removeCredential(name: string): Promise<unknown> {
	return requestJson("/credentials/" + encodeURIComponent(name), { method: "DELETE" });
}
export function fetchCallbacks(signal?: AbortSignal): Promise<Record<string, unknown>> {
	return proxyConfigApi.callbacks(signal);
}
export function saveModelConfiguration(value: Record<string, unknown>): Promise<Record<string, unknown>> {
	return proxyConfigApi.update(value).then((payload) => recordSchema.parse(payload));
}
export function fetchLatestHealth(signal?: AbortSignal): Promise<Record<string, unknown>> {
	return requestJson("/health/latest", { signal }, (payload) => recordSchema.parse(payload));
}
function queryHealth(filter?: { model: string } | { model_id: string }) {
	return requestJson("/health" + (filter ? "?" + new URLSearchParams(filter) : ""));
}
export function checkModelHealth(id?: string): Promise<ModelHealthResponse> {
	return queryHealth(id ? { model_id: id } : undefined).then((payload) => healthSchema.parse(payload));
}
export function fetchGeneralSettings(): Promise<Record<string, unknown>[]> {
	return queryConfig("general_settings").then((payload) => z.array(recordSchema).parse(payload));
}
export function saveModelStorage(enabled: boolean): Promise<Record<string, unknown>> {
	return proxyConfigApi.updateField("general_settings", "store_model_in_db", enabled).then((payload) => recordSchema.parse(payload));
}

export function updateCredential(name: string, value: Record<string, unknown>): Promise<Record<string, unknown>> {
	return write("/credentials/" + encodeURIComponent(name), value, "PATCH");
}
export function fetchProviderFields(signal?: AbortSignal): Promise<ProviderMetadata[]> {
	return requestJson("/public/providers/fields", { signal }, (payload) =>
		z
			.array(
				z
					.object({
						provider: z.string(),
						provider_display_name: z.string(),
						litellm_provider: z.string().optional(),
						credential_fields: z.array(
							z
								.object({
									key: z.string(),
									label: z.string(),
									placeholder: z.string().nullish(),
									tooltip: z.string().nullish(),
									required: z.boolean().optional(),
									field_type: z.string().optional(),
									options: z.array(z.string()).nullish(),
									default_value: z.string().nullish(),
								})
								.passthrough(),
						),
					})
					.passthrough(),
			)
			.parse(payload),
	);
}
export function fetchRoutableModels(signal?: AbortSignal): Promise<{ model_name: string; type: string }[]> {
	return queryRoutableModels(signal).then(
		(payload) => z.object({ data: z.array(z.object({ model_name: z.string(), type: z.string() }).passthrough()) }).parse(payload).data,
	);
}
export function checkModelGroupHealth(name: string): Promise<Record<string, unknown>> {
	return queryHealth({ model: name }).then((payload) => recordSchema.parse(payload));
}
export function fetchPriceReloadStatus(): Promise<Record<string, unknown>> {
	return requestJson("/schedule/model_cost_map_reload/status", {}, (payload) => recordSchema.parse(payload));
}
export function fetchPriceSource(): Promise<Record<string, unknown>> {
	return requestJson("/model/cost_map/source", {}, (payload) => recordSchema.parse(payload));
}
export function reloadPrices(): Promise<Record<string, unknown>> {
	return write("/reload/model_cost_map", {});
}
export function schedulePriceReload(hours: number): Promise<Record<string, unknown>> {
	return write("/schedule/model_cost_map_reload?hours=" + hours, {});
}
export function cancelPriceReload(): Promise<Record<string, unknown>> {
	return requestJson("/schedule/model_cost_map_reload", { method: "DELETE" }, (payload) => recordSchema.parse(payload));
}

/**
 * List upstream model ids for one first-party subscription provider.
 * The backend strips the provider prefix, so ids are passed back as-is and the
 * UI adds the canonical `<slug>/<id>` prefix only when building a deployment.
 */
export function fetchSubscriptionModels(provider: string): Promise<string[]> {
	return requestJson("/subscriptions/" + encodeURIComponent(provider) + "/models", {}, (payload) =>
		z
			.object({ data: z.array(z.object({ id: z.string() }).passthrough()).default([]) })
			.parse(payload)
			.data.map((model) => model.id),
	);
}

export function fetchModelCapabilities(): Promise<Record<string, unknown>> {
	return queryCapabilities().then((payload) => recordSchema.parse(payload));
}
export const modelsApi = {
	fetchModelCapabilities,
	fetchSubscriptionModels,
	updateCredential,
	fetchProviderFields,
	fetchRoutableModels,
	checkModelGroupHealth,
	fetchPriceReloadStatus,
	fetchPriceSource,
	reloadPrices,
	schedulePriceReload,
	cancelPriceReload,
	listModels,
	fetchModelInfo,
	fetchRawModel,
	createModel,
	patchModel,
	deleteModel,
	fetchModelProviders,
	fetchModelHub,
	fetchAvailableModels,
	fetchCredentials,
	fetchCredential,
	saveCredential,
	removeCredential,
	fetchCallbacks,
	saveModelConfiguration,
	fetchLatestHealth,
	checkModelHealth,
	fetchGeneralSettings,
	saveModelStorage,
};
export type ModelsApi = typeof modelsApi;
