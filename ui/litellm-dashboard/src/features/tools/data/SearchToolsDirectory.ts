import { t } from "@/features/platform/i18n/Locale";
import { reactive, shallowRef } from "vue";
import { searchToolsApi } from "./SearchToolsData";
import type { SearchTool, SearchProvider } from "../support/SearchToolModels";
export function createSearchToolsDirectory() {
	const rows = shallowRef<SearchTool[]>([]),
		providers = shallowRef<SearchProvider[]>([]);
	const state = reactive({ loading: true, pending: false, error: "", message: "" });
	const lifetime = new AbortController();
	let request: AbortController | undefined;
	async function refresh() {
		if (lifetime.signal.aborted) return;
		request?.abort();
		const current = (request = new AbortController());
		state.loading = true;
		state.error = "";
		try {
			const next = await searchToolsApi.list(current.signal);
			if (!current.signal.aborted) rows.value = next;
		} catch (error) {
			if (!current.signal.aborted) state.error = error instanceof Error ? error.message : t("Failed to load data");
		} finally {
			if (request === current) state.loading = false;
		}
	}
	async function initialize() {
		void refresh();
		try {
			const next = await searchToolsApi.providers(lifetime.signal);
			if (!lifetime.signal.aborted) providers.value = next;
		} catch (error) {
			if (!lifetime.signal.aborted) state.error = error instanceof Error ? error.message : t("Failed to fetch search providers");
		}
	}
	async function remove(id: string) {
		if (lifetime.signal.aborted || state.pending) return false;
		state.message = state.error = "";
		state.pending = true;
		try {
			await searchToolsApi.delete(id);
			if (lifetime.signal.aborted) return false;
			state.message = t("Deleted search tool successfully");
			await refresh();
			return !lifetime.signal.aborted;
		} catch (error) {
			if (!lifetime.signal.aborted) state.error = error instanceof Error ? error.message : t("Request failed");
			return false;
		} finally {
			state.pending = false;
		}
	}
	function dispose() {
		lifetime.abort();
		request?.abort();
		state.pending = state.loading = false;
		rows.value = [];
		providers.value = [];
	}
	return { state, rows, providers, refresh, remove, initialize, dispose };
}
