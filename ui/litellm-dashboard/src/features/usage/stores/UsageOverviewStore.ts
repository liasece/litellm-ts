import { t } from "@/features/platform/i18n/Locale";
import { shallowReactive } from "vue";
import { dailyActivityApi } from "../data/DailyActivityData";
import type {
	DailyActivityResponse,
	UsageDetailResponse,
	UsageDetailView,
	UsageInsightsApi,
	UsageQuery,
	UsageSummaryResponse,
} from "../support/UsageModels";

interface UsageOverviewState {
	summary: UsageSummaryResponse | null;
	details: Partial<Record<UsageDetailView, UsageDetailResponse>>;
	loading: boolean;
	detailLoading: Partial<Record<UsageDetailView, boolean>>;
	summaryError: string | null;
	detailErrors: Partial<Record<UsageDetailView, string | null>>;
	fullLoading: boolean;
	fullError: string | null;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : t("Failed to load usage data");
}

/** 补齐分页时的请求上限；只防御 has_more 异常，正常维度的实体远少于此。 */
const MAX_DETAIL_PAGES = 10;

/**
 * Global Usage 页的按需加载状态。
 *
 * summary 与 detail 分开持有，避免日期/维度切换时把整份 breakdown 重新放进 Vue 深层响应式；
 * 旧实体页仍使用 DailyActivityStore 的分页/full 路径。
 */
export function createUsageOverviewStore(api: UsageInsightsApi = dailyActivityApi) {
	const state = shallowReactive<UsageOverviewState>({
		summary: null,
		details: {},
		loading: false,
		detailLoading: {},
		summaryError: null,
		detailErrors: {},
		fullLoading: false,
		fullError: null,
	});
	let activeQuery: UsageQuery | null = null;
	let generation = 0;
	let summaryController: AbortController | null = null;
	const detailControllers = new Map<UsageDetailView, AbortController>();
	let fullController: AbortController | null = null;

	function abortDetails() {
		for (const controller of detailControllers.values()) controller.abort();
		detailControllers.clear();
	}

	async function loadSummary(query: UsageQuery) {
		const current = generation;
		summaryController = new AbortController();
		state.loading = true;
		state.summaryError = null;
		try {
			const summary = await api.summary(query, summaryController.signal);
			if (current === generation) state.summary = summary;
		} catch (error: unknown) {
			if (current === generation) state.summaryError = messageOf(error);
		} finally {
			if (current === generation) state.loading = false;
		}
	}

	async function loadDetail(query: UsageQuery, view: UsageDetailView, page = 1, append = false): Promise<UsageDetailResponse | null> {
		const current = generation;
		detailControllers.get(view)?.abort();
		const controller = new AbortController();
		detailControllers.set(view, controller);
		state.detailLoading = { ...state.detailLoading, [view]: true };
		state.detailErrors = { ...state.detailErrors, [view]: null };
		try {
			const detail = await api.detail(query, view, page, controller.signal);
			if (current !== generation || controller.signal.aborted) return null;
			const previous = append ? state.details[view] : null;
			const merged = previous
				? {
						...detail,
						items: [...previous.items, ...detail.items],
						metadata: detail.metadata,
					}
				: detail;
			state.details = { ...state.details, [view]: merged };
			return merged;
		} catch (error: unknown) {
			if (current === generation && !controller.signal.aborted)
				state.detailErrors = { ...state.detailErrors, [view]: messageOf(error) };
			return null;
		} finally {
			if (current === generation && detailControllers.get(view) === controller) {
				state.detailLoading = { ...state.detailLoading, [view]: false };
			}
		}
	}

	/**
	 * 一次取齐某维度的全部分页。
	 *
	 * detail 按花费排序，免费却用量很大的实体（例如 `hy4-flash-free`）落在后面的分页里；
	 * 图与折叠列表共用这份明细，只取第一页会漏算这些实体，所以这里把剩余分页也补上。
	 * `MAX_DETAIL_PAGES` 只防御后端 has_more 异常，正常维度远小于这个页数。
	 */
	async function loadCompleteDetail(query: UsageQuery, view: UsageDetailView): Promise<UsageDetailResponse | null> {
		const current = generation;
		let detail = await loadDetail(query, view);
		for (let page = 2; current === generation && detail?.metadata.has_more && page <= MAX_DETAIL_PAGES; page += 1) {
			detail = await loadDetail(query, view, page, true);
		}
		return detail;
	}

	async function loadFull(query: UsageQuery): Promise<DailyActivityResponse | null> {
		fullController?.abort();
		const controller = new AbortController();
		fullController = controller;
		state.fullLoading = true;
		state.fullError = null;
		try {
			const result = await api.full(query, controller.signal);
			return controller.signal.aborted ? null : result;
		} catch (error: unknown) {
			if (!controller.signal.aborted) state.fullError = messageOf(error);
			return null;
		} finally {
			if (!controller.signal.aborted) state.fullLoading = false;
		}
	}

	function reset() {
		activeQuery = null;
		generation += 1;
		summaryController?.abort();
		summaryController = null;
		abortDetails();
		fullController?.abort();
		fullController = null;
		state.summary = null;
		state.details = {};
		state.loading = false;
		state.detailLoading = {};
		state.summaryError = null;
		state.detailErrors = {};
		state.fullLoading = false;
		state.fullError = null;
	}

	// 日期和用户由同一个 computed 生成，切换分区时沿用该查询及已取得的模型明细。
	async function loadSection(query: UsageQuery, view: UsageDetailView, includeSummary: boolean) {
		if (query !== activeQuery) {
			reset();
			activeQuery = query;
		}
		// 明细的 metadata 已含整段用量。只有费用页的排行榜需要另取汇总，且不阻塞趋势图。
		const tasks: Promise<unknown>[] = [];
		if (includeSummary && !state.loading && !state.summary) tasks.push(loadSummary(query));
		if (!state.detailLoading[view] && (!state.details[view] || state.detailErrors[view])) tasks.push(loadCompleteDetail(query, view));
		await Promise.all(tasks);
	}

	return { state, loadSection, loadDetail, loadFull, reset };
}
