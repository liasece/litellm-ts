import { t } from "@/features/platform/i18n/Locale";
import { reactive } from "vue";
import { virtualKeysApi, type VirtualKeysApi } from "../data/VirtualKeysData";
import { loadKeyDirectory } from "../data/KeyCatalogData";
import { emptyKeyCatalog, type KeyCatalog, type KeyFilters, type VirtualKey } from "../support/VirtualKeyModels";

export function emptyKeyFilters(): KeyFilters {
	return { team: "", organization: "", alias: "", user: "", hash: "" };
}
export function createVirtualKeysStore(api: VirtualKeysApi = virtualKeysApi) {
	const state = reactive({
		rows: [] as VirtualKey[],
		total: 0,
		page: 1,
		pageSize: 50,
		sortBy: "created_at",
		sortOrder: "desc" as "asc" | "desc",
		filters: emptyKeyFilters(),
		timeRange: null as import("../support/VirtualKeyModels").KeyTimeRange | null,
		catalog: emptyKeyCatalog(),
		catalogLoading: false,
		loading: true,
		refreshing: false,
		pendingToken: "",
		error: "",
		message: "",
	});
	let generation = 0;
	let controller: AbortController | null = null;
	let catalogRequest: AbortController | null = null;
	let disposed = false;
	async function refresh() {
		if (disposed) return;
		const current = ++generation;
		controller?.abort();
		controller = new AbortController();
		state.refreshing = true;
		state.error = "";
		try {
			const response = await api.listKeys(
				{
					page: state.page,
					size: state.pageSize,
					sortBy: state.sortBy,
					sortOrder: state.sortOrder,
					filters: { ...state.filters },
					timeRange: state.timeRange,
				},
				controller.signal,
			);
			if (current !== generation) return;
			state.rows = response.keys;
			state.total = response.total_count;
		} catch (error: unknown) {
			if (current === generation && !(error instanceof DOMException && error.name === "AbortError"))
				state.error = error instanceof Error ? error.message : t("Failed to load keys");
		} finally {
			if (current === generation) {
				state.loading = false;
				state.refreshing = false;
			}
		}
	}
	async function catalog(): Promise<KeyCatalog> {
		if (disposed) return emptyKeyCatalog();
		catalogRequest?.abort();
		const request = new AbortController();
		catalogRequest = request;
		state.catalogLoading = true;
		state.catalog = emptyKeyCatalog();
		try {
			const data = await loadKeyDirectory(request.signal);
			if (!request.signal.aborted) state.catalog = data;
			return state.catalog;
		} catch (error) {
			if (!request.signal.aborted) throw error;
			return emptyKeyCatalog();
		} finally {
			if (catalogRequest === request) {
				state.catalogLoading = false;
				catalogRequest = null;
			}
		}
	}
	function filter(filters: KeyFilters) {
		state.filters = { ...filters };
		state.page = 1;
		return refresh();
	}
	function resetFilters(team = "") {
		state.timeRange = null;
		return filter({ ...emptyKeyFilters(), team });
	}
	function setTimeRange(range: import("../support/VirtualKeyModels").KeyTimeRange | null) {
		state.timeRange = range;
		state.page = 1;
		return refresh();
	}
	function sort(key: string) {
		const order =
			state.sortBy === key ? (state.sortOrder === "asc" ? "desc" : "asc") : ["spend", "max_budget"].includes(key) ? "desc" : "asc";
		return setSort(key, order);
	}
	function setSort(key: string, order: "asc" | "desc") {
		state.sortBy = key;
		state.sortOrder = order;
		state.page = 1;
		return refresh();
	}
	function page(value: number) {
		state.page = Math.max(1, Math.min(value, Math.max(1, Math.ceil(state.total / state.pageSize))));
		return refresh();
	}
	async function toggleEnabled(key: VirtualKey, enabled: boolean) {
		if (disposed || state.pendingToken) return;
		state.pendingToken = key.token;
		try {
			await api.updateKey({ token: key.token, blocked: !enabled });
			await refresh();
		} catch (error: unknown) {
			if (!disposed) state.error = error instanceof Error ? error.message : t("Failed to update key");
		} finally {
			state.pendingToken = "";
		}
	}
	// 聊天历史和浏览器偏好也会触发 storage，只有旧版用户资料失效或清空存储才刷新密钥列表。
	function onStorage(event: StorageEvent) {
		if (event.key === null || event.key.startsWith("userData")) void refresh();
	}
	function dispose() {
		disposed = true;
		state.pendingToken = "";
		generation++;
		catalogRequest?.abort();
		catalogRequest = null;
		state.catalogLoading = false;
		state.loading = false;
		state.refreshing = false;
		state.rows = [];
		state.catalog = emptyKeyCatalog();
		controller?.abort();
	}
	return { state, refresh, onStorage, catalog, filter, resetFilters, setTimeRange, sort, setSort, page, toggleEnabled, dispose };
}
export type VirtualKeysStore = ReturnType<typeof createVirtualKeysStore>;
