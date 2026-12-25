import { computed, reactive } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import { organizationsData } from "../data/AccessDirectories";
import { buildOrganizationPayload } from "../logic/ResourceDraftLogic";
import type { AccessOrganization, AccessRecord } from "../support/AccessModels";

export function createOrganizationsStore(filters: () => { id: string; alias: string }, onChanged: () => Promise<void>) {
	const resource = organizationsData();
	const state = reactive(resource.status);
	const rows = computed(() => resource.data.value ?? []);
	function refresh() {
		return resource.load(filters());
	}
	async function create(draft: AccessRecord) {
		try {
			const payload = buildOrganizationPayload(draft);
			if (!(await resource.create(payload))) return false;
			await Promise.all([refresh(), onChanged()]);
			return true;
		} catch (reason) {
			state.error = reason instanceof Error ? reason.message : t("Failed to create organization");
			return false;
		}
	}
	async function remove(org: AccessOrganization) {
		if (!(await resource.remove(org.organization_id))) return false;
		await Promise.all([refresh(), onChanged()]);
		return true;
	}
	return { rows, state, refresh, create, remove, dispose: resource.dispose };
}
