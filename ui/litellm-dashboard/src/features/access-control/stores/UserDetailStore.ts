import { computed, reactive } from "vue";
import { userDetailData } from "../data/AccessDetails";
import type { AccessRecord, AccessTeam } from "../support/AccessModels";

export function createUserDetailStore(id: string, onDeleted: () => void, onChanged: () => void | Promise<void>) {
	const profile = userDetailData(id),
		choices = profile.choices,
		data = computed(() => profile.data.value?.user ?? null),
		teams = computed(() => profile.data.value?.teams ?? []),
		state = reactive({
			...profile.status,
			editing: false,
			tab: "overview",
			teamsExpanded: false,
			deleteOpen: false,
			teamOpen: false,
			selectedTeamId: "",
			selectedRole: "user",
			allTeams: computed(() => choices.data.value ?? []),
			loadingTeams: choices.status.loading,
			teamError: choices.status.error,
			removingTeam: null as AccessTeam | null,
		});
	async function save(value: AccessRecord) {
		// 角色与团队由服务端确认；编辑草稿不能作为新的详情快照。
		if (await profile.save(value)) {
			state.editing = false;
			await onChanged();
		}
	}
	async function remove() {
		if (await profile.remove()) onDeleted();
	}
	function closeTeam() {
		state.teamOpen = false;
		choices.clear();
	}
	function openTeam() {
		state.teamOpen = true;
		state.selectedTeamId = "";
		state.selectedRole = "user";
		return profile.loadTeams();
	}
	async function addTeam() {
		const teamId = state.selectedTeamId,
			role = state.selectedRole;
		if (!teamId || !state.teamOpen || state.loadingTeams) return;
		const saved = await profile.addTeam(teamId, role);
		if (saved) await onChanged();
		if (saved && state.selectedTeamId === teamId && state.selectedRole === role) closeTeam();
	}
	async function removeTeam() {
		const team = state.removingTeam;
		if (!team) return;
		const saved = await profile.removeTeam(team.team_id);
		if (saved) await onChanged();
		if (saved && state.removingTeam === team) state.removingTeam = null;
	}
	return {
		state,
		data,
		teams,
		refresh: profile.refresh,
		save,
		remove,
		openTeam,
		closeTeam,
		addTeam,
		removeTeam,
		dispose: profile.dispose,
	};
}
