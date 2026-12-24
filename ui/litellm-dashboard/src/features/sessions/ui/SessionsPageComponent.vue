<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, shallowRef, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { t, locale } from "../../platform/i18n/Locale";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import { currentUiBase, requestLogHref } from "../../logs/logic/LogNavigationLogic";
import { dashboardHref } from "../../application/logic/NavigationLogic";
import { createSessionsListStore } from "../stores/SessionsListStore";
import { readSessionsLocation, sessionsQuery, sessionsUrl } from "../logic/SessionsLocation";
import { SESSION_SIZES, type SessionDetail, type SessionFilters, type SessionRow, type SessionsLocation } from "../support/SessionsModels";
import SessionsFilters from "./SessionsFiltersComponent.vue";
import SessionsTable from "./SessionsTableComponent.vue";

const SessionDetailPanel = defineAsyncComponent(() => import("./SessionDetailComponent.vue"));
const router = useRouter(),
	route = useRoute();
const store = createSessionsListStore();
const { state } = store;
const read = () => readSessionsLocation(new URL(route.fullPath, window.location.origin).searchParams);
const location = shallowRef(read());
const detail = computed(() => location.value.detail);
const currentRow = computed(() =>
	state.page?.data.find((row) => row.session_group_type === detail.value?.group.type && row.session_group_id === detail.value.group.id),
);
const updated = computed(() => (state.updatedAt ? new Date(state.updatedAt).toLocaleTimeString(locale.value, { hour12: false }) : ""));
const sizes = SESSION_SIZES.map((value) => ({ value, label: String(value) }));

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
	navigate({ filters, limit: location.value.limit }, []);
}
function resize(size: number) {
	navigate({ filters: location.value.filters, limit: size }, []);
}
function next() {
	const cursor = state.page?.next_cursor;
	if (cursor) navigate({ ...location.value, cursor }, [...trail.value, location.value.cursor ?? ""]);
}
function previous() {
	navigate({ ...location.value, cursor: trail.value.at(-1) || undefined }, trail.value.slice(0, -1));
}
function select(row: SessionRow) {
	navigate(
		{ ...location.value, detail: { group: { type: row.session_group_type, id: row.session_group_id }, tab: "conversation" } },
		trail.value,
		true,
	);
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
onBeforeUnmount(store.dispose);
</script>
<template>
	<section class="ui-page-stack ui-page-stack--compact sessions-page">
		<UiPageHeader :title="t('Sessions')">
			<template #actions>
				<span v-if="updated" class="sessions-updated">{{ t("Updated at {time}", { time: updated }) }}</span>
				<span class="sessions-live"
					><UiSwitch size="small" :model-value="state.live" :label="t('Live updates')" @update:model-value="store.toggleLive" />{{
						state.live && !state.connected ? t("Reconnecting") : t("Live updates")
					}}</span
				>
				<UiButton :loading="state.loading" @click="store.refresh"
					><template #icon><UiLucideIcon name="RotateCcw" :size="15" /></template>{{ t("Refresh") }}</UiButton
				>
			</template>
		</UiPageHeader>
		<SessionsFilters :filters="location.filters" @change="filter" />
		<UiAlert
			v-if="state.failed"
			type="error"
			:title="state.page ? t('Refresh failed; showing the previous result.') : t('Could not load sessions')"
		>
			<template #action
				><UiButton size="small" :loading="state.loading" @click="store.refresh">{{ t("Retry") }}</UiButton></template
			>
		</UiAlert>
		<UiAlert v-if="state.page?.indexing" type="info">{{ t("Loading session history. Only indexed sessions are shown.") }}</UiAlert>
		<SessionsTable
			v-if="state.page || !state.failed"
			:rows="state.page?.data ?? []"
			:loading="!state.page && state.loading"
			:selected="detail?.group"
			@select="select"
		/>
		<nav v-if="state.page || location.cursor" class="sessions-pagination" :aria-label="t('Pagination')">
			<span role="status">{{ t("{count} sessions on this page", { count: state.page?.data.length ?? 0 }) }}</span>
			<div v-if="location.cursor || state.page?.next_cursor" class="sessions-pages">
				<UiButton v-if="trail.length > 1" size="small" :disabled="state.loading" @click="resize(location.limit)">{{
					t("First page")
				}}</UiButton>
				<UiButton size="small" :disabled="state.loading || !location.cursor" @click="previous"
					><template #icon><UiLucideIcon name="ArrowLeft" :size="14" /></template
					>{{ location.cursor && !trail.length ? t("First page") : t("Previous") }}</UiButton
				>
				<UiButton size="small" :disabled="state.loading || !state.page?.next_cursor" @click="next"
					>{{ t("Next") }} <UiLucideIcon name="ArrowRight" :size="14"
				/></UiButton>
			</div>
			<label
				>{{ t("Per page")
				}}<UiSelect
					:aria-label="t('Per page')"
					size="small"
					class="sessions-size"
					:options="sizes"
					:model-value="location.limit"
					@change="(value) => resize(Number(value))"
			/></label>
		</nav>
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
	</section>
</template>
<style scoped>
.sessions-page {
	min-width: 0;
}
.sessions-page :deep(.ui-page-header) {
	align-items: center;
}
.sessions-live,
.sessions-pagination,
.sessions-pagination label,
.sessions-pages {
	display: flex;
	align-items: center;
	gap: 8px;
}
.sessions-live,
.sessions-pagination,
.sessions-updated {
	font-size: 12px;
	color: var(--ui-text-muted);
}
.sessions-live {
	font-weight: 500;
	color: var(--ui-text-secondary);
	margin-inline: 4px;
}
.sessions-pagination {
	justify-content: flex-end;
	flex-wrap: wrap;
	gap: 12px;
}
.sessions-pagination :deep(.sessions-size) {
	width: 76px;
}
.sessions-pagination label {
	white-space: nowrap;
}
@media (max-width: 640px) {
	.sessions-page :deep(.ui-page-header__actions) {
		justify-content: space-between;
	}
	.sessions-pagination {
		justify-content: space-between;
	}
	.sessions-pages {
		order: 3;
		width: 100%;
		justify-content: end;
	}
	.sessions-updated {
		display: none;
	}
}
</style>
