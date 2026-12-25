import { requestJson } from "../../gateway/data/Requests";
import type { ModelListQuery } from "../support/ModelModels";

/** 模型选择器与部署管理读取同一页；各消费端按自己的字段契约解析。 */
export function queryModelPage(query: ModelListQuery, signal?: AbortSignal) {
	const params = new URLSearchParams({ include_team_models: "true", page: String(query.page), size: String(query.size) });
	for (const name of ["search", "modelId", "teamId", "sortBy", "sortOrder"] as const) {
		const value = query[name]?.trim();
		if (value) params.set(name, value);
	}
	return requestJson("/v2/model/info?" + params, { signal });
}

export function queryModelGroups(includeIdentity: boolean, signal?: AbortSignal) {
	return requestJson("/model_group/info" + (includeIdentity ? "?include_model_identity=true" : ""), { signal });
}

/** 密钥分配需要保留模型组和通配符。模型管理另有展开和仅列访问组两种范围。 */
export function queryAvailableModels(teamId: string | undefined, mode: "assignable" | "expanded" | "groups", signal?: AbortSignal) {
	const params = new URLSearchParams({ include_model_access_groups: "True" });
	if (mode === "groups") params.set("only_model_access_groups", "True");
	else {
		params.set("return_wildcard_routes", "True");
		if (mode === "expanded") params.set("scope", "expand");
	}
	if (teamId) params.set("team_id", teamId);
	return requestJson("/models?" + params, { signal });
}

export function queryRoutableModels(signal?: AbortSignal) {
	return requestJson("/config/routable_model/options", { signal });
}

const credentialsPath = "/credentials";
export function queryCredentials(signal?: AbortSignal) {
	return requestJson(credentialsPath, { signal });
}
export function createCredentialRecord(value: Record<string, unknown>) {
	return requestJson(credentialsPath, { method: "POST", body: JSON.stringify(value) });
}
