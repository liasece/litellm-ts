import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import { createAccessResource } from "./AccessResource";
import { loadKeyCatalog } from "../../virtual-keys/data/KeyCatalogData";
import { parseOrganizations, parseTeams } from "../api/AccessApiSchemas";
import { emptyAccessCatalog, type AccessCatalog } from "../support/AccessModels";
async function loadAccessCatalog(signal: AbortSignal): Promise<AccessCatalog> {
	const source = await loadKeyCatalog(undefined, signal),
		result = emptyAccessCatalog();
	result.teams = parseTeams(source.teams);
	result.organizations = parseOrganizations(source.organizations);
	result.models = source.models.map((value) => ({ value, label: value }));
	for (const [key, value] of Object.entries(source.userRoles))
		if (value && typeof value === "object" && "ui_label" in value && typeof value.ui_label === "string")
			result.roles[key] = { ui_label: value.ui_label, description: "description" in value ? String(value.description) : undefined };
	return result;
}

export function accessCatalogData() {
	const resource = createAccessResource<AccessCatalog>();
	const catalog = computed(() => resource.data.value ?? emptyAccessCatalog());
	function load() {
		return resource.read(loadAccessCatalog, () => t("Failed to load data"));
	}
	return { catalog, load, error: resource.view.status.error, dispose: resource.view.dispose };
}
