import { reactive } from "vue";
import { sessionSignal } from "../../gateway/data/SessionScope";
import { t } from "@/features/platform/i18n/Locale";
import { queryTeams } from "../../access-control/data/AccessData";
import { queryUiSettings } from "../../application/data/ApplicationData";
import { modelsApi } from "./ModelsData";
import { emptyModelCatalog, modelRecord, type ModelCatalog } from "../support/ModelModels";
import type { KeyTeam } from "../../virtual-keys/support/VirtualKeyModels";
import type { ModelManagementSection } from "../logic/ModelManagementSections";

function records(value: unknown, key: string): Record<string, unknown>[] {
	const values = Array.isArray(value) ? value : modelRecord(value)[key];
	return Array.isArray(values) ? values.map(modelRecord) : [];
}

const fields = {
	models: ["uiSettings", "teams"],
	credentials: ["credentials", "providerFields"],
	aliases: ["router"],
	retries: ["router"],
	"codex-api": ["models"],
	prices: [],
	details: ["credentials"],
	editor: ["providersByModel", "credentials", "providerFields", "accessGroups", "hub", "models"],
} as const satisfies Record<ModelManagementSection | "editor" | "details", readonly (keyof ModelCatalog)[]>;

type Field = (typeof fields)[keyof typeof fields][number];

/** 同一组分区共享已读目录。表单用到的候选在打开时再查，路由配置在每次进入编辑页时重新读取。 */
export function createModelCatalogData() {
	const owner = sessionSignal();
	const lifetime = new AbortController();
	const catalog = reactive(emptyModelCatalog());
	const loaded = new Set<Field>();
	async function load(section: keyof typeof fields, consumer?: AbortSignal) {
		const signal = consumer ? AbortSignal.any([lifetime.signal, consumer]) : lifetime.signal;
		if (owner.aborted || signal.aborted) return;
		const reads: { [K in Field]: () => Promise<ModelCatalog[K]> } = {
			providersByModel: () => modelsApi.fetchModelProviders(signal),
			credentials: () => modelsApi.fetchCredentials(signal),
			models: () => modelsApi.fetchAvailableModels(undefined, false, signal),
			accessGroups: () => modelsApi.fetchAvailableModels(undefined, true, signal),
			hub: async () => records(await modelsApi.fetchModelHub(signal), "data"),
			router: async () => modelRecord((await modelsApi.fetchCallbacks(signal)).router_settings),
			providerFields: () => modelsApi.fetchProviderFields(signal),
			uiSettings: async () => modelRecord(modelRecord(await queryUiSettings(signal)).values),
			teams: async () => records(await queryTeams(signal), "teams").filter((team) => typeof team.team_id === "string") as KeyTeam[],
		};

		const keys = fields[section].filter((key) => key === "router" || !loaded.has(key));
		const results = await Promise.allSettled(keys.map((key) => reads[key]()));
		if (owner.aborted || signal.aborted) return;
		for (const [index, outcome] of results.entries()) {
			const key = keys[index];
			if (key !== "router" && loaded.has(key)) continue;
			if (outcome.status === "fulfilled") {
				Object.assign(catalog, { [key]: outcome.value });
				if (key === "providerFields") delete catalog.providerError;
				loaded.add(key);
			} else if (key === "router") {
				// 无法读取整表时禁止用空对象或旧快照编辑。
				throw outcome.reason;
			} else if (key === "providerFields") {
				catalog.providerError =
					outcome.reason instanceof Error ? outcome.reason.message : t("Failed to load provider credential fields");
			}
		}
	}
	return { catalog, load, dispose: () => lifetime.abort() };
}
