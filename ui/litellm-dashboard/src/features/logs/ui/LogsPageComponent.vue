<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch, type Component } from "vue";
import { useRoute } from "vue-router";
import { requestJson } from "../../platform/api/HttpApiClient";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import type { UiTableActiveFilter, UiTableFilterChoice, UiTableFilterField } from "../../platform/ui/UiTableFilterModels";
import { createLogsListStore } from "../stores/LogsListStore";
import { createLogsSettingsStore } from "../stores/LogsSettingsStore";
import { FILTER_KEYS, type LogFilterState } from "../logic/LogsFilterLogic";
import { navigableSessionGroup } from "../logic/LogsIdentityLogic";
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
		if (current === keyGeneration) notificationManager.error(error instanceof Error ? error.message : "Failed to load key");
	}
}
function closeKey() {
	keyGeneration++;
	selectedKeyHash.value = null;
	selectedKeyInfo.value = null;
	keyDrawerOpen.value = false;
}
const STATUS_FILTER_OPTIONS: readonly UiTableFilterChoice[] = [
	{ label: "In Progress", value: "in_progress" },
	{ label: "Success", value: "success" },
	{ label: "Failure", value: "failure" },
	{ label: "Aborted", value: "aborted" },
];
const filterTexts = ref<Record<string, string>>({});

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
	return page.options.map((option) => ({ value: option.value, label: option.label }));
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
		{ key: FILTER_KEYS.STATUS, label: "Status", control: { kind: "select", options: STATUS_FILTER_OPTIONS } },
		{
			key: FILTER_KEYS.ERROR_CODE,
			label: "Error Code",
			control: { kind: "select", searchable: true, creatable: true, options: ERROR_CODE_OPTIONS },
		},
		{ key: FILTER_KEYS.ERROR_MESSAGE, label: "Error Message", control: { kind: "text", placeholder: "Filter error message" } },
	],
	team_name: [
		{
			key: FILTER_KEYS.TEAM_ID,
			label: "Team ID",
			control: {
				kind: "remote",
				placeholder: "Search teams…",
				initialOptions: teamChoices(""),
				search: async (term) => teamChoices(term),
			},
		},
	],
	key_hash: [{ key: FILTER_KEYS.KEY_HASH, label: "Key Hash", control: { kind: "text", placeholder: "Filter key hash" } }],
	key_name: [
		{
			key: FILTER_KEYS.KEY_ALIAS,
			label: "Key Alias",
			control: { kind: "remote", placeholder: "Search key aliases…", search: keyAliasChoices },
		},
	],
	model: [
		{
			key: FILTER_KEYS.MODEL,
			label: "Model",
			control: { kind: "remote", placeholder: "Search models…", search: modelChoices },
		},
	],
	request_id: [{ key: FILTER_KEYS.REQUEST_ID, label: "Request ID", control: { kind: "text", placeholder: "Filter request ID" } }],
	session_id: [{ key: FILTER_KEYS.SESSION_ID, label: "Session ID", control: { kind: "text", placeholder: "Filter session ID" } }],
	user: [{ key: FILTER_KEYS.USER_ID, label: "User ID", control: { kind: "text", placeholder: "Filter user ID" } }],
	end_user: [
		{
			key: FILTER_KEYS.END_USER,
			label: "End User",
			control: { kind: "remote", placeholder: "Search end users…", search: customerChoices },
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
		entries.push({ key: "startTime", label: "Time", value: text, text, match: "exact" });
	}
	const add = (key: keyof LogFilterState, label: string, text?: string, match: "fuzzy" | "exact" = "exact") => {
		const value = filters[key];
		if (!value) return;
		entries.push({
			key,
			label,
			value,
			text: text || filterTexts.value[key] || value,
			match,
			...(key === FILTER_KEYS.MODEL ? { iconModel: value } : {}),
		});
	};
	add(FILTER_KEYS.STATUS, "Status", statusLabel(filters[FILTER_KEYS.STATUS]));
	add(FILTER_KEYS.ERROR_CODE, "Error Code");
	add(FILTER_KEYS.ERROR_MESSAGE, "Error Message", undefined, "fuzzy");
	add(FILTER_KEYS.TEAM_ID, "Team ID", teamLabel(filters[FILTER_KEYS.TEAM_ID]));
	add(FILTER_KEYS.KEY_HASH, "Key Hash", undefined, "fuzzy");
	add(FILTER_KEYS.KEY_ALIAS, "Key Alias", undefined, "fuzzy");
	add(FILTER_KEYS.MODEL, "Model");
	add(FILTER_KEYS.REQUEST_ID, "Request ID", undefined, "fuzzy");
	add(FILTER_KEYS.SESSION_ID, "Session ID", undefined, "fuzzy");
	add(FILTER_KEYS.USER_ID, "User ID", undefined, "fuzzy");
	add(FILTER_KEYS.END_USER, "End User");
	return entries;
});
function applyLogFilters(entries: readonly UiTableActiveFilter[]): void {
	const next: Partial<LogFilterState> = {};
	for (const entry of entries) {
		if (entry.key === "startTime") continue;
		next[entry.key as keyof LogFilterState] = entry.value;
		if (entry.value) filterTexts.value[entry.key] = entry.text || entry.value;
		else delete filterTexts.value[entry.key];
	}
	list.applyFilters(next);
}
function removeLogFilter(key: string): void {
	if (key === "startTime") {
		list.selectInterval(ALL_TIME_INTERVAL.value, ALL_TIME_INTERVAL.unit);
		return;
	}
	delete filterTexts.value[key];
	list.applyFilters({ [key]: "" } as Partial<LogFilterState>);
}
function clearLogFilters(): void {
	filterTexts.value = {};
	list.clearFilters();
	// “Clear all” 也清除时间范围；否则 chip 消失后列表仍被旧时间窗约束。
	list.selectInterval(ALL_TIME_INTERVAL.value, ALL_TIME_INTERVAL.unit);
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
				{ key: 'request', label: 'Request Logs' },
				{ key: 'deleted-keys', label: 'Deleted Keys' },
				{ key: 'deleted-teams', label: 'Deleted Teams' },
			]"
			@update:model-value="tab"
		>
			<div :hidden="list.state.activeTab !== 'request logs'">
				<div class="logs-heading">
					<div class="logs-heading-title">
						<h1>Request Logs</h1>
						<!-- 首次加载完成前不显示，避免把「还不知道」画成 0；之后每次刷新沿用最近一次结果。 -->
						<LogsInProgressBadgeComponent v-if="!list.state.loading" :count="list.inProgressCount.value" />
					</div>
					<UiButton title="Spend Logs Settings" aria-label="Spend Logs Settings" @click="settings.show"
						><template #icon><UiIcon name="SettingOutlined" /></template
					></UiButton>
				</div>
				<LogsProviderWarningsComponent :logs="list.page.value.data" />
				<div :hidden="!!selectedKeyInfo">
					<UiAlert v-if="list.state.error" type="error" style="margin-bottom: 16px">{{ list.state.error }}</UiAlert>
					<div class="logs-card">
						<div class="logs-controls">
							<div class="logs-controls-row" data-testid="logs-controls-row">
								<div class="logs-controls-toolbar">
									<LogsToolbarComponent
										:live-tail-interval-ms="list.state.liveTailIntervalMs"
										:live-tail-enabled="list.state.liveTailEnabled"
										:live-tail-connected="list.state.connected"
										:fetching="list.state.fetching"
										@live-enabled="list.setLiveEnabled"
										@live-interval="list.setLiveInterval"
										@refresh="list.refresh"
									/>
								</div>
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
							@time-range="list.setTimeRange"
							@sort="list.setSort"
							@select="selectLog"
							@key="openKey"
							@session="simulation = $event"
							@filter-change="applyLogFilters"
							@remove-filter="removeLogFilter"
							@clear-filters="clearLogFilters"
						/>
					</div>
				</div>
				<KeyDetailDrawerComponent
					v-model:open="keyDrawerOpen"
					:key-data="selectedKeyInfo"
					back-button-text="Back to Logs"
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
