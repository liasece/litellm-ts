import { ref, computed } from "vue";
import { teamSelectionData, type TeamScope } from "../data/AccessDirectories";
export function createTeamSelectionStore(identity: () => TeamScope) {
	const resource = teamSelectionData();
	const teams = computed(() => resource.data.value?.rows ?? []),
		page = computed(() => resource.data.value?.page ?? 0),
		totalPages = computed(() => resource.data.value?.totalPages ?? 0),
		loading = computed(() => resource.status.loading.value && !page.value),
		loadingNext = computed(() => resource.status.loading.value && page.value > 0),
		search = ref("");
	let timer: ReturnType<typeof setTimeout> | undefined;
	const options = computed(() =>
		teams.value.map((team) => ({ value: team.team_id, label: (team.team_alias ?? "") + " (" + team.team_id + ")" })),
	);
	function fetchPage(next: number) {
		return resource.load(identity(), search.value, next);
	}
	function refresh() {
		clearTimeout(timer);
		resource.clear();
		return fetchPage(1);
	}
	function queue(value: string) {
		search.value = value.trim();
		clearTimeout(timer);
		// 防抖窗口内也要隔离旧查询，避免滚动把旧页和新条件拼接。
		resource.clear();
		timer = setTimeout(() => void refresh(), 300);
	}
	function next() {
		if (!resource.status.loading.value && page.value < totalPages.value) void fetchPage(page.value + 1);
	}
	return {
		teams,
		options,
		loading,
		loadingNext,
		error: resource.status.error,
		page,
		totalPages,
		search,
		refresh,
		queue,
		next,
		dispose() {
			clearTimeout(timer);
			resource.dispose();
		},
	};
}
