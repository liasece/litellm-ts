import { computed, reactive, shallowRef } from "vue";
import { logsApi, type LogsApi } from "../api/LogsApi";
import { openLogsSocket } from "../api/LogsSocketApi";
import { createEmptyLogFilters, FILTER_KEYS, type LogFilterState } from "../logic/LogsFilterLogic";
import { localDateTime, subtractInterval } from "../logic/LogsDateLogic";
import { logsQuery } from "../logic/LogsQueryLogic";
import { readLogsUrlState, writeLogsUrlState, type LogsUrlState } from "../logic/LogsUrlLogic";
import type { LogsTimeRangeSelection } from "../logic/LogsTimeRangeLogic";
import { shareLogRows } from "../logic/LogsIdentityLogic";
import { createRefreshScheduler } from "../../platform/logic/RefreshSchedulerLogic";
import {
	ALL_TIME_INTERVAL,
	DEFAULT_LIVE_TAIL_INTERVAL_MS,
	isAllTimeInterval,
	isLiveTailIntervalMs,
	QUICK_SELECT_OPTIONS,
} from "../support/LogsConstants";
import type { LogEntry, LogsPage, LogsSortField } from "../support/LogsModels";

interface LogsListOptions {
	scope: () => { userId: string; role: string };
	search?: string;
	writeUrl?: (params: URLSearchParams) => void;
	api?: Pick<LogsApi, "list">;
	socket?: typeof openLogsSocket;
}
/**
 * 列表请求的硬上限。
 *
 * fetch 本身没有超时：一次卡住的连接会让 refresh 永远停在 await 上，调度器把
 * inFlight 一直当成在途，后续 logs_changed 通知与定时器都进不来，列表就停在旧数据上
 * （多条进行中的行看起来一样），只有整页刷新才恢复。超时后主动 abort，把错误如实报到
 * 工具栏，调度器照常排下一次重试。
 */
export const LOGS_LIST_REQUEST_TIMEOUT_MS = 20_000;
function savedLiveSettings(): { enabled: boolean; interval: number } {
	if (typeof sessionStorage === "undefined") return { enabled: true, interval: DEFAULT_LIVE_TAIL_INTERVAL_MS };
	const savedInterval = Number(sessionStorage.getItem("liveTailIntervalMs"));
	const savedEnabled = sessionStorage.getItem("liveTailEnabled");
	let enabled = savedEnabled !== null ? savedEnabled !== "false" : savedInterval !== 0;
	if (savedEnabled === null && sessionStorage.getItem("liveTailIntervalMs") === null) {
		try {
			enabled = JSON.parse(sessionStorage.getItem("isLiveTail") ?? "true") !== false;
		} catch {
			enabled = true;
		}
	}
	return { enabled, interval: isLiveTailIntervalMs(savedInterval) && savedInterval > 0 ? savedInterval : DEFAULT_LIVE_TAIL_INTERVAL_MS };
}
export function createLogsListStore(options: LogsListOptions) {
	const api = options.api ?? logsApi;
	const initial = readLogsUrlState(options.search ?? "", {
		startTime: subtractInterval(24, "hours"),
		endTime: localDateTime(),
	});
	const live = savedLiveSettings();
	const state = reactive({
		...initial,
		activeTab: "request logs",
		loading: true,
		fetching: false,
		error: null as string | null,
		liveTailEnabled: live.enabled,
		liveTailIntervalMs: live.interval,
		connected: false,
	});
	const page = shallowRef<LogsPage>({ data: [], total: 0, page: 1, page_size: initial.pageSize, total_pages: 1 });
	let generation = 0,
		disposed = false,
		started = false,
		reconnectAttempt = 0,
		everConnected = false;
	let request: AbortController | null = null;
	let queued: ReturnType<typeof setTimeout> | null = null;
	let reconnect: ReturnType<typeof setTimeout> | null = null;
	let closeSocket: (() => void) | null = null;
	const scheduler = createRefreshScheduler(() => refresh(false), state.liveTailIntervalMs);
	const liveActive = computed(() => state.liveTailEnabled && state.currentPage === 1 && state.activeTab === "request logs");
	const pageCount = computed(() => Math.max(1, page.value.total_pages));
	// 服务端在同一次 count 里给出进行中条数；旧服务端没有这个字段时退回 0，
	// 避免整页因为一个可选字段缺失而无法渲染。
	const inProgressCount = computed(() => page.value.active_total ?? 0);
	const range = computed(() => ({
		start: page.value.total > 0 ? (state.currentPage - 1) * state.pageSize + 1 : 0,
		end: Math.min(state.currentPage * state.pageSize, page.value.total),
		total: page.value.total,
	}));
	function urlState(): LogsUrlState {
		return state;
	}
	function syncUrl(): void {
		options.writeUrl?.(writeLogsUrlState(new URLSearchParams(options.search ?? ""), urlState()));
	}
	function clearQueued(): void {
		if (queued !== null) clearTimeout(queued);
		queued = null;
	}
	async function refresh(manual = true): Promise<void> {
		clearQueued();
		if (disposed || state.activeTab !== "request logs") return;
		const current = ++generation;
		request?.abort();
		const controller = new AbortController();
		request = controller;
		let timedOut = false;
		const timeout = setTimeout(() => {
			timedOut = true;
			controller.abort();
		}, LOGS_LIST_REQUEST_TIMEOUT_MS);
		state.fetching = manual;
		state.error = null;
		try {
			const next = await api.list(logsQuery(state, options.scope()), controller.signal);
			if (disposed || generation !== current) return;
			page.value = shareLogRows(page.value, next);
		} catch (error: unknown) {
			if (!disposed && generation === current) {
				// 被更新的一次刷新 abort 属于正常替换，只在超时与真实失败时提示。
				if (timedOut) state.error = "Log list request timed out; retrying on the next refresh";
				else if (!(error instanceof DOMException && error.name === "AbortError"))
					state.error = error instanceof Error ? error.message : "Failed to fetch logs";
			}
		} finally {
			clearTimeout(timeout);
			if (!disposed && generation === current) {
				state.loading = false;
				state.fetching = false;
			}
		}
	}
	function schedule(delay = 0): void {
		syncUrl();
		clearQueued();
		queued = setTimeout(() => {
			queued = null;
			void refresh();
		}, delay);
		reconcileLiveTail();
	}
	function scheduleReconnect(): void {
		if (disposed || !started || !liveActive.value || reconnect !== null) return;
		const delay = Math.min(1000 * 2 ** reconnectAttempt++, 30_000);
		reconnect = setTimeout(() => {
			reconnect = null;
			connect();
		}, delay);
	}
	function connect(): void {
		if (disposed || !started || !liveActive.value || closeSocket) return;
		try {
			closeSocket = (options.socket ?? openLogsSocket)("/spend/logs/ui/live", {
				open: () => {
					state.connected = true;
					reconnectAttempt = 0;
					if (everConnected) scheduler.signal();
					everConnected = true;
				},
				frame: (frame) => {
					if (frame.type === "logs_changed") scheduler.signal();
				},
				close: () => {
					state.connected = false;
					closeSocket?.();
					closeSocket = null;
					scheduleReconnect();
				},
			});
		} catch {
			closeSocket = null;
			scheduleReconnect();
		}
	}
	function stopConnection(): void {
		if (reconnect !== null) clearTimeout(reconnect);
		reconnect = null;
		closeSocket?.();
		closeSocket = null;
		state.connected = false;
		reconnectAttempt = 0;
		everConnected = false;
		scheduler.stop();
	}
	function reconcileLiveTail(): void {
		if (!started || !liveActive.value) {
			stopConnection();
			return;
		}
		scheduler.start();
		connect();
	}
	function persistLive(): void {
		try {
			sessionStorage.setItem("liveTailEnabled", String(state.liveTailEnabled));
			sessionStorage.setItem("liveTailIntervalMs", String(state.liveTailIntervalMs));
			sessionStorage.removeItem("isLiveTail");
		} catch {
			/* The live session still works without browser storage. */
		}
	}
	function setPage(value: number): void {
		state.currentPage = Math.max(1, value);
		schedule();
	}
	function setPageSize(value: number): void {
		state.pageSize = value;
		state.currentPage = 1;
		schedule();
	}
	function setSelectedRequestId(requestId: string): void {
		state.selectedRequestId = requestId;
		syncUrl();
	}
	/**
	 * 通过 request ID 找回当前页之外的日志，供 URL 深链接恢复详情抽屉。
	 * 列表筛选保持当前视图不变；查询只带精确 request_id，并使用 All Time 避免旧日志被默认时间窗排除。
	 */
	async function findLog(requestId: string): Promise<LogEntry | null> {
		if (!requestId) return null;
		const filters = createEmptyLogFilters();
		filters[FILTER_KEYS.REQUEST_ID] = requestId;
		const lookup: LogsUrlState = {
			...state,
			filters,
			selectedRequestId: requestId,
			currentPage: 1,
			pageSize: 25,
			startTime: subtractInterval(24, "hours"),
			endTime: localDateTime(),
			startUnbounded: true,
			endUnbounded: true,
			isCustomDate: false,
			selectedTimeInterval: { value: ALL_TIME_INTERVAL.value, unit: ALL_TIME_INTERVAL.unit },
			sortBy: "startTime",
			sortOrder: "desc",
		};
		const result = await api.list(logsQuery(lookup, options.scope()));
		return result.data.find((row) => row.request_id === requestId) ?? null;
	}
	function applyFilters(value: Partial<LogFilterState>): void {
		state.filters = { ...state.filters, ...value };
		state.currentPage = 1;
		schedule(300);
	}
	function clearFilters(): void {
		state.filters = createEmptyLogFilters();
		state.currentPage = 1;
		schedule(300);
	}
	function setSort(sortBy: LogsSortField, sortOrder: "asc" | "desc"): void {
		state.sortBy = sortBy;
		state.sortOrder = sortOrder;
		state.currentPage = 1;
		schedule();
	}
	/**
	 * 时间档位对应的输入框起点。
	 * All Time 不过滤时间，这里只保留一个看得见的默认值（最近 24 小时）供自定义区间预填。
	 */
	function intervalStartTime(value: number, unit: string): string {
		return isAllTimeInterval({ value, unit }) ? subtractInterval(24, "hours") : subtractInterval(value, unit);
	}
	function resetFilters(): void {
		Object.assign(state, {
			filters: createEmptyLogFilters(),
			currentPage: 1,
			startTime: intervalStartTime(ALL_TIME_INTERVAL.value, ALL_TIME_INTERVAL.unit),
			endTime: localDateTime(),
			startUnbounded: true,
			endUnbounded: true,
			isCustomDate: false,
			selectedTimeInterval: { value: ALL_TIME_INTERVAL.value, unit: ALL_TIME_INTERVAL.unit },
		});
		schedule();
	}
	function selectInterval(value: number, unit: string): void {
		if (!QUICK_SELECT_OPTIONS.some((option) => option.value === value && option.unit === unit)) return;
		const allTime = isAllTimeInterval({ value, unit });
		Object.assign(state, {
			currentPage: 1,
			startTime: intervalStartTime(value, unit),
			endTime: localDateTime(),
			startUnbounded: allTime,
			endUnbounded: true,
			selectedTimeInterval: { value, unit },
			isCustomDate: false,
		});
		schedule();
	}
	/**
	 * 浮窗 Apply 的唯一入口。
	 *
	 * 预设仍按提交时刻重算起点，避免浮窗打开期间“现在”漂移；
	 * 自定义范围直接采用草稿的两端和开闭，不再从 isCustomDate 推断。
	 */
	function setTimeRange(selection: LogsTimeRangeSelection): void {
		if (selection.preset) {
			selectInterval(selection.preset.value, selection.preset.unit);
			return;
		}
		// 两端都不限是 All Time 的规范形态；保留 custom 状态会让 chip 与 URL 自相矛盾。
		if (selection.startUnbounded && selection.endUnbounded) {
			selectInterval(ALL_TIME_INTERVAL.value, ALL_TIME_INTERVAL.unit);
			return;
		}
		Object.assign(state, {
			currentPage: 1,
			startTime: selection.startTime,
			endTime: selection.endTime,
			startUnbounded: selection.startUnbounded,
			endUnbounded: selection.endUnbounded,
			isCustomDate: true,
		});
		schedule();
	}
	function setCustomDate(start: string, end: string, custom = true): void {
		// 关掉自定义区间就回到当前预设档位，避免把自定义的起点留在状态下继续生效。
		if (!custom) {
			selectInterval(state.selectedTimeInterval.value, state.selectedTimeInterval.unit);
			return;
		}
		setTimeRange({ startTime: start, endTime: end, startUnbounded: false, endUnbounded: false, preset: null });
	}
	function setLiveEnabled(value: boolean): void {
		state.liveTailEnabled = value;
		persistLive();
		reconcileLiveTail();
	}
	function setLiveInterval(value: number): void {
		if (!isLiveTailIntervalMs(value) || value <= 0) return;
		state.liveTailIntervalMs = value;
		scheduler.setInterval(value);
		persistLive();
	}
	function setTab(tab: string): void {
		state.activeTab = tab;
		if (tab !== "request logs") {
			generation++;
			request?.abort();
			clearQueued();
			state.fetching = false;
		}
		reconcileLiveTail();
		if (tab === "request logs") void refresh();
	}
	function restoreUrl(search: string): void {
		Object.assign(state, readLogsUrlState(search, { startTime: subtractInterval(24, "hours"), endTime: localDateTime() }));
		schedule();
	}
	function onVisible(): void {
		scheduler.wake();
	}
	function start(): void {
		if (started || disposed) return;
		started = true;
		syncUrl();
		persistLive();
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
		void refresh(false);
		reconcileLiveTail();
	}
	function dispose(): void {
		disposed = true;
		started = false;
		generation++;
		request?.abort();
		clearQueued();
		stopConnection();
		if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
	}
	return {
		state,
		page,
		range,
		pageCount,
		inProgressCount,
		liveActive,
		start,
		refresh,
		setPage,
		setPageSize,
		applyFilters,
		clearFilters,
		setSort,
		resetFilters,
		selectInterval,
		setCustomDate,
		setTimeRange,
		setLiveEnabled,
		setLiveInterval,
		setTab,
		restoreUrl,
		setSelectedRequestId,
		findLog,
		dispose,
	};
}
export type LogsListStore = ReturnType<typeof createLogsListStore>;
