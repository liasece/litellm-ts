import { sessionSignal } from "../../gateway/data/SessionScope";
import { t } from "@/features/platform/i18n/Locale";
import { queryTeams } from "../../access-control/data/AccessData";
import { queryUiSettings } from "../../application/data/ApplicationData";
import { modelsApi } from "./ModelsData";
import { emptyModelCatalog, modelRecord, type ModelCatalog, type ProviderMetadata } from "../support/ModelModels";
import type { KeyTeam } from "../../virtual-keys/support/VirtualKeyModels";
export const loadProviderFields = modelsApi.fetchProviderFields;
function records(value: unknown, key: string): Record<string, unknown>[] {
	const values = Array.isArray(value) ? value : modelRecord(value)[key];
	return Array.isArray(values) ? values.map(modelRecord) : [];
}
export async function loadModelCatalog(): Promise<ModelCatalog> {
	const owner = sessionSignal();
	const result = emptyModelCatalog();
	const keys = ["costs", "credentials", "models", "accessGroups", "hub", "router", "providerFields", "uiSettings", "teams"] as const;
	const loaded = await Promise.allSettled([
		modelsApi.fetchModelCosts(),
		modelsApi.fetchCredentials(),
		modelsApi.fetchAvailableModels(),
		modelsApi.fetchAvailableModels(undefined, true),
		modelsApi.fetchModelHub(),
		modelsApi.fetchCallbacks(),
		loadProviderFields(),
		queryUiSettings(),
		queryTeams(),
	]);
	// 单项请求先后完成，退出时已完成的旧会话字段也不能拼入新目录。
	if (owner.aborted) return result;
	for (let index = 0; index < loaded.length; index++) {
		const outcome = loaded[index],
			key = keys[index];
		if (outcome.status === "rejected") {
			if (key === "providerFields")
				result.providerError =
					outcome.reason instanceof Error ? outcome.reason.message : t("Failed to load provider credential fields");
			continue;
		}
		const value = outcome.value;
		if (key === "costs") result.costs = value as ModelCatalog["costs"];
		else if (key === "credentials") result.credentials = value as ModelCatalog["credentials"];
		else if (key === "models" || key === "accessGroups") result[key] = value as string[];
		else if (key === "providerFields") result.providerFields = value as ProviderMetadata[];
		else if (key === "uiSettings") result.uiSettings = modelRecord(modelRecord(value).values);
		else if (key === "teams") result.teams = records(value, "teams").filter((team) => typeof team.team_id === "string") as KeyTeam[];
		else if (key === "hub") result.hub = records(value, "data");
		else if (key === "router") result.router = modelRecord(modelRecord(value).router_settings);
	}
	return result;
}
