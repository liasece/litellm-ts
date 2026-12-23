<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch, type Component } from "vue";
import { useRoute } from "vue-router";
import { requestJson } from "../../platform/api/HttpApiClient";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import type { UiTableActiveFilter, UiTableFilterChoice, UiTableFilterField } from "../../platform/ui/UiTableFilterModels";
import { createLogsListStore } from "../stores/LogsListStore";
import { createLogsSettingsStore } from "../stores/LogsSettingsStore";
import { FILTER_KEYS, type LogFilterState, type ScalarFilterKey } from "../logic/LogsFilterLogic";
import { navigableSessionGroup } from "../logic/LogsIdentityLogic";
import { filteredLogPosition } from "../logic/LogNavigationLogic";
import { endUserChoices, endUserChoicesQuery } from "../logic/LogsFilterChoicesLogic";
import { utcApiDate } from "../logic/LogsDateLogic";
import { formatTimeRangeText } from "../logic/LogsTimeRangeLogic";
import { ALL_TIME_INTERVAL, ERROR_CODE_OPTIONS } from "../support/LogsConstants";
import type { LogEntry, SessionGroupRef } from "../support/LogsModels";
import { fetchChoicePage } from "../../selectors/api/PaginatedChoiceApi";
import LogsToolbarComponent from "./LogsToolbarComponent.vue";
import LogsPaginationComponent from "./LogsPaginationComponent.vue";
import LogsTableComponent from "./LogsTableComponent.vue";
import LogsProviderWarningsComponent from "./LogsProviderWarningsComponent.vue";
import LogsInProgressBadgeComponent from "./LogsInProgressBadgeComponent.vue";
import LogsSettingsDialogComponent from "./LogsSettingsDialogComponent.vue";
import KeyDetailDrawerComponent from "../../virtual-keys/ui/KeyDetailDrawerComponent.vue";
import { keyInfo } from "../../virtual-keys/api/VirtualKeysApi";
import notificationManager from "../../notifications/logic/NotificationManager";
import type { VirtualKey } from "../../virtual-keys/support/VirtualKeyModels";
import "./LogsStyles.css";
const auth = useAuthenticationStore(),
	application = useApplicationStore(),
	route = useRoute();
const list = createLogsListStore({
	scope: () => ({ userId: auth.state.session?.user_id || "", role: auth.userRole.value }),
	search: window.location.search,
	writeUrl: (params) => {
		const search = params.toString(),
			url = window.location.pathname + (search ? "?" + search : "") + window.location.hash;
		if (url !== window.location.pathname + window.location.search + window.location.hash)
			window.history.replaceState(window.history.state, "", url);
	},
});
const settings = createLogsSettingsStore();
const selectedLog = ref<LogEntry | null>(null),
	selectedSession = ref<SessionGroupRef | null>(null),
	drawerOpen = ref(false),
	simulation = ref<SessionGroupRef | null>(null);
/**
 * 当前详情在本次筛选结果中的序号。
 * 服务端分页只给出当前页，序号按「已过页数 × 每页条数 + 页内位置」换算；
 * 深链接打开不在当前页的请求时没有位置，隐藏而不是猜一个序号。
 */
const selectedPosition = computed(() => {
	const requestId = selectedLog.value?.request_id ?? "";
	return filteredLogPosition(list.page.value.data, requestId, list.state.currentPage, list.state.pageSize, list.page.value.total);
});
const auxiliary = import.meta.glob("./auxiliary/*Component.vue") as Record<string, () => Promise<{ default: Component }>>;
const detailFiles = import.meta.glob("./details/*Component.vue") as Record<string, () => Promise<{ default: Component }>>;
const details = detailFiles["./details/LogDetailsDrawerComponent.vue"]
	? defineAsyncComponent(detailFiles["./details/LogDetailsDrawerComponent.vue"])
	: null;
// The session drawer lives in details/session, which the details glob above does not match.
const simulationDrawer = defineAsyncComponent(() => import("./details/session/SessionSimulationDrawerComponent.vue"));
const auxiliaryComponents = Object.fromEntries(Object.entries(auxiliary).map(([name, load]) => [name, defineAsyncComponent(load)]));
const auxiliaryTabs = [
	{ key: "deleted-keys", file: "DeletedKeysComponent" },
	{ key: "deleted-teams", file: "DeletedTeamsComponent" },
];
const selectedKeyInfo = ref<VirtualKey | null>(null),
	selectedKeyHash = ref<string | null>(null),
	keyDrawerOpen = ref(false);
let keyGeneration = 0;
async function openKey(hash: string) {
	const current = ++keyGeneration;
	selectedKeyHash.value = hash;
	try {
		const info = await keyInfo(hash);
		if (current === keyGeneration) {
			selectedKeyInfo.value = info;
			keyDrawerOpen.value = true;
		}
	} catch (error: unknown) {
		if (current === keyGeneration) notificationManager.error(error instanceof Error ? error.message : t("Failed to load key"));
	}
}
function closeKey() {
	keyGeneration++;
	selectedKeyHash.value = null;
	selectedKeyInfo.value = null;
	keyDrawerOpen.value = false;
}
const STATUS_FILTER_OPTIONS: readonly UiTableFilterChoice[] = [
	{
		get label() {
			return t("In Progress");
		},
		value: "in_progress",
	},
	{
		get label() {
			return t("Queued");
		},
		value: "queued",
	},
	{
		get label() {
			return t("Success");
		},
		value: "success",
	},
	{
		get label() {
			return t("Failure");
		},
		value: "failure",
	},
	{
		get label() {
			return t("Aborted");
		},
		value: "aborted",
	},
];
const filterTexts = ref<Record<string, string>>({});
/** Model 多选 chip 的展示文本：部署 ID → 候选项标签；URL 恢复时没有标签，回退到 ID。 */
const modelFilterTexts = ref<Record<string, string>>({});

function statusLabel(value: string): string {
	return STATUS_FILTER_OPTIONS.find((option) => option.value === value)?.label ?? value;
}
function teamLabel(id: string): string {
	const team = application.state.teams.find((item) => item.team_id === id);
	return team?.team_alias || id;
}
function teamChoices(term: string): UiTableFilterChoice[] {
	const query = term.trim().toLowerCase();
	return application.state.teams.flatMap((team) => {
		const alias = typeof team.team_alias === "string" ? team.team_alias : "";
		if (query && !team.team_id.toLowerCase().includes(query) && !alias.toLowerCase().includes(query)) return [];
		return [{ value: team.team_id, label: alias || team.team_id, description: alias ? team.team_id : undefined }];
	});
}
async function modelChoices(term: string): Promise<UiTableFilterChoice[]> {
	const page = await fetchChoicePage("model", 1, 50, term);
	return page.options.map((option) => ({
		value: option.value,
		label: option.label,
		// 部署 ID 用于推断供应方图标；候选项与 chip 都靠它显示模型图标。
		iconModel: option.modelName || option.value,
	}));
}
async function keyAliasChoices(term: string): Promise<UiTableFilterChoice[]> {
	const page = await fetchChoicePage("key-alias", 1, 50, term);
	return page.options.map((option) => ({ value: option.value, label: option.label }));
}
async function customerChoices(term: string): Promise<UiTableFilterChoice[]> {
	return endUserChoices(await requestJson(endUserChoicesQuery(term)));
}
const filterFields = computed<Record<string, readonly UiTableFilterField[]>>(() => ({
	status: [
		{ key: FILTER_KEYS.STATUS, label: t("Status"), control: { kind: "select", options: STATUS_FILTER_OPTIONS } },
		{
			key: FILTER_KEYS.ERROR_CODE,
			label: t("Error Code"),
			control: { kind: "select", searchable: true, creatable: true, options: ERROR_CODE_OPTIONS },
			// 错误码/错误信息只对没成功的请求有意义；仅在失败/中断状态下展示。
			visibleWhen: { key: FILTER_KEYS.STATUS, values: ["failure", "aborted"] },
		},
		{
			key: FILTER_KEYS.ERROR_MESSAGE,
			label: t("Error Message"),
			control: { kind: "text", placeholder: t("Filter error message") },
			visibleWhen: { key: FILTER_KEYS.STATUS, values: ["failure", "aborted"] },
		},
	],
	team_name: [
		{
			key: FILTER_KEYS.TEAM_ID,
			label: t("Team ID"),
			control: {
				kind: "remote",
				placeholder: t("Search teams…"),
				initialOptions: teamChoices(""),
				search: async (term) => teamChoices(term),
			},
		},
	],
	key_hash: [{ key: FILTER_KEYS.KEY_HASH, label: t("Key Hash"), control: { kind: "text", placeholder: t("Filter key hash") } }],
	key_name: [
		{
			key: FILTER_KEYS.KEY_ALIAS,
			label: t("Key Alias"),
			control: { kind: "remote", placeholder: t("Search key aliases…"), search: keyAliasChoices },
		},
	],
	model: [
		{
			key: FILTER_KEYS.MODEL,
			label: t("Model"),
			control: { kind: "remote", placeholder: t("Search models…"), search: modelChoices, multiple: true },
		},
	],
	request_id: [{ key: FILTER_KEYS.REQUEST_ID, label: t("Request ID"), control: { kind: "text", placeholder: t("Filter request ID") } }],
	session_id: [{ key: FILTER_KEYS.SESSION_ID, label: t("Session ID"), control: { kind: "text", placeholder: t("Filter session ID") } }],
	user: [{ key: FILTER_KEYS.USER_ID, label: t("User ID"), control: { kind: "text", placeholder: t("Filter user ID") } }],
	end_user: [
		{
			key: FILTER_KEYS.END_USER,
			label: t("End User"),
			control: { kind: "remote", placeholder: t("Search end users…"), search: customerChoices },
		},
	],
}));
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const filters = list.state.filters;
	const entries: UiTableActiveFilter[] = [];
	// Time 范围不是标量字段，但同样以 chip 展示当前生效条件；All Time 时没有这条。
	const time = {
		startTime: list.state.startTime,
		endTime: list.state.endTime,
		startUnbounded: list.state.startUnbounded,
		endUnbounded: list.state.endUnbounded,
		preset: list.state.isCustomDate ? null : list.state.selectedTimeInterval,
	};
	if (!(time.startUnbounded && time.endUnbounded)) {
		const text = formatTimeRangeText(time);
		entries.push({ key: "startTime", label: t("Time"), value: text, text, match: "exact" });
	}
	const add = (key: ScalarFilterKey, label: string, text?: string, match: "fuzzy" | "exact" = "exact") => {
		const value = filters[key];
		if (!value) return;
		entries.push({
			key,
			label,
			value,
			text: text || filterTexts.value[key] || value,
			match,
		});
	};
	add(FILTER_KEYS.STATUS, t("Status"), statusLabel(filters[FILTER_KEYS.STATUS]));
	add(FILTER_KEYS.ERROR_CODE, t("Error Code"));
	add(FILTER_KEYS.ERROR_MESSAGE, t("Error Message"), undefined, "fuzzy");
	add(FILTER_KEYS.TEAM_ID, t("Team ID"), teamLabel(filters[FILTER_KEYS.TEAM_ID]));
	add(FILTER_KEYS.KEY_HASH, t("Key Hash"), undefined, "fuzzy");
	add(FILTER_KEYS.KEY_ALIAS, t("Key Alias"), undefined, "fuzzy");
	add(FILTER_KEYS.REQUEST_ID, t("Request ID"), undefined, "fuzzy");
	add(FILTER_KEYS.SESSION_ID, t("Session ID"), undefined, "fuzzy");
	add(FILTER_KEYS.USER_ID, t("User ID"), undefined, "fuzzy");
	add(FILTER_KEYS.END_USER, t("End User"));
	// Model 多选：每个部署 ID 一条 chip，可单独移除；图标按 ID 推断供应方。
	for (const model of filters[FILTER_KEYS.MODEL]) {
		if (!model) continue;
		entries.push({
			key: FILTER_KEYS.MODEL,
			label: t("Model"),
			value: model,
			text: modelFilterTexts.value[model] || model,
			match: "exact",
			iconModel: model,
		});
	}
	return entries;
});
function applyLogFilters(entries: readonly UiTableActiveFilter[]): void {
	const next: Partial<LogFilterState> = {};
	const models: string[] = [];
	for (const entry of entries) {
		if (entry.key === "startTime") continue;
		if (entry.key === FILTER_KEYS.MODEL) {
			if (entry.value) {
				models.push(entry.value);
				modelFilterTexts.value[entry.value] = entry.text || entry.value;
			}
			continue;
		}
		next[entry.key as ScalarFilterKey] = entry.value;
		if (entry.value) filterTexts.value[entry.key] = entry.text || entry.value;
		else delete filterTexts.value[entry.key];
	}
	next[FILTER_KEYS.MODEL] = models;
	list.applyFilters(next);
}
function searchRequest(value: string | number | null) {
	const requestId = String(value ?? "").trim();
	if (list.state.filters[FILTER_KEYS.REQUEST_ID] === requestId) return;
	delete filterTexts.value[FILTER_KEYS.REQUEST_ID];
	list.applyFilters({ [FILTER_KEYS.REQUEST_ID]: requestId });
}
function removeLogFilter(key: string, value?: string): void {
	if (key === "startTime") {
		list.selectInterval(ALL_TIME_INTERVAL.value, ALL_TIME_INTERVAL.unit);
		return;
	}
	if (key === FILTER_KEYS.MODEL) {
		// 多选字段：只移除被点的那一个值；不带 value 时清空全部。
		const remaining = value ? list.state.filters[FILTER_KEYS.MODEL].filter((model) => model !== value) : [];
		if (value) delete modelFilterTexts.value[value];
		list.applyFilters({ [FILTER_KEYS.MODEL]: remaining });
		return;
	}
	delete filterTexts.value[key];
	const cleared: Partial<Record<ScalarFilterKey, string>> = { [key as ScalarFilterKey]: "" };
	list.applyFilters(cleared);
}
function clearLogFilters(): void {
	filterTexts.value = {};
	modelFilterTexts.value = {};
	list.clearFilters();
	// “Clear all” 也清除时间范围；否则 chip 消失后列表仍被旧时间窗约束。
	list.selectInterval(ALL_TIME_INTERVAL.value, ALL_TIME_INTERVAL.unit);
}
/** 工具栏的 Failures only 只是 Status 筛选的快捷入口，写回同一份筛选状态。 */
function setStatusFilter(value: string): void {
	filterTexts.value[FILTER_KEYS.STATUS] = value ? statusLabel(value) : "";
	if (!value) delete filterTexts.value[FILTER_KEYS.STATUS];
	list.applyFilters({ [FILTER_KEYS.STATUS]: value });
}
function openLog(log: LogEntry, writeUrl = true) {
	selectedLog.value = log;
	selectedSession.value = navigableSessionGroup(log);
	drawerOpen.value = true;
	if (writeUrl) list.setSelectedRequestId(log.request_id);
}
function selectLog(log: LogEntry) {
	openLog(log);
}
function closeDrawer() {
	drawerOpen.value = false;
	selectedSession.value = null;
	list.setSelectedRequestId("");
}

let selectedLookupId = "",
	selectedLookupEpoch = 0;
/**
 * 从 URL 恢复选中日志。列表当前页能找到时直接打开；找不到时按 request_id 精确回查一次，
 * 这样即使深链接指向旧分页或默认首页之外，刷新后仍能恢复抽屉。
 */
async function restoreSelectedLog(): Promise<void> {
	const requestId = list.state.selectedRequestId;
	if (!requestId) {
		selectedLookupId = "";
		selectedLookupEpoch++;
		if (drawerOpen.value) {
			drawerOpen.value = false;
			selectedSession.value = null;
		}
		return;
	}
	if (drawerOpen.value && selectedLog.value?.request_id === requestId) return;
	const row = list.page.value.data.find((log) => log.request_id === requestId);
	if (row) {
		selectedLookupId = "";
		openLog(row, false);
		return;
	}
	if (list.state.loading || selectedLookupId === requestId) return;
	selectedLookupId = requestId;
	const epoch = ++selectedLookupEpoch;
	try {
		const found = await list.findLog(requestId);
		if (epoch === selectedLookupEpoch && list.state.selectedRequestId === requestId && found) openLog(found, false);
	} catch {
		/* The URL stays selected; the next list refresh can retry. */
	} finally {
		if (epoch === selectedLookupEpoch) selectedLookupId = "";
	}
}
function selectSessionEvent(event: { request_id: string; timestamp: string; model?: string; status?: string }) {
	const group = simulation.value;
	if (!group) return;
	selectedLog.value = list.page.value.data.find((log) => log.request_id === event.request_id) ?? {
		request_id: event.request_id,
		startTime: event.timestamp,
		endTime: event.timestamp,
		model: event.model,
		status: event.status,
		call_type: "completion",
		spend: 0,
		total_tokens: 0,
		prompt_tokens: 0,
		completion_tokens: 0,
		metadata: event.status ? { status: event.status } : {},
		session_group_type: group.type,
		session_group_id: group.id,
	};
	selectedSession.value = group;
	simulation.value = null;
	drawerOpen.value = true;
	list.setSelectedRequestId(event.request_id);
}
function tab(value: string) {
	list.setTab(value === "request" ? "request logs" : value);
}
watch([() => list.state.selectedRequestId, () => list.page.value.data, () => list.state.loading], () => void restoreSelectedLog(), {
	immediate: true,
});
onMounted(() => {
	list.start();
	void settings.load();
});
onBeforeUnmount(() => {
	list.dispose();
	settings.dispose();
});
watch(
	() => route.fullPath,
	() => {
		list.restoreUrl(window.location.search);
	},
);
</script>
<template>
	<div class="logs-page">
		<UiTabs
			appearance="tremor"
			:model-value="list.state.activeTab === 'request logs' ? 'request' : list.state.activeTab"
			:items="[
				{ key: 'request', label: t('Request Logs') },
				{ key: 'deleted-keys', label: t('Deleted Keys') },
				{ key: 'deleted-teams', label: t('Deleted Teams') },
			]"
			@update:model-value="tab"
		>
			<template #extra>
				<div v-if="list.state.activeTab === 'request logs'" class="logs-heading">
					<UiInput
						type="search"
						class="logs-lookup"
						autocomplete="off"
						clearable
						:placeholder="t('Filter request ID')"
						:aria-label="t('Filter request ID')"
						:model-value="list.state.filters[FILTER_KEYS.REQUEST_ID]"
						@update:model-value="searchRequest"
					>
						<template #prefix><UiIcon name="SearchOutlined" /></template>
					</UiInput>
					<LogsInProgressBadgeComponent v-if="!list.state.loading" :count="list.inProgressCount.value" /><UiButton
						:title="t('Spend Logs Settings')"
						:aria-label="t('Spend Logs Settings')"
						@click="settings.show"
						><template #icon><UiIcon name="SettingOutlined" /></template
					></UiButton>
				</div>
			</template>
			<div :hidden="list.state.activeTab !== 'request logs'">
				<LogsProviderWarningsComponent :logs="list.page.value.data" />
				<div :hidden="!!selectedKeyInfo">
					<UiAlert
						v-if="list.state.error"
						type="error"
						:title="t('Failed to fetch logs')"
						class="logs-error"
						data-testid="logs-error"
					>
						{{ list.state.error }}
						<template #action>
							<UiButton size="small" :loading="list.state.fetching" @click="list.refresh()">{{ t("Retry") }}</UiButton>
						</template>
					</UiAlert>
					<div class="logs-card">
						<div class="logs-controls">
							<div class="logs-controls-row" data-testid="logs-controls-row">
								<div class="logs-controls-toolbar">
									<LogsToolbarComponent
										:live-tail-interval-ms="list.state.liveTailIntervalMs"
										:live-tail-enabled="list.state.liveTailEnabled"
										:live-tail-connected="list.state.connected"
										:fetching="list.state.fetching"
										:start-time="list.state.startTime"
										:end-time="list.state.endTime"
										:start-unbounded="list.state.startUnbounded"
										:end-unbounded="list.state.endUnbounded"
										:custom-date="list.state.isCustomDate"
										:selected-interval="list.state.selectedTimeInterval"
										:status-filter="list.state.filters[FILTER_KEYS.STATUS]"
										@live-enabled="list.setLiveEnabled"
										@live-interval="list.setLiveInterval"
										@status-filter="setStatusFilter"
										@time-range="list.setTimeRange"
										@refresh="list.refresh"
									/>
								</div>
							</div>
						</div>
						<LogsTableComponent
							:data="list.page.value.data"
							:loading="list.state.loading"
							:sort-by="list.state.sortBy"
							:sort-order="list.state.sortOrder"
							:visible-columns="settings.columns.value"
							:live="list.liveActive.value"
							:filter-fields="filterFields"
							:active-filters="activeFilters"
							:start-time="list.state.startTime"
							:end-time="list.state.endTime"
							:start-unbounded="list.state.startUnbounded"
							:end-unbounded="list.state.endUnbounded"
							:custom-date="list.state.isCustomDate"
							:selected-interval="list.state.selectedTimeInterval"
							:selected-request-id="list.state.selectedRequestId"
							:error="list.state.error"
							@time-range="list.setTimeRange"
							@sort="list.setSort"
							@select="selectLog"
							@key="openKey"
							@session="simulation = $event"
							@filter-change="applyLogFilters"
							@remove-filter="removeLogFilter"
							@clear-filters="clearLogFilters"
							@refresh="list.refresh"
						/>
						<div class="logs-pagination">
							<LogsPaginationComponent
								:current-page="list.state.currentPage"
								:page-size="list.state.pageSize"
								:total="list.page.value.total"
								:total-pages="list.page.value.total_pages"
								:loading="list.state.loading"
								@page="list.setPage"
								@size="list.setPageSize"
							/>
						</div>
					</div>
				</div>
				<KeyDetailDrawerComponent
					v-model:open="keyDrawerOpen"
					:key-data="selectedKeyInfo"
					:back-button-text="t('Back to Logs')"
					@close="closeKey"
					@updated="list.refresh()"
					@deleted="closeKey"
				/>
			</div>
			<div v-for="item in auxiliaryTabs" :key="item.key" :hidden="list.state.activeTab !== item.key">
				<component
					:is="auxiliaryComponents['./auxiliary/' + item.file + '.vue']"
					:is-active="list.state.activeTab !== 'request logs'"
				/>
			</div>
		</UiTabs>
		<LogsSettingsDialogComponent :store="settings" />
		<component
			:is="details"
			v-if="details"
			:open="drawerOpen"
			:log="selectedLog"
			:session-group="selectedSession"
			:all-logs="list.page.value.data"
			:navigate="list.navigateLog"
			:team-id="list.state.filters['Team ID'] || undefined"
			:start-time="list.state.startUnbounded ? undefined : utcApiDate(list.state.startTime)"
			:position="selectedPosition"
			:upstream-logs-enabled="settings.state.storeUpstream"
			@close="closeDrawer"
			@select="selectLog"
			@refresh="list.refresh"
			@open-settings="settings.show"
		/>
		<component
			:is="simulationDrawer"
			v-if="simulation"
			:key="simulation.type + '\0' + simulation.id"
			:open="true"
			:session-group="simulation"
			:team-id="list.state.filters['Team ID'] || undefined"
			@close="simulation = null"
			@open-log="selectSessionEvent"
		/>
	</div>
</template>
