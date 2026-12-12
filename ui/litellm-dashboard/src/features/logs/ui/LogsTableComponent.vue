<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { LogEntry, LogsOptionalColumnId, LogsSortField, SessionGroupRef } from "../support/LogsModels";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/ui/UiTableFilterModels";
import UiTable from "../../platform/ui/UiTable.vue";
import type { UiTableColumn, UiTableSort } from "../../platform/ui/UiTypes";
import { computeLogsColumnWidths } from "../logic/LogsTableLayoutLogic";
import { logsColumns, type LogsColumn } from "../support/LogsColumnModels";
import LogsTableRowComponent from "./LogsTableRowComponent.vue";
import LogsTimeFilterComponent from "./LogsTimeFilterComponent.vue";
import type { LogsTimeRangeSelection } from "../logic/LogsTimeRangeLogic";
const props = withDefaults(
	defineProps<{
		data: LogEntry[];
		loading: boolean;
		sortBy: LogsSortField;
		sortOrder: "asc" | "desc";
		visibleColumns?: LogsOptionalColumnId[];
		live: boolean;
		filterFields?: Partial<Record<string, readonly UiTableFilterField[]>>;
		activeFilters?: readonly UiTableActiveFilter[];
		startTime: string;
		endTime: string;
		startUnbounded: boolean;
		endUnbounded: boolean;
		customDate: boolean;
		selectedInterval: { value: number; unit: string };
		/** 详情抽屉当前打开的请求；命中的行高亮，读者才知道 J/K 走到哪一行。 */
		selectedRequestId?: string;
	}>(),
	{ visibleColumns: () => [], filterFields: () => ({}), activeFilters: () => [], selectedRequestId: "" },
);
const emit = defineEmits<{
	select: [log: LogEntry];
	key: [hash: string];
	session: [group: SessionGroupRef];
	sort: [field: LogsSortField, order: "asc" | "desc"];
	filterChange: [entries: readonly UiTableActiveFilter[]];
	removeFilter: [key: string];
	clearFilters: [];
	timeRange: [value: LogsTimeRangeSelection];
}>();
const columns = computed(() => logsColumns(props.visibleColumns));
const host = ref<HTMLElement>();
const availableWidth = ref(0);
let hostObserver: ResizeObserver | undefined;
function measureHostWidth(): void {
	// 减去 UiTable 外框左右各 1px，避免算出的总宽比滚动视口多 2px。
	availableWidth.value = Math.max(0, Math.floor((host.value?.clientWidth ?? 0) - 2));
}
onMounted(() => {
	if (!host.value) return;
	measureHostWidth();
	if (typeof ResizeObserver === "undefined") return;
	hostObserver = new ResizeObserver(measureHostWidth);
	hostObserver.observe(host.value);
});
onBeforeUnmount(() => hostObserver?.disconnect());
const layout = computed(() => computeLogsColumnWidths(columns.value, availableWidth.value));
const columnWidths = computed(() => layout.value.widths);
const minWidth = computed(() => layout.value.totalWidth);
const tableColumns = computed<readonly UiTableColumn[]>(() =>
	columns.value.map((column: LogsColumn) => ({
		key: column.id,
		label: column.label,
		width: column.fixedWidth ?? column.minWidth,
		sortable: Boolean(column.sort),
		initialSortOrder: "desc" as const,
		filters: props.filterFields[column.id],
		// Time 是范围筛选，面板由插槽接管；普通 filterFields 只声明标量字段。
		filterable: column.id === "startTime",
	})),
);
const emptyText = computed(() => (props.activeFilters.length ? t("No logs match the current filters") : t("No logs found")));
function logRow(row: Record<string, unknown>): LogEntry {
	return row as unknown as LogEntry;
}
/** UiTable 的动态 slot 类型来自通用表格，无法在调用侧静态展开 close；这里只做边界收窄。 */
function slotClose(props: unknown): () => void {
	return (props as { close?: () => void }).close ?? (() => {});
}
function dismissPanel(props: unknown): void {
	slotClose(props)();
}
function applyTimeRange(value: LogsTimeRangeSelection, close: () => void): void {
	emit("timeRange", value);
	close();
}
function changeSort(sort: UiTableSort): void {
	if (sort.order) emit("sort", sort.key as LogsSortField, sort.order);
	else emit("sort", "startTime", "desc");
}
</script>
<template>
	<div ref="host" class="logs-table-host">
		<UiTable
			class="logs-table"
			:columns="tableColumns"
			:rows="data"
			row-key="request_id"
			:loading="loading"
			:loading-text="t('🚅 Loading logs...')"
			fixed-layout
			manual-sort
			virtual
			:row-height="33"
			:overscan="8"
			:sort-by="sortBy"
			:sort-order="sortOrder"
			:min-width="minWidth"
			:column-widths="columnWidths"
			:active-filters="activeFilters"
			:empty-text="emptyText"
			@sort="changeSort"
			@filter-change="emit('filterChange', $event)"
			@remove-filter="emit('removeFilter', $event)"
			@clear-filters="emit('clearFilters')"
		>
			<template #filter-startTime="slotProps">
				<LogsTimeFilterComponent
					:start-time="startTime"
					:end-time="endTime"
					:start-unbounded="startUnbounded"
					:end-unbounded="endUnbounded"
					:is-custom-date="customDate"
					:selected-interval="selectedInterval"
					@apply="applyTimeRange($event, slotClose(slotProps))"
					@dismiss="dismissPanel(slotProps)"
				/>
			</template>
			<template #mobile-filter-startTime="slotProps">
				<LogsTimeFilterComponent
					:start-time="startTime"
					:end-time="endTime"
					:start-unbounded="startUnbounded"
					:end-unbounded="endUnbounded"
					:is-custom-date="customDate"
					:selected-interval="selectedInterval"
					@apply="applyTimeRange($event, slotClose(slotProps))"
					@dismiss="dismissPanel(slotProps)"
				/>
			</template>
			<template #row="{ row, index }">
				<LogsTableRowComponent
					:key="logRow(row).request_id || index"
					:log="logRow(row)"
					:columns="columns"
					:live="live"
					:selected="Boolean(props.selectedRequestId) && logRow(row).request_id === props.selectedRequestId"
					@select="emit('select', $event)"
					@key="emit('key', $event)"
					@session="emit('session', $event)"
				/>
			</template>
		</UiTable>
	</div>
</template>
