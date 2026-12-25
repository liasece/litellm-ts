import { reactive, computed } from "vue";
import { usersData } from "../data/AccessDirectories";
import type { AccessUser } from "../support/AccessModels";
export function emptyUserFilters() {
	return {
		email: "",
		user_id: "",
		user_role: "",
		sso_user_id: "",
		team: "",
		sort_by: "created_at",
		sort_order: "desc" as "asc" | "desc",
	};
}
export function createUsersStore(organizationIds: string[] | null) {
	const resource = usersData(),
		rows = computed(() => resource.data.value?.rows ?? []),
		state = reactive({
			filters: emptyUserFilters(),
			...resource.status,
			page: 1,
			pageSize: 25,
			total: computed(() => resource.data.value?.total ?? 0),
			totalPages: computed(() => resource.data.value?.totalPages ?? 1),
			timeRange: null as { key: string; after: string; before: string } | null,
			detailId: "",
			editDetail: false,
			deleting: null as AccessUser | null,
		});
	let scope: string[] | null = organizationIds;
	function refresh() {
		return resource.load(state, scope);
	}
	// 服务端把空组织列表解释为不限范围。受限账号在组织目录尚未确认时不能发起全局查询。
	function setScope(next: string[] | null) {
		resource.clear();
		scope = next;
		state.page = 1;
		state.detailId = "";
		state.deleting = null;
		return refresh();
	}
	/** 时间范围来自表头面板；换页/换筛选时保留，重置时与其他条件一起清除，避免先发出部分重置的请求。 */
	function setTimeRange(range: { key: string; after: string; before: string } | null) {
		state.timeRange = range;
		state.page = 1;
		return refresh();
	}
	function filter(update: Partial<ReturnType<typeof emptyUserFilters>>) {
		Object.assign(state.filters, update);
		state.page = 1;
		return refresh();
	}
	function reset() {
		state.timeRange = null;
		return filter(emptyUserFilters());
	}
	async function removed() {
		if (state.page > 1 && rows.value.length === 1) state.page--;
		await refresh();
	}
	async function remove() {
		const user = state.deleting;
		if (!user || scope === null) return;
		if (await resource.remove(user.user_id)) {
			if (state.deleting === user) state.deleting = null;
			await removed();
		}
	}
	return { state, rows, refresh, setScope, filter, reset, setTimeRange, remove, removed, dispose: resource.dispose };
}
