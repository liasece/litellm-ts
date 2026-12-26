import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import { createAccessResource } from "./AccessResource";
import { teamModels } from "../../virtual-keys/data/KeyCatalogData";
import { accessData, queryAvailableRoles } from "./AccessData";
import { emptyAccessCatalog, type AccessCatalog } from "../support/AccessModels";
type AccessPage = "users" | "teams" | "organizations";

// 团队页使用分页团队和完整组织目录。用户、组织页只需团队名称，避免重复拉取另一份全量目录。
async function loadAccessCatalog(page: AccessPage, signal: AbortSignal): Promise<AccessCatalog> {
	const [teams, organizations, models, roles] = await Promise.all([
		page === "teams" ? [] : accessData.allTeams(signal).catch(() => []),
		page === "teams" ? accessData.organizations({}, signal).catch(() => []) : [],
		teamModels(undefined, signal).catch(() => []),
		page === "users" ? queryAvailableRoles(signal).catch(() => ({})) : {},
	]);
	const result = emptyAccessCatalog();
	result.teams = teams;
	result.organizations = organizations;
	result.models = models.map((value) => ({ value, label: value }));
	for (const [key, value] of Object.entries(roles))
		if (value && typeof value === "object" && "ui_label" in value && typeof value.ui_label === "string")
			result.roles[key] = { ui_label: value.ui_label, description: "description" in value ? String(value.description) : undefined };
	return result;
}

export function accessCatalogData(page: AccessPage) {
	const resource = createAccessResource<AccessCatalog>();
	const catalog = computed(() => resource.data.value ?? emptyAccessCatalog());
	function load() {
		return resource.read(
			(signal) => loadAccessCatalog(page, signal),
			() => t("Failed to load data"),
		);
	}
	return { catalog, load, error: resource.view.status.error, dispose: resource.view.dispose };
}
