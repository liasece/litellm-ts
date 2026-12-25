import { t } from "@/features/platform/i18n/Locale";
import { computed, reactive } from "vue";
import { fetchChoicePage, type ChoiceKind, type PaginatedChoice } from "../data/PaginatedChoiceData";
export function createPaginatedChoiceStore(kind: ChoiceKind, pageSize = 50, fetchPage = fetchChoicePage) {
	const state = reactive({
		options: [] as PaginatedChoice[],
		page: 0,
		pages: 1,
		loading: false,
		loadingMore: false,
		search: "",
		error: null as string | null,
	});
	let generation = 0,
		disposed = false,
		request: AbortController | null = null,
		timer: ReturnType<typeof setTimeout> | null = null;
	async function load(append = false) {
		if (disposed || (append && (timer !== null || state.loading || state.loadingMore || state.page >= state.pages))) return;
		const current = ++generation;
		request?.abort();
		request = new AbortController();
		if (append) state.loadingMore = true;
		else state.loading = true;
		state.error = null;
		try {
			const page = append ? state.page + 1 : 1;
			const result = await fetchPage(kind, page, pageSize, state.search, request.signal);
			if (disposed || current !== generation) return;
			const seen = new Set<string>(),
				options = append ? [...state.options, ...result.options] : result.options;
			state.options = options.filter((option) => {
				if (seen.has(option.value)) return false;
				seen.add(option.value);
				return true;
			});
			state.page = page;
			state.pages = result.pages;
		} catch (error: unknown) {
			if (!disposed && current === generation && !(error instanceof DOMException && error.name === "AbortError"))
				state.error = error instanceof Error ? error.message : t("Failed to load options");
		} finally {
			if (!disposed && current === generation) {
				state.loading = false;
				state.loadingMore = false;
			}
		}
	}
	function search(value: string) {
		if (disposed) return;
		state.search = value;
		state.options = [];
		state.page = 0;
		state.pages = 1;
		state.loading = true;
		state.error = null;
		generation++;
		request?.abort();
		state.loadingMore = false;
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = null;
			void load();
		}, 300);
	}
	function scroll(event: Event) {
		const target = event.target as HTMLElement;
		if ((target.scrollTop + target.clientHeight) / target.scrollHeight >= 0.8) void load(true);
	}
	function dispose() {
		disposed = true;
		state.loading = false;
		state.loadingMore = false;
		state.options = [];
		generation++;
		request?.abort();
		if (timer !== null) clearTimeout(timer);
	}
	return { state, hasNext: computed(() => state.page < state.pages), load, search, scroll, dispose };
}
