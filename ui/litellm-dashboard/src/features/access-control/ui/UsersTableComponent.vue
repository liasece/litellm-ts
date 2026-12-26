<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import { DATE_RANGE_PRESETS, useTimeRangeFilter } from "../../platform/ui/useTimeRangeFilter";
import type { TimeRangeSelection } from "../../platform/logic/TimeRangeLogic";
import AccessHeroIconComponent from "./AccessHeroIconComponent.vue";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import type { UiTableColumn, UiTableSort } from "../../platform/support/UiTypes";
import type { AccessCatalog, AccessTeam, AccessUser } from "../support/AccessModels";
import { isTableRowInteractiveTarget } from "../../platform/logic/TableRowClick";
const props = withDefaults(
	defineProps<{
		rows: AccessUser[];
		canManage: boolean;
		loading: boolean;
		catalog: AccessCatalog;
		sortBy: string;
		sortOrder: "asc" | "desc";
		filterFields?: Partial<Record<string, readonly UiTableFilterField[]>>;
		activeFilters?: readonly UiTableActiveFilter[];
		/** 服务端分页表：时间条件交给接口，表格不再过滤当前页。 */
		serverFiltered?: boolean;
	}>(),
	{ filterFields: () => ({}), activeFilters: () => [], serverFiltered: false },
);
const emit = defineEmits<{
	open: [user: AccessUser, edit?: boolean];
	delete: [user: AccessUser];
	sort: [key: string, order: "asc" | "desc"];
	filterChange: [entries: readonly UiTableActiveFilter[]];
	removeFilter: [key: string];
	clearFilters: [];
	timeRange: [payload: { key: string; after: string; before: string } | null];
}>();
const money = useMoneyFormatter();
interface UserColumn {
	key: string;
	label: string;
	sortable?: boolean;
	width: number;
	sticky?: "right";
}
const columns: readonly UserColumn[] = [
	{
		key: "user_id",
		get label() {
			return t("User ID");
		},
		sortable: true,
		width: 170,
	},
	{
		key: "user_email",
		get label() {
			return t("Email");
		},
		sortable: true,
		width: 220,
	},
	{
		key: "user_role",
		get label() {
			return t("Global Proxy Role");
		},
		sortable: true,
		width: 150,
	},
	{
		key: "user_alias",
		get label() {
			return t("User Alias");
		},
		width: 140,
	},
	{
		key: "teams",
		get label() {
			return t("Teams");
		},
		width: 200,
	},
	{
		key: "spend",
		get label() {
			return t("Spend");
		},
		sortable: true,
		width: 130,
	},
	{
		key: "max_budget",
		get label() {
			return t("Budget");
		},
		width: 110,
	},
	{ key: "sso_user_id", label: "SSO ID", width: 120 },
	{
		key: "key_count",
		get label() {
			return t("Virtual Keys");
		},
		width: 110,
	},
	{
		key: "created_at",
		get label() {
			return t("Created At");
		},
		sortable: true,
		width: 150,
	},
	{
		key: "updated_at",
		get label() {
			return t("Updated At");
		},
		width: 150,
	},
	{
		key: "actions",
		get label() {
			return t("Actions");
		},
		width: 120,
		sticky: "right",
	},
];
const createdTime = useTimeRangeFilter<AccessUser>({
	key: "created_at",
	get label() {
		return t("Created At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (user) => user.created_at,
});
const updatedTime = useTimeRangeFilter<AccessUser>({
	key: "updated_at",
	get label() {
		return t("Updated At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (user) => user.updated_at,
});
const tableColumns = computed<readonly UiTableColumn[]>(() =>
	columns
		.filter((column) => props.canManage || column.key !== "actions")
		.map((column) => ({
			key: column.key,
			label: column.label,
			width: column.width,
			sortable: column.sortable,
			initialSortOrder: column.key === "spend" ? "desc" : "asc",
			sticky: column.sticky,
			filters: props.filterFields[column.key],
			filterable: column.key === "created_at" || column.key === "updated_at",
		})),
);
const tableRows = computed(() => (props.serverFiltered ? props.rows : updatedTime.filterRows(createdTime.filterRows(props.rows))));
const allFilters = computed(() =>
	[createdTime.activeFilter, updatedTime.activeFilter, ...props.activeFilters].filter(
		(entry): entry is UiTableActiveFilter => entry !== null,
	),
);
const emptyText = computed(() => (allFilters.value.length ? t("No users match the current filters") : t("No users found")));
/** 行级点击打开用户详情；行内按钮（复制/编辑/删除/重置）自行处理，不重复触发。 */
function openRow(event: MouseEvent, user: AccessUser): void {
	if (isTableRowInteractiveTarget(event)) return;
	emit("open", user);
}
function changeSort(next: UiTableSort): void {
	if (next.order) emit("sort", next.key, next.order);
}
function userRow(row: Record<string, unknown>): AccessUser {
	return row as unknown as AccessUser;
}
function userTeams(user: AccessUser): AccessTeam[] {
	return (user.teams ?? [])
		.map((id) => props.catalog.teams.find((team) => team.team_id === id))
		.filter((team): team is AccessTeam => Boolean(team));
}
function copy(id: string) {
	void copyText(id).catch(() => undefined);
}
function applyTime(filter: { apply(value: TimeRangeSelection): void; key: string }, value: TimeRangeSelection, close: () => void): void {
	// UsersStore 一次只发送一个时间窗口；换列时清掉另一列，保证 chip 与请求一致。
	const other = filter.key === createdTime.key ? updatedTime : createdTime;
	other.clear();
	filter.apply(value);
	close();
	if (props.serverFiltered) emit("timeRange", rangePayload(filter.key, value));
}
/** 只有有限端才转 ISO；开区间发送空字符串，接口侧不生成对应条件。 */
function rangePayload(key: string, value: TimeRangeSelection): { key: string; after: string; before: string } {
	return {
		key,
		after: value.startUnbounded || !value.startTime ? "" : new Date(value.startTime).toISOString(),
		before: value.endUnbounded || !value.endTime ? "" : new Date(value.endTime).toISOString(),
	};
}
function slotClose(slot: unknown): () => void {
	return (slot as { close?: () => void }).close ?? (() => {});
}
function removeFilter(key: string): void {
	if (key === createdTime.key || key === updatedTime.key) {
		createdTime.clear();
		updatedTime.clear();
		if (props.serverFiltered) emit("timeRange", null);
		return;
	}
	emit("removeFilter", key);
}
function clearFilters(): void {
	createdTime.clear();
	updatedTime.clear();
	emit("clearFilters");
}
</script>
<template>
	<div class="access-users-table-section">
		<UiTable
			:columns="tableColumns"
			:rows="tableRows"
			row-key="user_id"
			:loading="loading"
			:loading-text="t('🚅 Loading users...')"
			fixed-layout
			mobile-cards
			card-layout="grid"
			:sort-by="sortBy || undefined"
			:sort-order="sortOrder"
			:sort-clearable="false"
			:active-filters="allFilters"
			:empty-text="emptyText"
			@sort="changeSort"
			@filter-change="emit('filterChange', $event)"
			@remove-filter="removeFilter"
			@clear-filters="clearFilters"
		>
			<template #filter-created_at="slotProps">
				<UiTimeRangeFilter
					:start-time="createdTime.current.startTime"
					:end-time="createdTime.current.endTime"
					:start-unbounded="createdTime.current.startUnbounded"
					:end-unbounded="createdTime.current.endUnbounded"
					:preset="createdTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Created at')"
					@apply="applyTime(createdTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #mobile-filter-created_at="slotProps">
				<UiTimeRangeFilter
					:start-time="createdTime.current.startTime"
					:end-time="createdTime.current.endTime"
					:start-unbounded="createdTime.current.startUnbounded"
					:end-unbounded="createdTime.current.endUnbounded"
					:preset="createdTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Created at')"
					@apply="applyTime(createdTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #filter-updated_at="slotProps">
				<UiTimeRangeFilter
					:start-time="updatedTime.current.startTime"
					:end-time="updatedTime.current.endTime"
					:start-unbounded="updatedTime.current.startUnbounded"
					:end-unbounded="updatedTime.current.endUnbounded"
					:preset="updatedTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Updated at')"
					@apply="applyTime(updatedTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #mobile-filter-updated_at="slotProps">
				<UiTimeRangeFilter
					:start-time="updatedTime.current.startTime"
					:end-time="updatedTime.current.endTime"
					:start-unbounded="updatedTime.current.startUnbounded"
					:end-unbounded="updatedTime.current.endUnbounded"
					:preset="updatedTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Updated at')"
					@apply="applyTime(updatedTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #row="{ row }">
				<tr
					v-for="user in [userRow(row)]"
					:key="user.user_id"
					class="ui-table__row ui-table__row--clickable"
					@click="openRow($event, user)"
				>
					<td :data-label="t('User ID')" class="access-users-cell access-users-cell--id">
						<div class="access-user-id-cell">
							<button type="button" class="access-user-id" :title="user.user_id" @click="emit('open', user)">
								<span class="access-user-id-short">{{ user.user_id ? user.user_id.slice(0, 7) + "..." : "-" }}</span
								><span class="access-user-id-long">{{ user.user_id || "-" }}</span></button
							><UiTooltip v-if="user.user_id" :title="t('Copy User ID')"
								><button
									type="button"
									class="access-user-copy"
									:aria-label="t('Copy User ID')"
									:title="t('Copy') + ' ' + user.user_id"
									@click.stop="copy(user.user_id)"
								>
									<UiIcon name="CopyOutlined" :size="12" /></button
							></UiTooltip>
						</div>
					</td>
					<td :data-label="t('Email')" class="access-users-cell access-users-cell--email">{{ user.user_email || "-" }}</td>
					<td :data-label="t('Global Proxy Role')" class="access-users-cell">
						{{ catalog.roles[user.user_role ?? ""]?.ui_label || "-" }}
					</td>
					<td :data-label="t('User Alias')" class="access-users-cell">{{ user.user_alias || "-" }}</td>
					<td :data-label="t('Teams')" class="access-users-cell access-users-cell--teams">
						<div v-if="userTeams(user).length" class="access-tags">
							<UiTag
								v-for="team in userTeams(user).slice(0, 2)"
								:key="team.team_id"
								appearance="tremor"
								size="xs"
								color="blue"
								:title="team.team_alias || team.team_id"
								>{{ team.team_alias || team.team_id }}</UiTag
							>
							<UiTag v-if="userTeams(user).length > 2" appearance="tremor" size="xs" color="gray"
								>+{{ userTeams(user).length - 2 }}</UiTag
							>
						</div>
						<span v-else>-</span>
					</td>
					<td :data-label="t('Spend')" class="access-users-cell">{{ user.spend ? money(user.spend, 4) : "-" }}</td>
					<td :data-label="t('Budget')" class="access-users-cell">
						{{ user.max_budget !== null ? money(user.max_budget) : t("Unlimited") }}
					</td>
					<td data-label="SSO ID" class="access-users-cell">{{ user.sso_user_id !== null ? user.sso_user_id : "-" }}</td>
					<td :data-label="t('Virtual Keys')" class="access-users-cell">
						<UiTag appearance="tremor" size="xs" :color="user.key_count && user.key_count > 0 ? 'indigo' : 'gray'">{{
							user.key_count && user.key_count > 0
								? user.key_count + " " + (user.key_count === 1 ? t("Key") : t("Keys"))
								: t("No Keys")
						}}</UiTag>
					</td>
					<td :data-label="t('Created At')" class="access-users-cell">
						{{ user.created_at ? new Date(user.created_at).toLocaleDateString() : "-" }}
					</td>
					<td :data-label="t('Updated At')" class="access-users-cell">
						{{ user.updated_at ? new Date(user.updated_at).toLocaleDateString() : "-" }}
					</td>
					<td v-if="canManage" :data-label="t('Actions')" class="access-users-actions ui-table__cell--sticky-right">
						<div class="access-tags">
							<button
								type="button"
								class="access-users-row-action"
								:title="t('Edit user details')"
								:aria-label="t('Edit user details')"
								@click="emit('open', user, true)"
							>
								<AccessHeroIconComponent name="PencilAlt" :size="20" /></button
							><button
								type="button"
								class="access-users-row-action"
								:title="t('Delete user')"
								:aria-label="t('Delete user')"
								@click="emit('delete', user)"
							>
								<AccessHeroIconComponent name="Trash" :size="20" />
							</button>
						</div>
					</td>
				</tr>
			</template>
		</UiTable>
	</div>
</template>
