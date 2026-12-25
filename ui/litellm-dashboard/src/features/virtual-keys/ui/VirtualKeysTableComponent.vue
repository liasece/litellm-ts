<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiEmptyState from "../../platform/ui/UiEmptyState.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import { DATE_RANGE_PRESETS, useTimeRangeFilter } from "../../platform/ui/useTimeRangeFilter";
import type { TimeRangeSelection } from "../../platform/logic/TimeRangeLogic";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import type { UiTableColumn, UiTableRow } from "../../platform/support/UiTypes";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { keyColumns, keyDate } from "../render/KeyTablePresentation";
import type { KeyCatalog, VirtualKey } from "../support/VirtualKeyModels";
import KeyModelsCell from "./KeyModelsCellComponent.vue";
import KeyUserCell from "./KeyUserCellComponent.vue";

const props = withDefaults(
	defineProps<{
		scope?: "global" | "team";
		rows: readonly VirtualKey[];
		catalog: KeyCatalog;
		loading: boolean;
		sortBy: string;
		sortOrder: "asc" | "desc";
		pendingToken?: string;
		canModify?: (key: VirtualKey) => boolean;
		canCreate?: boolean;
		filterFields?: Partial<Record<string, readonly UiTableFilterField[]>>;
		activeFilters?: readonly UiTableActiveFilter[];
		/** 密钥列表由 /key/list 分页；时间条件必须随查询下推。 */
		serverFiltered?: boolean;
	}>(),
	{
		scope: "global",
		pendingToken: "",
		canModify: () => false,
		canCreate: false,
		filterFields: () => ({}),
		activeFilters: () => [],
		serverFiltered: true,
	},
);
const emit = defineEmits<{
	select: [key: VirtualKey];
	sort: [column: string];
	toggleEnabled: [key: VirtualKey, enabled: boolean];
	filterChange: [entries: readonly UiTableActiveFilter[]];
	removeFilter: [key: string];
	clearFilters: [];
	create: [];
	timeRange: [payload: { key: string; after: string; before: string } | null];
}>();
const formatMoney = useMoneyFormatter();
const createdTime = useTimeRangeFilter<VirtualKey>({
	key: "created_at",
	get label() {
		return t("Created At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (key) => key.created_at,
});
const updatedTime = useTimeRangeFilter<VirtualKey>({
	key: "updated_at",
	get label() {
		return t("Updated At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (key) => key.updated_at,
});
const lastActiveTime = useTimeRangeFilter<VirtualKey>({
	key: "last_active",
	get label() {
		return t("Last Active");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (key) => key.last_active,
});
const expiresTime = useTimeRangeFilter<VirtualKey>({
	key: "expires",
	get label() {
		return t("Expires");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (key) => key.expires,
});
const timeFilters = [createdTime, updatedTime, lastActiveTime, expiresTime];
const columns = computed(() =>
	props.scope === "team"
		? keyColumns.flatMap((column) =>
				column.key === "enabled" || column.key === "team_alias"
					? []
					: column.key === "user"
						? [
								{ key: "user_email", label: t("User Email"), width: 160 },
								{ key: "user_id", label: t("User ID"), width: 120 },
							]
						: column.key === "organization_alias"
							? [{ ...column, label: t("Organization ID") }]
							: [column],
			)
		: keyColumns,
);
const tableColumns = computed<readonly UiTableColumn[]>(() =>
	columns.value.map((column) => ({
		key: column.key,
		label: column.label,
		width: column.width,
		sticky: column.key === "key_alias" ? ("left" as const) : undefined,
		sortable: column.sortable,
		tooltip: column.tooltip,
		filters: props.filterFields[column.key],
		filterable: timeFilters.some((filter) => filter.key === column.key),
	})),
);
function teamName(key: VirtualKey) {
	return key.team_id ? props.catalog.teams.find((team) => team.team_id === key.team_id)?.team_alias || key.team_id : "-";
}
function organizationName(key: VirtualKey) {
	const id = key.org_id ?? key.organization_id;
	return id ? props.catalog.organizations.find((org) => org.organization_id === id)?.organization_alias || id : "-";
}
const allFilters = computed(() => [
	...timeFilters.map((filter) => filter.activeFilter).filter((entry): entry is UiTableActiveFilter => entry !== null),
	...props.activeFilters,
]);
const emptyText = computed(() => (allFilters.value.length ? t("No keys match the current filters") : t("No keys found")));
function localeDate(value: unknown): string {
	return value ? new Date(String(value)).toLocaleString() : t("Never");
}
function keyRow(row: UiTableRow): VirtualKey {
	return row as unknown as VirtualKey;
}
function rangePayload(key: string, value: TimeRangeSelection): { key: string; after: string; before: string } {
	return {
		key,
		after: value.startUnbounded || !value.startTime ? "" : new Date(value.startTime).toISOString(),
		before: value.endUnbounded || !value.endTime ? "" : new Date(value.endTime).toISOString(),
	};
}
function applyTime(filter: { key: string; apply(value: TimeRangeSelection): void }, value: TimeRangeSelection, close: () => void): void {
	// KeyQuery 一次只带一个时间窗口：换一列时先清掉其他列，避免 chip 与实际请求不一致。
	for (const other of timeFilters) {
		if (other !== filter) other.clear();
	}
	filter.apply(value);
	close();
	emit("timeRange", rangePayload(filter.key, value));
}
function slotClose(slot: unknown): () => void {
	return (slot as { close?: () => void }).close ?? (() => {});
}
function removeFilter(key: string): void {
	if (timeFilters.some((entry) => entry.key === key)) {
		timeFilters.forEach((entry) => entry.clear());
		emit("timeRange", null);
		return;
	}
	emit("removeFilter", key);
}
function clearFilters(): void {
	timeFilters.forEach((filter) => filter.clear());
	emit("clearFilters");
}
</script>

<template>
	<div class="vk-table-viewport">
		<UiTable
			:columns="tableColumns"
			:rows="rows"
			row-key="token"
			:loading="loading"
			:loading-text="t('🚅 Loading keys...')"
			:active-filters="allFilters"
			:empty-text="emptyText"
			fixed-layout
			resizable
			sticky-header
			:sort-clearable="false"
			:sort-by="sortBy"
			:sort-order="sortOrder"
			@sort="emit('sort', $event.key)"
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
			<template #filter-last_active="slotProps">
				<UiTimeRangeFilter
					:start-time="lastActiveTime.current.startTime"
					:end-time="lastActiveTime.current.endTime"
					:start-unbounded="lastActiveTime.current.startUnbounded"
					:end-unbounded="lastActiveTime.current.endUnbounded"
					:preset="lastActiveTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Last active')"
					@apply="applyTime(lastActiveTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #mobile-filter-last_active="slotProps">
				<UiTimeRangeFilter
					:start-time="lastActiveTime.current.startTime"
					:end-time="lastActiveTime.current.endTime"
					:start-unbounded="lastActiveTime.current.startUnbounded"
					:end-unbounded="lastActiveTime.current.endUnbounded"
					:preset="lastActiveTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Last active')"
					@apply="applyTime(lastActiveTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #filter-expires="slotProps">
				<UiTimeRangeFilter
					:start-time="expiresTime.current.startTime"
					:end-time="expiresTime.current.endTime"
					:start-unbounded="expiresTime.current.startUnbounded"
					:end-unbounded="expiresTime.current.endUnbounded"
					:preset="expiresTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Expires')"
					@apply="applyTime(expiresTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #mobile-filter-expires="slotProps">
				<UiTimeRangeFilter
					:start-time="expiresTime.current.startTime"
					:end-time="expiresTime.current.endTime"
					:start-unbounded="expiresTime.current.startUnbounded"
					:end-unbounded="expiresTime.current.endUnbounded"
					:preset="expiresTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Expires')"
					@apply="applyTime(expiresTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #row="{ row }">
				<tr class="ui-table__row ui-table__row--clickable" @click="emit('select', keyRow(row))">
					<td
						v-for="column in columns"
						:key="column.key"
						:class="{
							'ui-table__cell--sticky-left': column.key === 'key_alias',
							'vk-models-many': column.key === 'models' && keyRow(row).models.length > 1,
						}"
					>
						<UiTooltip v-if="column.key === 'token'" :title="keyRow(row).token"
							><button type="button" class="vk-key-id" @click.stop="emit('select', keyRow(row))">
								{{ keyRow(row).token || "-" }}
							</button></UiTooltip
						>
						<button
							v-else-if="column.key === 'key_alias'"
							type="button"
							class="vk-mono vk-truncate ui-link"
							:title="keyRow(row).key_alias || keyRow(row).token"
							@click.stop="emit('select', keyRow(row))"
						>
							{{ keyRow(row).key_alias || keyRow(row).token || "—" }}
						</button>
						<UiSwitch
							v-else-if="column.key === 'enabled'"
							:model-value="keyRow(row).blocked !== true"
							:label="t('Enabled') + ' ' + (keyRow(row).key_alias || keyRow(row).token)"
							:loading="pendingToken === keyRow(row).token"
							:disabled="Boolean(pendingToken) || !canModify(keyRow(row))"
							@update:model-value="emit('toggleEnabled', keyRow(row), $event)"
							>{{ keyRow(row).blocked === true ? t("Disabled") : t("Enabled") }}</UiSwitch
						>
						<span v-else-if="column.key === 'key_name'" class="vk-mono">{{ keyRow(row).key_name || "—" }}</span>
						<template v-else-if="column.key === 'team_alias'">{{ teamName(keyRow(row)) }}</template>
						<template v-else-if="column.key === 'organization_alias'">{{
							scope === "team" ? keyRow(row).organization_id || keyRow(row).org_id || "-" : organizationName(keyRow(row))
						}}</template>
						<template v-else-if="column.key === 'user_email'">{{
							keyRow(row).user?.user_email ?? keyRow(row).user_email ?? "-"
						}}</template>
						<KeyUserCell v-else-if="column.key === 'user_id'" :user-id="keyRow(row).user_id" />
						<KeyUserCell
							v-else-if="column.key === 'user'"
							:user-id="keyRow(row).user_id"
							:user-alias="keyRow(row).user?.user_alias"
							:user-email="keyRow(row).user?.user_email ?? keyRow(row).user_email"
						/>
						<KeyUserCell
							v-else-if="column.key === 'created_by'"
							:user-id="keyRow(row).created_by"
							:user-alias="keyRow(row).created_by_user?.user_alias"
							:user-email="keyRow(row).created_by_user?.user_email"
						/>
						<template v-else-if="column.key === 'created_at'">{{ keyDate(keyRow(row).created_at, "-") }}</template>
						<template v-else-if="column.key === 'updated_at'">{{ keyDate(keyRow(row).updated_at, t("Never")) }}</template>
						<UiTooltip
							v-else-if="column.key === 'last_active' && keyRow(row).last_active"
							:title="
								new Date(keyRow(row).last_active ?? '').toLocaleString(undefined, {
									dateStyle: 'medium',
									timeStyle: 'long',
								})
							"
							>{{ keyDate(keyRow(row).last_active, t("Unknown")) }}</UiTooltip
						>
						<template v-else-if="column.key === 'last_active'">{{ t("Unknown") }}</template>
						<template v-else-if="column.key === 'expires'">{{ keyDate(keyRow(row).expires, t("Never")) }}</template>
						<template v-else-if="column.key === 'spend'">{{ formatMoney(keyRow(row).spend, 4) }}</template>
						<template v-else-if="column.key === 'max_budget'">{{
							keyRow(row).max_budget === null ? t("Unlimited") : formatMoney(keyRow(row).max_budget, 4)
						}}</template>
						<template v-else-if="column.key === 'budget_reset_at'">{{ localeDate(keyRow(row).budget_reset_at) }}</template>
						<KeyModelsCell v-else-if="column.key === 'models'" :models="keyRow(row).models" />
						<div v-else-if="column.key === 'rate_limits'">
							<div>{{ t("TPM:") }} {{ keyRow(row).tpm_limit ?? t("Unlimited") }}</div>
							<div>{{ t("RPM:") }} {{ keyRow(row).rpm_limit ?? t("Unlimited") }}</div>
						</div>
					</td>
				</tr>
			</template>
			<template #empty>
				<UiEmptyState :description="emptyText">
					<div class="vk-empty-actions">
						<UiButton v-if="allFilters.length" @click="clearFilters">{{ t("Clear filters") }}</UiButton>
						<UiButton v-else-if="canCreate" variant="primary" @click="emit('create')"
							><template #icon><UiLucideIcon name="Plus" :size="14" /></template>{{ t("Create key") }}</UiButton
						>
					</div>
				</UiEmptyState>
			</template>
		</UiTable>
	</div>
</template>
