import { t } from "@/features/platform/i18n/Locale";
import { reactive, computed } from "vue";
import { teamsData } from "../data/AccessDirectories";
import type { AccessRecord, AccessTeam } from "../support/AccessModels";
import { buildTeamCreatePayload } from "../logic/ResourceDraftLogic";
export function createTeamsStore(role: string, userId: string, onChanged: () => void | Promise<void>) {
	const resource = teamsData(role, userId),
		rows = computed(() => resource.data.value?.rows ?? []),
		state = reactive({
			...resource.status,
			page: 1,
			pageSize: 10,
			total: computed(() => resource.data.value?.total ?? 0),
			query: "",
			organizationId: "",
			timeRange: null as { key: string; after: string; before: string } | null,
			sortBy: "created_at",
			sortOrder: "desc" as "asc" | "desc",
			tab: "your-teams",
			createOpen: false,
			deleting: null as AccessTeam | null,
			detailId: "",
			editDetail: false,
		});
	function refresh() {
		return resource.load(state);
	}
	function applyFilters(update: { team_alias?: string; organization_id?: string }) {
		if (update.team_alias !== undefined) state.query = update.team_alias;
		if (update.organization_id !== undefined) state.organizationId = update.organization_id;
		state.page = 1;
		return refresh();
	}
	function setTimeRange(range: { key: string; after: string; before: string } | null) {
		state.timeRange = range;
		state.page = 1;
		return refresh();
	}
	function clearFilters() {
		state.query = "";
		state.organizationId = "";
		state.timeRange = null;
		state.page = 1;
		return refresh();
	}
	function sort(key: string, order: "asc" | "desc" | null) {
		state.page = 1;
		state.sortBy = order ? key : "created_at";
		state.sortOrder = order ?? "desc";
		return refresh();
	}
	async function create(value: AccessRecord) {
		if (rows.value.some((team) => team.team_alias === value.team_alias)) {
			state.error = "Team alias " + value.team_alias + " already exists, please pick another alias";
			return;
		}
		try {
			const payload = buildTeamCreatePayload(value);
			if (await resource.create(payload)) {
				state.createOpen = false;
				await Promise.all([refresh(), onChanged()]);
			}
		} catch (reason) {
			state.error = reason instanceof Error ? reason.message : t("Error creating the team");
		}
	}
	async function remove() {
		const team = state.deleting;
		if (!team) return;
		if (await resource.remove(team.team_id)) {
			if (state.deleting === team) state.deleting = null;
			if (state.page > 1 && rows.value.length === 1 && rows.value[0]?.team_id === team.team_id) state.page--;
			await Promise.all([refresh(), onChanged()]);
		}
	}
	return { state, rows, refresh, applyFilters, setTimeRange, clearFilters, sort, create, remove, dispose: resource.dispose };
}
