import { t } from "@/features/platform/i18n/Locale";
import { reactive, shallowRef } from "vue";
import { accessApi, type AccessApi } from "../api/AccessApi";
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
export function createUsersStore(organizationIds: string[], api: AccessApi = accessApi) {
	const rows = shallowRef<AccessUser[]>([]),
		state = reactive({
			filters: emptyUserFilters(),
			loading: true,
			pending: false,
			error: "",
			message: "",
			page: 1,
			pageSize: 25,
			total: 0,
			totalPages: 1,
			timeRange: null as { key: string; after: string; before: string } | null,
			detailId: "",
			editDetail: false,
			deleting: null as AccessUser | null,
		});
	let generation = 0,
		controller: AbortController | null = null;
	async function refresh() {
		const current = ++generation;
		controller?.abort();
		controller = new AbortController();
		state.loading = true;
		state.error = "";
		try {
			const filter = state.filters,
				response = await api.users(
					{
						page: state.page,
						page_size: 25,
						user_ids: filter.user_id,
						user_email: filter.email,
						role: filter.user_role,
						team: filter.team,
						sso_user_ids: filter.sso_user_id,
						sort_by: filter.sort_by,
						sort_order: filter.sort_order,
						organization_ids: organizationIds.join(","),
						created_after: state.timeRange?.key === "created_at" ? state.timeRange.after || undefined : undefined,
						created_before: state.timeRange?.key === "created_at" ? state.timeRange.before || undefined : undefined,
						updated_after: state.timeRange?.key === "updated_at" ? state.timeRange.after || undefined : undefined,
						updated_before: state.timeRange?.key === "updated_at" ? state.timeRange.before || undefined : undefined,
					},
					controller.signal,
				);
			if (current === generation) {
				rows.value = response.rows;
				state.total = response.total;
				state.totalPages = response.totalPages;
			}
		} catch (reason) {
			if (current === generation && !(reason instanceof DOMException && reason.name === "AbortError"))
				state.error = reason instanceof Error ? reason.message : t("Failed to load users");
		} finally {
			if (current === generation) state.loading = false;
		}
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
	async function remove() {
		const user = state.deleting;
		if (!user) return;
		state.pending = true;
		try {
			await api.deleteUsers([user.user_id]);
			rows.value = rows.value.filter((row) => row.user_id !== user.user_id);
			state.message = t("User deleted successfully");
		} catch (reason) {
			state.error = reason instanceof Error ? reason.message : t("Failed to delete user");
		} finally {
			state.deleting = null;
			state.pending = false;
		}
	}
	function dispose() {
		++generation;
		controller?.abort();
	}
	return { state, rows, refresh, filter, reset, setTimeRange, remove, dispose };
}
