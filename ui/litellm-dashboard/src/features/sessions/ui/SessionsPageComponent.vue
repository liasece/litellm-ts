<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, shallowRef, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { t } from "../../platform/i18n/Locale";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import LogsListHeadingComponent from "../../logs/ui/LogsListHeadingComponent.vue";
import LogsListCardComponent from "../../logs/ui/LogsListCardComponent.vue";
import SessionsPaginationComponent from "./SessionsPaginationComponent.vue";
import SessionsColumnsDialogComponent from "./SessionsColumnsDialogComponent.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import type { UiTableSort } from "../../platform/support/UiTypes";
import type { UiTableActiveFilter } from "../../platform/support/UiTableFilterModels";
import { applySessionFilters, sessionFilterError } from "../logic/SessionFilters";
import { sessionColumns } from "../logic/SessionColumns";
import { createSessionOptionsStore } from "../stores/SessionOptionsStore";
import { currentUiBase, requestLogHref } from "../../logs/logic/LogNavigationLogic";
import { dashboardHref } from "../../application/logic/NavigationLogic";
import { createSessionsListStore } from "../stores/SessionsListStore";
import { readSessionsLocation, sessionsQuery, sessionsUrl } from "../logic/SessionsLocation";
import {
	SESSION_SORTS,
	type SessionDetailTab,
	type SessionDetail,
	type SessionFilters,
	type SessionRow,
	type SessionsLocation,
} from "../support/SessionsModels";
import SessionsFilters from "./SessionsFiltersComponent.vue";
import SessionsTable from "./SessionsTableComponent.vue";

const SessionDetailPanel = defineAsyncComponent(() => import("./SessionDetailComponent.vue"));
const router = useRouter(),
	route = useRoute();
const store = createSessionsListStore();
const { state } = store;
const read = () => readSessionsLocation(new URL(route.fullPath, window.location.origin).searchParams);
const location = shallowRef(read());
const options = createSessionOptionsStore();
watch(
	() => location.value.filters.team_id,
	(team) => void options.load(team),
	{ immediate: true },
);
const columns = computed(() => sessionColumns(options.state.options));
const storageKey = "litellm.sessions.hidden-columns";
function savedColumns(): string[] {
	try {
		const raw: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
		return Array.isArray(raw)
			? raw.filter((v): v is string => typeof v === "string" && v !== "session" && columns.value.some((c) => c.key === v))
			: [];
	} catch {
		return [];
	}
}
const settingsOpen = shallowRef(false);
const hidden = shallowRef(savedColumns());
const activeOnPage = computed(() => state.page?.data.filter((row) => row.active_count > 0).length ?? 0);
const visible = computed(() => columns.value.filter((c) => !hidden.value.includes(c.key)));
function saveColumns(keys: string[]) {
	settingsOpen.value = false;
	hidden.value = keys;
	try {
		localStorage.setItem(storageKey, JSON.stringify(keys));
	} catch {
		/* 隐私模式下保留本次视图。 */
	}
}
const warning = shallowRef("");
const search = shallowRef("");
let pending: ReturnType<typeof setTimeout> | undefined;
watch(
	() => location.value.filters.q,
	(q) => {
		clearTimeout(pending);
		pending = undefined;
		search.value = q ?? "";
	},
	{ immediate: true },
);
function queryEntry(): UiTableActiveFilter {
	return { key: "q", label: t("Session ID"), value: search.value.trim(), text: search.value, match: "fuzzy" };
}
function find() {
	clearTimeout(pending);
	pending = undefined;
	apply([queryEntry()]);
}
function searchChanged(v: string | number | null) {
	search.value = String(v ?? "");
	clearTimeout(pending);
	pending = setTimeout(find, 350);
}
function apply(entries: readonly UiTableActiveFilter[]) {
	const error = sessionFilterError(entries);
	if (error) {
		warning.value = error;
		return;
	}
	filter(applySessionFilters(location.value.filters, entries));
}
function sort({ key, order }: UiTableSort) {
	const sort = SESSION_SORTS.find((k) => k === key);
	navigate({ ...location.value, cursor: undefined, sort: order ? sort : undefined, order: order ?? undefined }, []);
}
function reload() {
	void options.load(location.value.filters.team_id);
	void store.refresh();
}
const detail = computed(() => location.value.detail);
const currentRow = computed(() =>
	state.page?.data.find((row) => row.session_group_type === detail.value?.group.type && row.session_group_id === detail.value.group.id),
);

// 服务端使用游标，没有总页数。只将当前游标写入链接，返回栈跟随当前浏览器历史项。
function readTrail(): string[] {
	const cursors: unknown = window.history.state?.sessionCursors;
	return Array.isArray(cursors) && cursors.every((cursor) => typeof cursor === "string") ? cursors : [];
}
const trail = shallowRef(readTrail());
function navigate(next: SessionsLocation, cursors = trail.value, open = false) {
	location.value = next;
	trail.value = cursors;
	const target = {
		path: dashboardHref("sessions", currentUiBase()),
		query: sessionsUrl(next),
		state: { sessionCursors: cursors, sessionFromList: open || Boolean(window.history.state?.sessionFromList && next.detail) },
	};
	if (open) void router.push(target);
	else void router.replace(target);
}
function filter(filters: SessionFilters) {
	// 在搜索框防抖期间提交其他筛选也要带上当前输入。清空全部及显式删除 ID 则以新条件为准。
	if (pending && Object.keys(filters).length && location.value.filters.q === filters.q) {
		const entries = [queryEntry()];
		const error = sessionFilterError(entries);
		if (error) {
			warning.value = error;
			return;
		}
		filters = applySessionFilters(filters, entries);
	}
	clearTimeout(pending);
	pending = undefined;
	warning.value = "";
	search.value = filters.q ?? "";
	navigate({ ...location.value, filters, cursor: undefined }, []);
}
function resize(size: number) {
	navigate({ ...location.value, limit: size, cursor: undefined }, []);
}
function next() {
	const cursor = state.page?.next_cursor;
	if (cursor) navigate({ ...location.value, cursor }, [...trail.value, location.value.cursor ?? ""]);
}
function previous() {
	navigate({ ...location.value, cursor: trail.value.at(-1) || undefined }, trail.value.slice(0, -1));
}
function select(row: SessionRow, tab: SessionDetailTab = "conversation") {
	navigate({ ...location.value, detail: { group: { type: row.session_group_type, id: row.session_group_id }, tab } }, trail.value, true);
}
function editDetail(patch: Partial<SessionDetail>) {
	if (detail.value) navigate({ ...location.value, detail: { ...detail.value, ...patch } });
}
function close() {
	if (window.history.state?.sessionFromList) router.back();
	else navigate({ ...location.value, detail: undefined });
}
function showLog(id: string) {
	void router.push(requestLogHref(id, currentUiBase()));
}
watch(
	() => route.fullPath,
	() => {
		location.value = read();
		trail.value = readTrail();
	},
);
watch(
	() => sessionsQuery(location.value).toString(),
	(query) => store.select(query),
	{ immediate: true },
);
onMounted(store.start);
onBeforeUnmount(() => {
	clearTimeout(pending);
	options.dispose();
	store.dispose();
});
</script>
<template>
	<div class="logs-page">
		<UiTabs appearance="tremor" model-value="sessions" :items="[{ key: 'sessions', label: t('Sessions') }]">
			<template #extra>
				<LogsListHeadingComponent
					:search="search"
					:label="t('Filter session ID')"
					:settings-label="t('Visible columns')"
					:count="state.page ? activeOnPage : undefined"
					:count-description="t('{count} active sessions on this page', { count: activeOnPage })"
					@search="searchChanged"
					@submit="find"
					@settings="settingsOpen = true"
				/>
			</template>
			<UiAlert class="logs-error" v-if="warning" type="warning" :title="warning" />
			<UiAlert class="logs-error" v-if="options.state.failed" type="warning" :title="t('Could not load filter options')"
				><template #action
					><UiButton size="small" @click="options.load(location.filters.team_id)">{{ t("Retry") }}</UiButton></template
				></UiAlert
			>
			<UiAlert
				class="logs-error"
				v-if="state.failed"
				type="error"
				:title="state.page ? t('Refresh failed; showing the previous result.') : t('Could not load sessions')"
			>
				<template #action
					><UiButton size="small" :loading="state.loading" @click="store.refresh">{{ t("Retry") }}</UiButton></template
				>
			</UiAlert>
			<UiAlert class="logs-error" v-if="state.page?.indexing" type="info">{{
				t("Loading session history. Only indexed sessions are shown.")
			}}</UiAlert>
			<LogsListCardComponent
				><template #toolbar>
					<SessionsFilters
						:filters="location.filters"
						:interval="state.intervalMs"
						:live="state.live"
						:connected="state.connected"
						:loading="state.loading"
						@change="filter"
						@interval="store.setIntervalMs"
						@refresh="reload"
						@live="store.toggleLive"
					/> </template
				><SessionsTable
					:columns="visible"
					:location="location"
					@apply="apply"
					@filter="filter"
					@sort="sort"
					:rows="state.page?.data ?? []"
					:loading="!state.page && state.loading"
					@select="select"
				/>
				<template #pagination>
					<SessionsPaginationComponent
						:count="state.page?.data.length ?? 0"
						:has-previous="!!location.cursor"
						:has-next="!!state.page?.next_cursor"
						:depth="trail.length"
						:unknown-page="!!location.cursor && trail[0] !== ''"
						:page-size="location.limit"
						:loading="state.loading"
						@previous="previous"
						@next="next"
						@first="resize(location.limit)"
						@size="resize"
					/>
				</template>
			</LogsListCardComponent>
		</UiTabs>
		<SessionsColumnsDialogComponent
			v-if="settingsOpen"
			:columns="columns"
			:hidden="hidden"
			@close="settingsOpen = false"
			@save="saveColumns"
		/>
		<SessionDetailPanel
			v-if="detail"
			open
			:session-group="detail.group"
			:team-id="location.filters.team_id"
			:row="currentRow"
			:branch-id="detail.branchId"
			:tab="detail.tab"
			:revision="state.revision"
			@close="close"
			@update:branch-id="(branchId) => editDetail({ branchId })"
			@update:tab="(tab) => editDetail({ tab })"
			@open-log="showLog"
		/>
	</div>
</template>
