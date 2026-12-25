<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import UiTable from "../../../platform/ui/UiTable.vue";
import UiTimeRangeFilter from "../../../platform/ui/UiTimeRangeFilter.vue";
import { DATE_RANGE_PRESETS, type LocalTimeRangeFilter } from "../../../platform/ui/useTimeRangeFilter";
import type { TimeRangeSelection } from "../../../platform/logic/TimeRangeLogic";
import UiTag from "../../../platform/ui/UiTag.vue";
import UiTooltip from "../../../platform/ui/UiTooltip.vue";
import type { UiTableActiveFilter, UiTableFilterField } from "../../../platform/support/UiTableFilterModels";
import type { UiTableColumn, UiTableRow, UiTableSort } from "../../../platform/support/UiTypes";
import { useMoneyFormatter } from "../../../formatting/stores/PriceDisplayStore";
import type { DeletedLogColumn } from "../../support/DeletedLogColumnModels";
import { useCompactViewport } from "../../../platform/logic/CompactViewport";
import ModelName from "../../../providers/ui/ModelNameComponent.vue";
const props = withDefaults(
	defineProps<{
		rows: readonly Record<string, unknown>[];
		columns: readonly DeletedLogColumn[];
		loading: boolean;
		kind: "keys" | "teams";
		filterFields?: Partial<Record<string, readonly UiTableFilterField[]>>;
		activeFilters?: readonly UiTableActiveFilter[];
		/** 时间筛选由父层持有；本组件只负责面板和 chip，不猜数据边界。 */
		timeFilters?: readonly LocalTimeRangeFilter<Record<string, unknown>>[];
	}>(),
	{ filterFields: () => ({}), activeFilters: () => [], timeFilters: () => [] },
);
const emit = defineEmits<{
	filterChange: [entries: readonly UiTableActiveFilter[]];
	removeFilter: [key: string];
	clearFilters: [];
	timeRange: [payload: { key: string; after: string; before: string } | null];
}>();
const compact = useCompactViewport(),
	money = useMoneyFormatter(),
	sort = ref<{ key: string; order: "asc" | "desc" | null }>({ key: "deleted_at", order: "desc" });
const tableColumns = computed<readonly UiTableColumn[]>(() =>
	props.columns.map((column) => ({
		key: column.key,
		label: column.label,
		width: column.width,
		maxWidth: column.maxWidth,
		sortable: true,
		initialSortOrder: initialSort(column),
		filters: props.filterFields[column.key],
		filterable: props.timeFilters.some((filter) => filter.key === column.key),
	})),
);
const sorted = computed(() => {
	if (!sort.value.order) return props.rows;
	const { key, order } = sort.value,
		direction = order === "asc" ? 1 : -1;
	return props.rows
		.map((row, index) => ({ row, index }))
		.sort((a, b) => {
			const x = a.row[key],
				y = b.row[key];
			let diff = 0;
			if (x === undefined || y === undefined) {
				if (x === undefined && y !== undefined) diff = 1;
				else if (y === undefined && x !== undefined) diff = -1;
			} else if (typeof x === "number" && typeof y === "number") diff = x > y ? 1 : x < y ? -1 : 0;
			else {
				const left = String(x ?? "").toLowerCase(),
					right = String(y ?? "").toLowerCase();
				diff = left > right ? 1 : left < right ? -1 : 0;
			}
			return diff * direction || a.index - b.index;
		})
		.map((item) => item.row);
});
const allFilters = computed(() => [
	...props.activeFilters,
	...props.timeFilters.map((filter) => filter.activeFilter).filter((entry): entry is UiTableActiveFilter => entry !== null),
]);
const createdTime = computed(() => props.timeFilters.find((filter) => filter.key === "created_at"));
const deletedTime = computed(() => props.timeFilters.find((filter) => filter.key === "deleted_at"));
const emptyText = computed(() =>
	allFilters.value.length
		? t("No deleted") + " " + props.kind + " match the current filters"
		: t("No deleted") + " " + props.kind + " found",
);
function initialSort(column: DeletedLogColumn): "asc" | "desc" {
	return column.kind === "date" || column.kind === "money" || column.kind === "key-budget" || column.kind === "team-budget"
		? "desc"
		: "asc";
}
function changeSort(next: UiTableSort): void {
	sort.value = { key: next.key, order: next.order };
}
function display(row: Record<string, unknown>, column: DeletedLogColumn): string {
	const value = row[column.key];
	if (column.kind === "date") return value ? new Date(String(value)).toLocaleDateString() : "-";
	if (column.kind === "money") return money(typeof value === "number" ? value : undefined, 4);
	if (column.kind === "key-budget") return value === null ? t("Unlimited") : money(typeof value === "number" ? value : undefined, 4);
	if (column.kind === "team-budget") return value == null ? t("No limit") : money(Number(value), 4);
	return column.key === "key_alias" || column.key === "user_email" ? String(value ?? "-") : String(value || "-");
}
function models(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function modelName(value: string) {
	return value.replace(/^openai\//, "");
}
function rowKey(row: UiTableRow): string {
	return String(row.token || row.team_id || "");
}
function rangePayload(key: string, value: TimeRangeSelection): { key: string; after: string; before: string } {
	return {
		key,
		after: value.startUnbounded || !value.startTime ? "" : new Date(value.startTime).toISOString(),
		before: value.endUnbounded || !value.endTime ? "" : new Date(value.endTime).toISOString(),
	};
}
function applyTime(filter: LocalTimeRangeFilter<Record<string, unknown>>, value: TimeRangeSelection, close: () => void): void {
	// 删除记录一次只看一个时间窗口，避免另一列的 chip 留在界面上却没有进入请求。
	for (const other of props.timeFilters) {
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
	if (props.timeFilters.some((entry) => entry.key === key)) {
		props.timeFilters.forEach((entry) => entry.clear());
		emit("timeRange", null);
		return;
	}
	emit("removeFilter", key);
}
function clearFilters(): void {
	props.timeFilters.forEach((filter) => filter.clear());
	emit("timeRange", null);
	emit("clearFilters");
}
</script>
<template>
	<div class="deleted-records-scroll" :class="{ 'deleted-records-scroll--cards': compact }">
		<UiTable
			:columns="tableColumns"
			:rows="sorted"
			:row-key="rowKey"
			:loading="loading"
			:loading-text="t('🚅 Loading') + ' ' + kind + '...'"
			fixed-layout
			resizable
			manual-sort
			sticky-header
			:mobile-cards="compact"
			:sort-by="sort.order ? sort.key : undefined"
			:sort-order="sort.order ?? 'desc'"
			:active-filters="allFilters"
			:empty-text="emptyText"
			@sort="changeSort"
			@filter-change="emit('filterChange', $event)"
			@remove-filter="removeFilter"
			@clear-filters="clearFilters"
		>
			<template v-if="createdTime" #filter-created_at="slotProps">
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
			<template v-if="createdTime" #mobile-filter-created_at="slotProps">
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
			<template v-if="deletedTime" #filter-deleted_at="slotProps">
				<UiTimeRangeFilter
					:start-time="deletedTime.current.startTime"
					:end-time="deletedTime.current.endTime"
					:start-unbounded="deletedTime.current.startUnbounded"
					:end-unbounded="deletedTime.current.endUnbounded"
					:preset="deletedTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Deleted at')"
					@apply="applyTime(deletedTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template v-if="deletedTime" #mobile-filter-deleted_at="slotProps">
				<UiTimeRangeFilter
					:start-time="deletedTime.current.startTime"
					:end-time="deletedTime.current.endTime"
					:start-unbounded="deletedTime.current.startUnbounded"
					:end-unbounded="deletedTime.current.endUnbounded"
					:preset="deletedTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Deleted at')"
					@apply="applyTime(deletedTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #row="{ row }">
				<tr class="ui-table__row">
					<td
						v-for="column in columns"
						:key="column.key"
						:data-label="column.label"
						:style="compact ? undefined : { width: column.width + 'px', maxWidth: column.maxWidth + 'px' }"
					>
						<div v-if="column.kind === 'models'" class="deleted-models">
							<UiTag v-if="!models(row.models).length" appearance="tremor" size="xs" color="red"
								><span class="deleted-model-label">{{ t("All Proxy Models") }}</span></UiTag
							><UiTag
								v-for="(model, i) in models(row.models).slice(0, 3)"
								:key="i"
								appearance="tremor"
								size="xs"
								:color="model === 'all-proxy-models' ? 'red' : 'blue'"
								><ModelName
									class="deleted-model-label"
									:model="modelName(model) || model"
									:show-icon="model !== 'all-proxy-models'"
									:size="12"
									>{{
										model === "all-proxy-models"
											? t("All Proxy Models")
											: model.length > 30
												? modelName(model).slice(0, 30) + "..."
												: modelName(model)
									}}</ModelName
								></UiTag
							><UiTag v-if="models(row.models).length > 3" appearance="tremor" size="xs" color="gray"
								><span class="deleted-model-label"
									>+{{ models(row.models).length - 3 }} {{ t("more model")
									}}{{ models(row.models).length - 3 === 1 ? "" : "s" }}</span
								></UiTag
							>
						</div>
						<UiTooltip v-else :content="display(row, column)"
							><span
								class="deleted-records-value"
								:class="{
									'logs-mono': column.mono,
									'deleted-records-blue': column.blue,
									'deleted-records-mono': column.mono,
								}"
								:style="{ maxWidth: column.maxWidth + 'px' }"
								>{{ display(row, column) }}</span
							></UiTooltip
						>
					</td>
				</tr>
			</template>
		</UiTable>
	</div>
</template>
<style>
.deleted-records-scroll {
	/* 用上限而不是固定高度：记录不足一屏时表格保持自然高度，底部分页紧跟表尾。 */
	max-height: 75vh;
	overflow: auto;
}
.deleted-model-label {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	color: #6b7280;
	font-size: 12.4px;
	line-height: 18.4px;
	font-weight: 400;
}
.deleted-records-value {
	display: block;
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
}
.deleted-records-blue {
	color: #3b82f6;
}
.deleted-records-mono {
	font-size: 12px;
	line-height: 16px;
}
.deleted-models {
	display: flex;
	flex-wrap: wrap;
	gap: 4px;
	max-width: 300px;
}
</style>
