import { shallowReactive } from "vue";
import { DEFAULT_LIVE_TAIL_INTERVAL_MS, isLiveTailIntervalMs } from "../../logs/support/LogsConstants";
import { shareEqualJson } from "../../platform/logic/ShareEqualJson";
import { openLogsSocket } from "../../logs/data/LogsSocketData";
import { fetchSessions } from "../data/SessionsData";
import type { SessionsPage } from "../support/SessionsModels";

const INDEX_REFRESH = 5000;
const RECONNECT_DELAY = 5000;
const FALLBACK_REFRESH = 60000;
const hidden = () => typeof document !== "undefined" && document.hidden;

export function createSessionsListStore({
	list = fetchSessions,
	socket = openLogsSocket,
}: { list?: typeof fetchSessions; socket?: typeof openLogsSocket } = {}) {
	const state = shallowReactive({
		page: undefined as SessionsPage | undefined,
		loading: false,
		failed: false,
		live: true,
		intervalMs: Number(DEFAULT_LIVE_TAIL_INTERVAL_MS),
		connected: false,
		revision: 0,
		updatedAt: 0,
	});
	let query = "";
	let started = false;
	let request: AbortController | undefined;
	let disconnect: (() => void) | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let reconnect: ReturnType<typeof setTimeout> | undefined;
	let lastStart = 0;
	let dirty = false;

	// 日志注册、结算可能连续发通知。只回查当前游标，保留请求在途时收到的最后一次变化。
	function schedule() {
		clearTimeout(timer);
		if (!started || hidden() || request || !query) return;
		const indexing = state.page?.indexing === true;
		if (!indexing && (!state.live || (state.connected && !dirty && !state.failed))) return;
		// 断线重试也会重新排定计时器，必须以上一次查询为基准，不能让持续断线无限推迟兜底刷新。
		const interval = indexing ? INDEX_REFRESH : dirty ? state.intervalMs : Math.max(state.intervalMs, FALLBACK_REFRESH);
		const delay = Math.max(0, lastStart + interval - Date.now());
		timer = setTimeout(() => void refresh(), delay);
	}
	function invalidate() {
		dirty = true;
		schedule();
	}
	async function refresh() {
		if (!started || !query || hidden()) return;
		clearTimeout(timer);
		request?.abort();
		const controller = new AbortController();
		request = controller;
		lastStart = Date.now();
		dirty = false;
		state.loading = true;
		const timeout = setTimeout(() => controller.abort(), 20000);
		try {
			const page = await list(query, controller.signal);
			if (request !== controller) return;
			// 全局通知可能只影响别的会话。保留未变化的列表引用，详情仍按 revision 回查。
			state.page = shareEqualJson(state.page, page) as SessionsPage;
			state.failed = false;
			state.updatedAt = Date.now();
			state.revision++;
		} catch {
			if (request === controller) state.failed = true;
		} finally {
			clearTimeout(timeout);
			if (request === controller) {
				state.loading = false;
				request = undefined;
				schedule();
			}
		}
	}
	function connect() {
		if (!started || !state.live || hidden() || disconnect) return;
		const reconnecting = state.updatedAt > 0;
		function retry() {
			disconnect?.();
			disconnect = undefined;
			state.connected = false;
			schedule();
			clearTimeout(reconnect);
			if (started && state.live && !hidden()) reconnect = setTimeout(connect, RECONNECT_DELAY);
		}
		try {
			disconnect = socket({
				open: () => {
					state.connected = true;
					if (reconnecting) invalidate();
					else schedule();
				},
				frame: (frame) => {
					if (frame.type === "logs_changed") invalidate();
				},
				close: retry,
			});
		} catch {
			retry();
		}
	}

	function pause() {
		clearTimeout(timer);
		clearTimeout(reconnect);
		disconnect?.();
		disconnect = undefined;
		state.connected = false;
	}
	function setIntervalMs(ms: number) {
		if (!ms || !isLiveTailIntervalMs(ms)) return;
		state.intervalMs = ms;
		schedule();
	}
	function toggleLive(value: boolean) {
		state.live = value;
		if (value) {
			connect();
			invalidate();
		} else {
			pause();
			schedule();
		}
	}
	function visibility() {
		if (hidden()) {
			pause();
			return;
		}
		connect();
		if (!state.page) void refresh();
		else if (state.live || state.page.indexing) invalidate();
	}
	function select(next: string) {
		if (query === next) return;
		query = next;
		state.page = undefined;
		state.failed = false;
		state.updatedAt = 0;
		request?.abort();
		request = undefined;
		void refresh();
	}
	function start() {
		if (started) return;
		started = true;
		if (typeof document !== "undefined") document.addEventListener("visibilitychange", visibility);
		connect();
		if (query) void refresh();
	}
	function dispose() {
		started = false;
		if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visibility);
		pause();
		request?.abort();
		request = undefined;
	}
	return { state, select, start, refresh, toggleLive, setIntervalMs, dispose };
}
