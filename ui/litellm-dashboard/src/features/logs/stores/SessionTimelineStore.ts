import { t } from "@/features/platform/i18n/Locale";
import { computed, shallowReactive } from "vue";
import {
	openSessionTimelineSocket,
	parseSessionTimeline,
	parseSessionTimelineUpdate,
	sessionTimelineApi,
	type SessionTimelineApi,
	type SessionLineageBranch,
	type TimelineSocketFactory,
} from "../data/SessionTimelineData";
import { applySessionTimelineUpdate, safeSessionError } from "../logic/SessionTimelineMergeLogic";
import type { SessionGroupRef } from "../support/LogsModels";
import type { SessionTimelineBranch, SessionTimelineEvent, SessionTimelineResponse } from "../support/SessionTimelineModels";
export function createSessionTimelineStore(
	options: { api?: SessionTimelineApi; socket?: TimelineSocketFactory; managedLineage?: boolean } = {},
) {
	const api = options.api ?? sessionTimelineApi;
	const socketFactory = options.socket ?? openSessionTimelineSocket;
	const state = shallowReactive({
		response: undefined as SessionTimelineResponse | undefined,
		earlier: [] as SessionTimelineEvent[],
		later: [] as SessionTimelineEvent[],
		pageBranches: [] as SessionTimelineBranch[],
		loading: false,
		refreshing: false,
		streaming: false,
		error: null as string | null,
		loadingEarlier: false,
		loadingLater: false,
		earlierError: null as string | null,
		laterError: null as string | null,
		newestFirst: true,
		branchId: null as string | null,
		lineageBranchId: undefined as string | undefined,
		lineage: [] as SessionLineageBranch[],
		earlierHasMore: false,
		earlierLoaded: false,
		laterHasMore: false,
		laterLoaded: false,
	});
	let group: SessionGroupRef | null = null,
		teamId: string | undefined,
		enabled = false,
		epoch = 0,
		version = 0;
	let stopSocket: (() => void) | null = null,
		retryTimer: ReturnType<typeof setTimeout> | null = null;
	let reconnectAttempt = 0,
		serverTimedOut = false,
		earlierCursor: string | null = null,
		laterCursor: string | null = null;
	let controller: AbortController | null = null,
		earlierController: AbortController | null = null,
		laterController: AbortController | null = null,
		inFlight: Promise<void> | null = null;
	let lineageController: AbortController | null = null;
	let lineageDirty = false;
	let timelineDirty = false;
	// 流式正文每秒都可能变化，分支表只在结算时更新。请求未结束时把多次结算合并为一次补读。
	async function refreshLineage() {
		if (options.managedLineage || !enabled || !group || !api.lineage) return;
		if (lineageController) {
			lineageDirty = true;
			return;
		}
		const request = new AbortController();
		lineageController = request;
		try {
			const branches = await api.lineage(group, teamId, request.signal);
			if (!request.signal.aborted) state.lineage = branches;
		} catch {
			// 可选导航临时不可用时保留同会话上一次结果，仍可退出当前分支。
		} finally {
			if (lineageController === request) {
				lineageController = null;
				if (lineageDirty) {
					lineageDirty = false;
					void refreshLineage();
				}
			}
		}
	}
	function acceptTimeline(response: SessionTimelineResponse) {
		const previous = state.response;
		state.response = response;
		const settled = (timeline: SessionTimelineResponse) =>
			timeline.summary.request_count - (timeline.summary.in_progress_request_count ?? timeline.active_requests?.length ?? 0);
		if (!previous || settled(previous) !== settled(response)) void refreshLineage();
	}
	const combined = computed(() => {
		const values = [
			...state.earlier,
			...(state.response?.data ?? []),
			...state.later,
			// 最早优先是历史回放：在途请求属于尚未加载的尾部，不混进当前页。
			...(state.newestFirst ? (state.response?.active_requests ?? []).flatMap((request) => request.events) : []),
		];
		const byId = new Map(values.map((event) => [event.id, event]));
		// 分页边界可能让同一次内部调用同时在页内工具结果里（嵌套）和相邻页里（独立）。
		// 一旦它已经挂在工具结果下，就隐藏旧的独立事件；完整关联仍由服务端协议给出。
		const nestedIds = new Set(values.flatMap((event) => event.internal_calls?.map((call) => call.id) ?? []));
		return [...byId.values()].filter((event) => !(event.internal_call && nestedIds.has(event.id)));
	});
	// 服务端在单页内沿用同一消息序列的首个 system 标签。压缩或更新系统提示词恰好
	// 跨过页界时，以当前窗口已有的归属为准，避免翻页把同一条对话拆到另一个标签。
	const displayByLineage = computed(() => {
		const map = new Map<string, string>();
		if (state.lineageBranchId || !state.pageBranches.length) return map;
		for (const events of [state.response?.data ?? [], state.earlier, state.later]) {
			for (const event of events) {
				if (
					event.lineage_branch_id &&
					event.branch_id &&
					!event.auxiliary &&
					event.branch_id !== "auxiliary" &&
					!map.has(event.lineage_branch_id)
				) {
					map.set(event.lineage_branch_id, event.branch_id);
				}
			}
		}
		return map;
	});
	// 选中消息序列后，所有 system 根都属于这条对话，只有辅助审计需要单独切换。
	function displayGroup(event: SessionTimelineEvent) {
		if (event.auxiliary || event.branch_id === "auxiliary") return "auxiliary";
		if (state.lineageBranchId) return "conversation";
		return event.lineage_branch_id ? (displayByLineage.value.get(event.lineage_branch_id) ?? event.branch_id) : event.branch_id;
	}
	const branches = computed(() => {
		// 跨页追加和实时刷新可能包含同一个请求。计数以实际可见的请求标识为准。
		const groups = new Map<string, Set<string>>();
		for (const event of combined.value) {
			const key = displayGroup(event);
			if (!key) continue;
			const ids = groups.get(key) ?? new Set<string>();
			ids.add(event.request_id);
			for (const call of event.internal_calls ?? []) ids.add(call.request_id);
			groups.set(key, ids);
		}
		const known = new Map([...(state.response?.branches ?? []), ...state.pageBranches].map((branch) => [branch.id, branch]));
		if (state.lineageBranchId) {
			if (!groups.has("auxiliary")) return [];
			known.clear();
			if (groups.has("conversation"))
				known.set("conversation", {
					id: "conversation",
					label: t("Main conversation"),
					message_count: 0,
					event_count: 0,
					request_count: 0,
				});
		}
		if (groups.has("auxiliary")) {
			known.delete("auxiliary");
			known.set("auxiliary", { id: "auxiliary", label: t("Auxiliary requests"), message_count: 0, event_count: 0, request_count: 0 });
		}
		return [...known.values()]
			.filter((branch) => !displayByLineage.value.size || groups.has(branch.id))
			.map((branch) => ({ ...branch, request_count: groups.get(branch.id)?.size ?? branch.request_count }));
	});
	/**
	 * 当前 Tab。
	 *
	 * 服务端已按消息数降序给出分支；用户选择的分支在新响应里消失时回退到第一个，
	 * 不把旧分支名继续挂在界面上。
	 */
	const activeBranchId = computed(() =>
		state.branchId && branches.value.some((branch) => branch.id === state.branchId) ? state.branchId : (branches.value[0]?.id ?? ""),
	);
	const displayed = computed(() => {
		const active = activeBranchId.value,
			first = branches.value[0]?.id ?? "";
		const values = active
			? combined.value.filter((event) => displayGroup(event) === active || (!displayGroup(event) && active === first))
			: combined.value;
		return state.newestFirst ? [...values].reverse() : values;
	});
	const canLoadEarlier = computed(
		() => state.newestFirst && (state.earlierHasMore || (!state.earlierLoaded && Boolean(state.response?.window?.has_more))),
	);
	const canLoadLater = computed(
		() => !state.newestFirst && (state.laterHasMore || (!state.laterLoaded && Boolean(state.response?.window?.has_more))),
	);
	/**
	 * 按当前排序读取第一页。
	 *
	 * 最新优先读取最新窗口，继续向更早翻页；最早优先读取最早的窗口，继续向更新翻页。
	 * 最早优先不叠加实时在途请求：那些请求属于尚未加载的尾部，等读者翻到尾部或切回最新。
	 */
	async function refresh() {
		if (!enabled || !group) return;
		if (inFlight) return inFlight;
		const forward = !state.newestFirst,
			selectedEpoch = epoch,
			selectedVersion = version,
			selectedGroup = group,
			requestController = new AbortController();
		controller = requestController;
		state.loading = state.response === undefined;
		state.refreshing = true;
		state.error = null;
		const request = (async () => {
			try {
				const response = await api.readTimeline(selectedGroup, teamId, {
					...(forward ? { direction: "forward" } : {}),
					lineageBranchId: state.lineageBranchId,
					signal: requestController.signal,
				});
				if (selectedEpoch === epoch && enabled && !requestController.signal.aborted && selectedVersion === version) {
					if (forward) {
						acceptTimeline({ ...response, active_requests: [] });
						state.later = [];
						laterCursor = response.window?.after ?? null;
						state.laterHasMore = response.window?.has_more ?? false;
						state.laterLoaded = true;
					} else acceptTimeline(response);
				}
			} catch (error) {
				if (selectedEpoch === epoch && !requestController.signal.aborted)
					state.error = safeSessionError(error, t("Failed to load session history"));
			} finally {
				if (selectedEpoch === epoch && controller === requestController) {
					state.loading = false;
					state.refreshing = false;
					controller = null;
				}
			}
		})();
		inFlight = request;
		void request.finally(() => {
			if (inFlight !== request) return;
			inFlight = null;
			if (timelineDirty) {
				timelineDirty = false;
				void refresh();
			}
		});
		return request;
	}
	async function loadEarlier() {
		const cursor = earlierCursor ?? state.response?.window?.before;
		if (!enabled || !group || !cursor || state.loadingEarlier || !state.newestFirst) return;
		const selectedEpoch = epoch,
			selectedVersion = version,
			requestController = new AbortController();
		earlierController = requestController;
		state.loadingEarlier = true;
		state.earlierError = null;
		try {
			const page = await api.readTimeline(group, teamId, {
				before: cursor,
				lineageBranchId: state.lineageBranchId,
				signal: requestController.signal,
			});
			if (selectedEpoch !== epoch || selectedVersion !== version || requestController.signal.aborted) return;
			state.earlier = [...page.data, ...state.earlier];
			state.pageBranches = [...state.pageBranches, ...(page.branches ?? [])];
			earlierCursor = page.window?.before ?? null;
			state.earlierHasMore = page.window?.has_more ?? false;
			state.earlierLoaded = true;
		} catch (error) {
			if (selectedEpoch === epoch && !requestController.signal.aborted)
				state.earlierError = safeSessionError(error, t("Failed to load earlier requests"), 200);
		} finally {
			if (selectedEpoch === epoch && earlierController === requestController) {
				state.loadingEarlier = false;
				earlierController = null;
			}
		}
	}
	/**
	 * 最早优先时追加更新的一页。
	 *
	 * 与 `loadEarlier` 对称：按 `after` 游标从上一页最后一条请求之后继续，追加在时间线尾部。
	 */
	async function loadLater() {
		const cursor = laterCursor ?? state.response?.window?.after;
		if (!enabled || !group || !cursor || state.loadingLater || state.newestFirst) return;
		const selectedEpoch = epoch,
			selectedVersion = version,
			requestController = new AbortController();
		laterController = requestController;
		state.loadingLater = true;
		state.laterError = null;
		try {
			const page = await api.readTimeline(group, teamId, {
				direction: "forward",
				after: cursor,
				lineageBranchId: state.lineageBranchId,
				signal: requestController.signal,
			});
			if (selectedEpoch !== epoch || selectedVersion !== version || requestController.signal.aborted) return;
			state.later = [...state.later, ...page.data];
			state.pageBranches = [...state.pageBranches, ...(page.branches ?? [])];
			laterCursor = page.window?.after ?? null;
			state.laterHasMore = page.window?.has_more ?? false;
			state.laterLoaded = true;
		} catch (error) {
			if (selectedEpoch === epoch && !requestController.signal.aborted)
				state.laterError = safeSessionError(error, t("Failed to load newer requests"), 200);
		} finally {
			if (selectedEpoch === epoch && laterController === requestController) {
				state.loadingLater = false;
				laterController = null;
			}
		}
	}
	/** 展示 Tab 仅影响当前事件的呈现。 */
	function setBranch(value: string) {
		if (branches.value.some((branch) => branch.id === value)) state.branchId = value;
	}

	/** 切换分支或翻页方向时，使旧订阅和分页游标一起失效，防止重用同会话的旧帧。 */
	async function restartWindow(id: string | undefined) {
		if (!enabled || !group) return;
		const current = group;
		const lineage = state.lineage;
		close();
		group = current;
		state.lineage = lineage;
		state.lineageBranchId = id;
		enabled = true;
		connect();
		await refresh();
	}
	async function setNewestFirst(value: boolean) {
		if (state.newestFirst === value) return;
		state.newestFirst = value;
		await restartWindow(state.lineageBranchId);
	}
	async function setLineageBranch(id?: string) {
		if (state.lineageBranchId === id || (id && !state.lineage.some((branch) => branch.branch_id === id))) return;
		await restartWindow(id);
	}
	function connect() {
		if (!enabled || !group || !state.newestFirst) return;
		const selectedEpoch = epoch,
			selectedGroup = group;
		try {
			stopSocket = socketFactory(
				selectedGroup,
				teamId,
				{
					open: () => {
						if (selectedEpoch !== epoch || !enabled) return;
						reconnectAttempt = 0;
						serverTimedOut = false;
						state.streaming = true;
					},
					frame: (frame) => {
						if (selectedEpoch !== epoch || !enabled || !state.newestFirst) return;
						if (frame.type === "timeline_changed") {
							// 握手也会收到一次通知，覆盖断线窗口；读期间的多次变化只需再追一次。
							if (inFlight) timelineDirty = true;
							else void refresh();
							return;
						}
						const target = frame.group;
						if (!target || typeof target !== "object" || Array.isArray(target)) return;
						const record = target as Record<string, unknown>;
						if (record.type !== selectedGroup.type || record.id !== selectedGroup.id) return;
						try {
							if (frame.type === "snapshot") {
								acceptTimeline(parseSessionTimeline(frame.data));
								version++;
								state.loading = false;
								state.error = null;
							} else if (frame.type === "update") {
								acceptTimeline(applySessionTimelineUpdate(state.response, parseSessionTimelineUpdate(frame.data)));
								version++;
								state.loading = false;
								state.error = null;
							} else if (frame.type === "timeout") serverTimedOut = true;
						} catch {
							/* Keep the last valid timeline when a frame is malformed. */
						}
					},
					close: () => {
						if (selectedEpoch !== epoch || !enabled) return;
						state.streaming = false;
						const stop = stopSocket;
						stopSocket = null;
						stop?.();
						const delay = serverTimedOut ? 250 : Math.min(30000, 1000 * 2 ** reconnectAttempt++);
						if (serverTimedOut) reconnectAttempt = 0;
						serverTimedOut = false;
						retryTimer = setTimeout(() => {
							retryTimer = null;
							connect();
						}, delay);
					},
				},
				state.lineageBranchId,
			);
		} catch {
			const delay = Math.min(30000, 1000 * 2 ** reconnectAttempt++);
			retryTimer = setTimeout(() => {
				retryTimer = null;
				connect();
			}, delay);
			state.streaming = false;
		}
	}
	function bind(nextGroup: SessionGroupRef | null, nextTeamId: string | undefined, open = true, lineageBranchId?: string) {
		if (
			open &&
			enabled &&
			group?.type === nextGroup?.type &&
			group?.id === nextGroup?.id &&
			teamId === nextTeamId &&
			(!options.managedLineage || state.lineageBranchId === lineageBranchId)
		)
			return;
		close();
		if (!open || !nextGroup) return;
		group = nextGroup;
		state.lineageBranchId = lineageBranchId;
		teamId = nextTeamId;
		enabled = true;
		connect();
		void refresh();
	}
	function close() {
		enabled = false;
		epoch++;
		version = 0;
		if (retryTimer !== null) {
			clearTimeout(retryTimer);
			retryTimer = null;
		}
		const stop = stopSocket;
		stopSocket = null;
		stop?.();
		lineageController?.abort();
		lineageController = null;
		lineageDirty = false;
		timelineDirty = false;
		controller?.abort();
		earlierController?.abort();
		laterController?.abort();
		controller = null;
		earlierController = null;
		laterController = null;
		inFlight = null;
		group = null;
		reconnectAttempt = 0;
		serverTimedOut = false;
		earlierCursor = null;
		laterCursor = null;
		state.earlierHasMore = false;
		state.earlierLoaded = false;
		state.laterHasMore = false;
		state.laterLoaded = false;
		Object.assign(state, {
			response: undefined,
			branchId: null,
			lineageBranchId: undefined,
			lineage: [],
			earlier: [],
			later: [],
			pageBranches: [],
			loading: false,
			refreshing: false,
			streaming: false,
			error: null,
			loadingEarlier: false,
			loadingLater: false,
			earlierError: null,
			laterError: null,
		});
	}
	return {
		state,
		combined,
		branches,
		activeBranchId,
		displayed,
		canLoadEarlier,
		canLoadLater,
		bind,
		refresh,
		loadEarlier,
		loadLater,
		setBranch,
		setLineageBranch,
		setNewestFirst,
		close,
		dispose: close,
	};
}
export type SessionTimelineStore = ReturnType<typeof createSessionTimelineStore>;
