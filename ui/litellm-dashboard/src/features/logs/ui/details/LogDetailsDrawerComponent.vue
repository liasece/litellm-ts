<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { copyText } from "../../../content/logic/ClipboardLogic";
import type { LogEntry, SessionGroupRef } from "../../support/LogsModels";
import type { SessionTimelineEvent } from "../../support/SessionTimelineModels";
import { createLogDetailsStore } from "../../stores/LogDetailsStore";
import { loadCompleteSessionLogs } from "../../data/SessionLogsData";
import { eventDisplayName, guardrailEntries, isAgent, isMcp, sessionStats } from "../../logic/LogDetailsDisplayLogic";
import { sessionGroupRef } from "../../logic/LogsIdentityLogic";
import { safeSessionError } from "../../logic/SessionTimelineMergeLogic";
import { useMoneyFormatter } from "../../../formatting/stores/PriceDisplayStore";
import UiDrawer from "../../../platform/ui/UiDrawer.vue";
import UiButton from "../../../platform/ui/UiButton.vue";
import UiIcon from "../../../platform/ui/UiIcon.vue";
import UiLucideIcon from "../../../platform/ui/UiLucideIcon.vue";
import UiAlert from "../../../platform/ui/UiAlert.vue";
import ModelName from "../../../providers/ui/ModelNameComponent.vue";
import LogDetailsHeaderComponent from "./LogDetailsHeaderComponent.vue";
import LogDetailContentComponent from "./LogDetailContentComponent.vue";
import SessionSimulationDrawerComponent from "./session/SessionSimulationDrawerComponent.vue";
import "./LogDetailsStyles.css";
import "./LogDetailsLayoutStyles.css";
import "./LogDetailsRoutingStyles.css";
import "./PrettyMessagesStyles.css";
import "./LogDetailsDiffStyles.css";
const props = withDefaults(
	defineProps<{
		open: boolean;
		log: LogEntry | null;
		sessionGroup?: SessionGroupRef | null;
		allLogs: LogEntry[];
		teamId?: string;
		/** 开区间起点不传，详情接口会省略 start_date；空串是 store 的内部缓存维度。 */
		startTime?: string;
		upstreamLogsEnabled?: boolean;
		/** 当前请求在本次筛选结果中的序号；由列表页按页码换算。 */
		position?: { index: number; total: number } | null;
		/**
		 * 在当前筛选结果里切换上一条 / 下一条。
		 *
		 * 抽屉不再自己按 `allLogs` 或会话事件找相邻行：会话接口不带列表筛选，按会话走会跳到
		 * 不符合筛选的请求。序列由列表 store 按当前筛选维护，抽屉只发起切换并接收结果。
		 */
		navigate?: (offset: number) => Promise<LogEntry | null> | LogEntry | null;
	}>(),
	{
		sessionGroup: null,
		teamId: undefined,
		startTime: undefined,
		upstreamLogsEnabled: undefined,
		navigate: undefined,
		position: null,
	},
);
const emit = defineEmits<{ close: []; select: [log: LogEntry]; refresh: []; "open-settings": [] }>();
const money = useMoneyFormatter(),
	details = createLogDetailsStore({ settled: () => emit("refresh") });
const selectedId = ref<string | null>(null),
	sidebarCollapsed = ref(false),
	simulationOpen = ref(false),
	sessionRows = shallowRef<LogEntry[]>([]),
	sessionLoading = ref(false),
	sessionError = ref<string | null>(null);
let sessionController: AbortController | undefined,
	sessionEpoch = 0;
const sessionMode = computed(() => Boolean(props.sessionGroup));
/**
 * Session 列表在抽屉打开时一次性拉全量；之后日志列表仍会随 live tail 更新。
 * 把当前页里同 Session 的新行合并进来，J/K 和侧栏才不会停留在打开时的那份快照。
 */
function mergeLatestSessionRows(rows: LogEntry[]): LogEntry[] {
	const group = props.sessionGroup;
	if (!group) return rows;
	const byId = new Map(rows.map((row) => [row.request_id, row]));
	for (const row of props.allLogs) {
		const rowGroup = sessionGroupRef(row);
		if (rowGroup?.type === group.type && rowGroup.id === group.id) byId.set(row.request_id, row);
	}
	return [...byId.values()].sort((a, b) => {
		const delta = Date.parse(b.startTime) - Date.parse(a.startTime);
		return delta !== 0 ? delta : b.request_id.localeCompare(a.request_id);
	});
}
const rows = computed(() =>
	sessionMode.value
		? mergeLatestSessionRows(sessionRows.value.length ? sessionRows.value : props.log ? [props.log] : [])
		: current.value
			? [current.value]
			: [],
);
const current = computed(() => {
	if (sessionMode.value) {
		const values = sessionRows.value.length ? sessionRows.value : props.log ? [props.log] : [];
		return (
			values.find((log) => log.request_id === selectedId.value) ??
			values.find((log) => log.request_id === props.log?.request_id) ??
			values[0] ??
			null
		);
	}
	return props.allLogs.find((log) => log.request_id === props.log?.request_id) ?? props.log;
});
const stats = computed(() => sessionStats(rows.value)),
	leftId = computed(() => (sessionMode.value ? (props.sessionGroup?.id ?? "") : (current.value?.request_id ?? "")));
const guardrails = computed(() => guardrailEntries(current.value?.metadata?.guardrail_information));
const allGuardrailsPassed = computed(() =>
	guardrails.value.every((entry) => ["pass", "passed", "success"].includes(String(entry.guardrail_status || entry.status))),
);
const copied = ref(false);
let copyTimer: ReturnType<typeof setTimeout> | undefined;
async function copyId() {
	try {
		await copyText(leftId.value);
		copied.value = true;
		if (copyTimer) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => (copied.value = false), 1200);
	} catch {
		copied.value = false;
	}
}
async function refreshSession() {
	sessionController?.abort();
	sessionController = new AbortController();
	const signal = sessionController.signal,
		epoch = ++sessionEpoch;
	if (!props.open || !props.sessionGroup) {
		sessionRows.value = [];
		sessionLoading.value = false;
		sessionError.value = null;
		return;
	}
	sessionLoading.value = true;
	sessionError.value = null;
	const group = props.sessionGroup,
		teamId = props.teamId;
	try {
		const result = await loadCompleteSessionLogs(group, { teamId, signal });
		if (epoch === sessionEpoch && !signal.aborted) sessionRows.value = result;
	} catch (error) {
		if (epoch === sessionEpoch && !signal.aborted) sessionError.value = safeSessionError(error, t("Session logs request failed"));
	} finally {
		if (epoch === sessionEpoch) sessionLoading.value = false;
	}
}
watch(
	[() => props.open, () => props.sessionGroup?.type, () => props.sessionGroup?.id, () => props.teamId],
	() => {
		sessionRows.value = [];
		void refreshSession();
	},
	{ immediate: true },
);
watch(
	[() => props.open, () => props.log?.request_id],
	() => {
		if (props.open) {
			sidebarCollapsed.value = false;
			selectedId.value = props.log?.request_id ?? null;
		} else {
			selectedId.value = null;
			copied.value = false;
			simulationOpen.value = false;
		}
	},
	{ immediate: true },
);
watch([current, () => props.startTime, () => props.open], () => details.bind(current.value, props.startTime ?? "", props.open), {
	immediate: true,
});
/**
 * Session 行是不可变的 request_id 映射；打开或切换选中行时，把相邻窗口里缓存缺失的
 * 详情一次批量补齐。当前行仍走单条详情接口，避免和实时轮询/WebSocket 抢同一份负载。
 */
const PREFETCH_RADIUS = 2;
function prefetchSessionWindow() {
	// 必须用侧栏实际渲染的 rows（已合并 live 新行并重排），而不是原始 sessionRows：
	// 两者顺序不一致时，预取窗口会和用户看到的相邻行错位。
	const values = rows.value;
	if (!props.open || !sessionMode.value || values.length === 0) return;
	const currentId = current.value?.request_id ?? "";
	const found = values.findIndex((row) => row.request_id === currentId);
	const index = found >= 0 ? found : 0;
	const start = Math.max(0, index - PREFETCH_RADIUS);
	const end = Math.min(values.length, index + PREFETCH_RADIUS + 1);
	void details.prefetch(values.slice(start, end), props.startTime ?? "", currentId || undefined);
}
watch([rows, selectedId, () => props.open, () => props.startTime], prefetchSessionWindow, { immediate: true });
function isModelRow(row: LogEntry) {
	return !isMcp(row) && !isAgent(row) && row.metadata?.internal_call_type !== "builtin_capability" && Boolean(row.model);
}
function select(row: LogEntry) {
	if (sessionMode.value) selectedId.value = row.request_id;
	emit("select", row);
}
/**
 * 发起一次上一条 / 下一条切换。
 *
 * 序列由调用方（列表 store）按当前筛选维护：会话视图也走这里，不再先走整组会话事件，
 * 否则筛选出某个模型后会跳到同会话里不符合筛选的请求。左侧 trace 侧栏仍然显示完整会话，
 * 点选不受影响，受限制的只有这个顺序切换。
 */
async function step(offset: number) {
	if (!props.navigate) return;
	const target = await props.navigate(offset);
	if (target) select(target);
}
function refresh() {
	void details.refresh();
	emit("refresh");
}
function keydown(event: KeyboardEvent) {
	if (
		!props.open ||
		simulationOpen.value ||
		event.target instanceof HTMLInputElement ||
		event.target instanceof HTMLTextAreaElement ||
		event.target instanceof HTMLSelectElement ||
		(event.target instanceof HTMLElement && event.target.isContentEditable)
	)
		return;
	if (event.key === "j" || event.key === "J") void step(1);
	else if (event.key === "k" || event.key === "K") void step(-1);
}
function openTimelineLog(event: SessionTimelineEvent) {
	selectedId.value = event.request_id;
	simulationOpen.value = false;
	const row = rows.value.find((row) => row.request_id === event.request_id);
	if (row) emit("select", row);
}
function duration(row: LogEntry) {
	return row.request_duration_ms != null
		? (row.request_duration_ms / 1000).toFixed(3)
		: row.startTime && row.endTime
			? ((Date.parse(row.endTime) - Date.parse(row.startTime)) / 1000).toFixed(3)
			: "-";
}
function jumpGuardrail() {
	document.getElementById("guardrail-section")?.scrollIntoView({ behavior: "smooth" });
}
onMounted(() => window.addEventListener("keydown", keydown));
onBeforeUnmount(() => {
	details.dispose();
	sessionEpoch++;
	sessionController?.abort();
	if (copyTimer) clearTimeout(copyTimer);
	window.removeEventListener("keydown", keydown);
});
</script>
<template>
	<UiDrawer
		v-if="current && details.enriched.value"
		:open="open"
		:closable="false"
		width="min(1800px, calc(100vw - 32px))"
		:aria-label="t('Log details')"
		flush
		class="log-details-drawer"
		@close="emit('close')"
		><div class="ld-layout">
			<UiButton
				class="ld-sidebar-toggle"
				variant="text"
				size="small"
				:aria-label="sidebarCollapsed ? t('Expand trace sidebar') : t('Collapse trace sidebar')"
				@click="sidebarCollapsed = !sidebarCollapsed"
				><UiIcon :name="sidebarCollapsed ? 'RightOutlined' : 'LeftOutlined'"
			/></UiButton>
			<aside v-if="!sidebarCollapsed" class="ld-sidebar">
				<div class="ld-sidebar__header">
					<div class="ld-sidebar__heading">
						<div class="ld-sidebar__identity">
							<div>{{ sessionMode ? t("Session") : t("Trace") }}</div>
							<span
								>{{ leftId.length > 14 ? leftId.slice(0, 11) + "..." : leftId
								}}<button type="button" :aria-label="t('Copy trace id')" @click="copyId">
									<UiIcon :name="copied ? 'CheckOutlined' : 'CopyOutlined'" /></button
							></span>
						</div>
						<UiButton
							v-if="sessionMode"
							size="small"
							class="ld-simulate"
							:aria-label="t('Simulate Session')"
							@click="simulationOpen = true"
							><template #icon><UiIcon name="PlayCircleOutlined" /></template>{{ t("Simulate") }}</UiButton
						>
					</div>
					<div class="ld-sidebar__stats">
						<span v-if="sessionMode && sessionLoading">{{ t("Loading all session logs…") }}</span
						><template v-else
							>{{ rows.length }} {{ t("req")
							}}<template
								v-for="[count, label] in [
									[stats.llm, ' LLM'],
									[stats.agent, ' Agent'],
									[stats.mcp, ' MCP'],
								]"
								:key="String(label)"
								><span v-if="Number(count) > 0"><b>·</b>{{ count }}{{ label }}</span></template
							><b>·</b
							>{{ sessionMode ? money(stats.spend) : details.inProgress.value ? "—" : money(current.spend ?? 0, 6, current)
							}}<template v-if="sessionMode"><b>·</b>{{ stats.duration.toFixed(2) }}s</template></template
						>
					</div>
				</div>
				<div class="ld-sidebar__scroll">
					<div v-if="guardrails.length" class="ld-sidebar__guardrails">
						<button
							type="button"
							class="ld-guardrail-jump"
							:class="{ 'ld-guardrail-jump--failed': !allGuardrailsPassed }"
							@click="jumpGuardrail"
						>
							{{ allGuardrailsPassed ? "✓" : "✗" }} {{ guardrails.length }} {{ t("guardrail")
							}}{{ guardrails.length === 1 ? "" : "s" }} {{ t("evaluated") }} <span>↓</span>
						</button>
					</div>
					<div class="ld-trace-list" :class="{ 'ld-trace-list--session': sessionMode }">
						<div
							v-for="(row, index) in rows"
							:key="row.request_id"
							class="ld-trace-list__item"
							:class="{ 'ld-trace-list__item--last': index === rows.length - 1 }"
						>
							<button
								type="button"
								class="ld-trace-row"
								:class="{ 'ld-trace-row--selected': row.request_id === current.request_id }"
								@click="select(row)"
							>
								<span class="ld-trace-row__model"
									><ModelName
										v-if="isModelRow(row)"
										:model="row.model"
										:truncate="true"
										:title="eventDisplayName(row)"
										:name="eventDisplayName(row)"
										:provider="row.custom_llm_provider"
										:size="12"
									/><template v-else
										><UiLucideIcon
											:name="isMcp(row) ? 'Wrench' : isAgent(row) ? 'Bot' : 'Sparkles'"
											:size="12"
										/><span>{{ eventDisplayName(row) }}</span></template
									></span
								><span class="ld-trace-row__metrics"
									><span>{{ duration(row) }}s</span
									><template v-if="row.spend"
										><span>·</span><span>{{ money(row.spend, 6, row) }}</span></template
									><template v-if="row.total_tokens"
										><span>·</span><span>{{ row.total_tokens.toLocaleString() }} tok</span></template
									></span
								>
							</button>
						</div>
					</div>
				</div>
			</aside>
			<div class="ld-main">
				<LogDetailsHeaderComponent
					:log="details.enriched.value ?? current"
					:in-progress="details.inProgress.value"
					:position="props.position"
					@close="emit('close')"
					@previous="step(-1)"
					@next="step(1)"
					@refresh="refresh"
				/><UiAlert v-if="sessionMode && sessionError" type="warning" :title="t('Failed to load the full Session')"
					>{{ t("Only a single request is shown for now.") }}{{ sessionError
					}}<template #action
						><UiButton size="small" :loading="sessionLoading" @click="refreshSession">{{ t("Retry") }}</UiButton></template
					></UiAlert
				>
				<UiAlert v-if="details.state.error" type="error" :title="t('Failed to load log details')" class="ld-detail-error"
					>{{ details.state.error
					}}<template #action
						><UiButton size="small" :loading="details.state.refreshing" @click="refresh">{{ t("Retry") }}</UiButton></template
					></UiAlert
				>
				<div class="ld-main__scroll ui-safe-scroll-end">
					<LogDetailContentComponent
						:log="details.enriched.value"
						:in-progress="details.inProgress.value"
						:loading="details.state.loading"
						:upstream-logs-enabled="upstreamLogsEnabled"
						@open-settings="emit('open-settings')"
					/>
				</div>
			</div>
		</div>
		<SessionSimulationDrawerComponent
			v-if="sessionGroup"
			:open="simulationOpen"
			:session-group="sessionGroup"
			:team-id="teamId"
			@close="simulationOpen = false"
			@open-log="openTimelineLog"
	/></UiDrawer>
</template>
