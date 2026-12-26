<script setup lang="ts">
import { observeViewport, readViewport } from "@/features/platform/logic/Viewport";
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import UiColumnScroll from "./UiColumnScroll.vue";
import UiEmptyState from "./UiEmptyState.vue";
import UiActiveFilters from "./UiActiveFilters.vue";
import UiCheckbox from "./UiCheckbox.vue";
import UiHeaderFilterButton from "./UiHeaderFilterButton.vue";
import UiIcon from "./UiIcon.vue";
import UiPopover from "./UiPopover.vue";
import UiTableSortLabel from "./UiTableSortLabel.vue";
import { displayTableValue, readTableValue, sortTableRows } from "./UiTableLogic";
import { computeUiTableVirtualWindow } from "./UiTableVirtualLogic";
import { computeUiTableColumnWidths } from "./UiTableWidthLogic";
import { isTableRowInteractiveTarget } from "../logic/TableRowClick";
import type { UiTableActiveFilter } from "../support/UiTableFilterModels";
import type { UiAppearance, UiTableColumn, UiTableRow, UiSortOrder, UiTableSort } from "../support/UiTypes";

const props = withDefaults(
	defineProps<{
		columns: readonly UiTableColumn[];
		rows: readonly UiTableRow[];
		rowKey?: string | ((row: UiTableRow) => string | number);
		appearance?: UiAppearance;
		loading?: boolean;
		/** 列表数据区加载时显示的状态行文案；默认使用通用 Loading。 */
		loadingText?: string;
		compact?: boolean;
		minWidth?: string | number;
		stickyHeader?: boolean;
		bodyMaxHeight?: number;
		manualSort?: boolean;
		/** 受控排序列；传入后排序状态由调用方维护，表格只发出 sort 事件。 */
		sortBy?: string;
		sortOrder?: "asc" | "desc";
		/** 已生效的筛选条件；表格负责渲染表头激活态和可关闭的筛选标签。 */
		activeFilters?: readonly UiTableActiveFilter[];
		filterLayout?: "default" | "inset";
		selection?: "single" | "multiple";
		/** 选择框的无障碍名称；用于保留“Select 名称”这类业务语义。 */
		selectionLabel?: (row: UiTableRow, index: number) => string;
		selectedKeys?: readonly (string | number)[];
		emptyText?: string;
		/** 整行可点击打开详情：仅影响指针/悬停提示，点击事件始终按 rowClick 发出。 */
		rowClickable?: boolean;
		/**
		 * 固定列宽布局；数值列宽作为最小宽度。容器更宽时浏览器把余量平均分给各列，
		 * 更窄时由 minWidth 触发横向滚动，避免内容把列挤成不可读的宽度。
		 */
		fixedLayout?: boolean;
		/** 允许拖拽表头分隔线调整列宽；列宽由调用方持久化时传入 columnWidths。 */
		resizable?: boolean;
		/** 排序是否允许通过再次点击取消；默认允许。 */
		sortClearable?: boolean;
		columnWidths?: Readonly<Record<string, number>>;
		/**
		 * 手机端把每行折叠成“标签 / 值”卡片；仅适用于自动渲染单元格的实体列表。
		 * 自定义 #row 的表格需要自己在单元格上补 data-label。
		 */
		mobileCards?: boolean;
		cardLayout?: "list" | "grid" | "compact-grid";
		/** 只挂载视口附近的行；使用最近的纵向滚动祖先（没有则 window），适合行高固定的大列表。 */
		virtual?: boolean;
		/** 虚拟滚动使用的固定行高（px）。 */
		rowHeight?: number;
		/** 视口上下额外挂载的行数，减少快速滚动白屏。 */
		overscan?: number;
	}>(),
	{
		bodyMaxHeight: undefined,
		minWidth: undefined,
		selection: undefined,
		selectionLabel: undefined,
		sortBy: undefined,
		sortOrder: "asc",
		rowKey: "id",
		appearance: "antd",
		selectedKeys: () => [],
		activeFilters: () => [],
		filterLayout: "default",
		cardLayout: "list",
		emptyText: undefined,
		rowClickable: false,
		fixedLayout: false,
		resizable: false,
		sortClearable: true,
		columnWidths: undefined,
		loadingText: undefined,
		mobileCards: false,
		virtual: false,
		rowHeight: 33,
		overscan: 8,
	},
);
const emit = defineEmits<{
	sort: [sort: UiTableSort];
	rowClick: [row: UiTableRow, index: number];
	"update:selectedKeys": [keys: (string | number)[]];
	"update:columnWidths": [widths: Record<string, number>];
	columnResize: [key: string, width: number];
	filterChange: [entries: readonly UiTableActiveFilter[]];
	/** 第二个参数是具体取值：同一字段可有多条条件（多选筛选），只传 key 无法区分删哪一条。 */
	removeFilter: [key: string, value?: string];
	clearFilters: [];
}>();
const header = ref<HTMLTableSectionElement>();
const headerHeight = ref(0);

let headerObserver: ResizeObserver | undefined;
watch(
	[header, () => props.bodyMaxHeight],
	() => {
		headerObserver?.disconnect();
		if (!header.value || props.bodyMaxHeight == null) return;
		const measure = () => {
			headerHeight.value = header.value?.getBoundingClientRect().height ?? 0;
		};
		measure();
		headerObserver = new ResizeObserver(measure);
		headerObserver.observe(header.value);
	},
	{ flush: "post" },
);
onBeforeUnmount(() => {
	headerObserver?.disconnect();
	stopResize();
});
const scrollStyle = computed(() =>
	props.bodyMaxHeight == null ? undefined : { maxHeight: headerHeight.value + Math.max(0, props.bodyMaxHeight) + "px" },
);
const internalSort = ref<UiTableSort>({ key: "", order: null });
const effectiveSort = computed<UiTableSort>(() => (props.sortBy ? { key: props.sortBy, order: props.sortOrder } : internalSort.value));
const visibleRows = computed(() => (props.manualSort ? props.rows : sortTableRows(props.rows, props.columns, effectiveSort.value)));
const emptyDescription = computed(() =>
	props.activeFilters.length ? t("No records match the current filters") : (props.emptyText ?? t("No data")),
);
const tableBody = ref<HTMLTableSectionElement>();
const virtualStart = ref(0);
const virtualEnd = ref(0);
const INITIAL_VIRTUAL_ROWS = 40;
type VirtualScrollRoot = HTMLElement | Window;
function isWindowScrollRoot(root: VirtualScrollRoot): root is Window {
	return root === window;
}
let virtualFrame: number | null = null;
let virtualScrollRoot: VirtualScrollRoot | null = null;
const virtualRowHeight = computed(() => Math.max(1, Math.round(props.rowHeight)));
const virtualWindow = computed(() => {
	const total = visibleRows.value.length;
	if (!props.virtual) return { start: 0, end: total, top: 0, bottom: 0 };
	const start = Math.min(Math.max(0, virtualStart.value), total);
	// 数据从空变为有值或首次挂载时，先渲染一屏，避免在测量完成前出现空白表体。
	const rawEnd = virtualEnd.value > 0 ? virtualEnd.value : Math.min(total, INITIAL_VIRTUAL_ROWS);
	const end = Math.min(Math.max(start, rawEnd), total);
	return { start, end, top: start * virtualRowHeight.value, bottom: (total - end) * virtualRowHeight.value };
});
const renderedRows = computed(() => {
	const window = virtualWindow.value;
	return props.virtual ? visibleRows.value.slice(window.start, window.end) : visibleRows.value;
});
function renderedIndex(index: number): number {
	return props.virtual ? virtualWindow.value.start + index : index;
}
/** 以最近的纵向滚动祖先为准，也支持直接在窗口中滚动的表格。 */
function findVirtualScrollRoot(): VirtualScrollRoot {
	let node = scroller.value?.parentElement ?? null;
	while (node && node !== document.body) {
		const style = getComputedStyle(node);
		const scrolls = /(auto|scroll|overlay)/.test(style.overflowY);
		if (scrolls && node.scrollHeight > node.clientHeight + 1) return node;
		node = node.parentElement;
	}
	return window;
}
let stopViewport: (() => void) | undefined;
function unbindVirtualScrollRoot(): void {
	if (virtualScrollRoot === null || typeof window === "undefined") return;
	if (virtualScrollRoot === window) window.removeEventListener("scroll", scheduleVirtualMeasure);
	else virtualScrollRoot.removeEventListener("scroll", scheduleVirtualMeasure);
	stopViewport?.();
	stopViewport = undefined;
	virtualScrollRoot = null;
}
function bindVirtualScrollRoot(): void {
	if (!props.virtual || typeof window === "undefined") return;
	const next = findVirtualScrollRoot();
	if (next === virtualScrollRoot) return;
	unbindVirtualScrollRoot();
	virtualScrollRoot = next;
	if (next === window) next.addEventListener("scroll", scheduleVirtualMeasure, { passive: true });
	else next.addEventListener("scroll", scheduleVirtualMeasure, { passive: true });
	stopViewport = observeViewport(handleVirtualViewportChange);
}
function handleVirtualViewportChange(): void {
	bindVirtualScrollRoot();
	scheduleVirtualMeasure();
}
/** 用滚动容器坐标系测量，窗口滚动和应用内 main 滚动共用同一套行区间计算。 */
function virtualMeasurements(): { bodyTop: number; viewportHeight: number } | null {
	const body = tableBody.value;
	if (!body || typeof window === "undefined") return null;
	if (virtualScrollRoot && !isWindowScrollRoot(virtualScrollRoot)) {
		const rootRect = virtualScrollRoot.getBoundingClientRect();
		return { bodyTop: body.getBoundingClientRect().top - rootRect.top, viewportHeight: virtualScrollRoot.clientHeight };
	}
	const viewport = readViewport();
	return { bodyTop: body.getBoundingClientRect().top - viewport.top, viewportHeight: viewport.height };
}
/** 每次只测量一次，并在下一帧统一更新，避免滚动期间连续触发布局和渲染。 */
function scheduleVirtualMeasure(): void {
	if (!props.virtual || typeof window === "undefined") return;
	if (virtualFrame !== null) return;
	virtualFrame = window.requestAnimationFrame(() => {
		virtualFrame = null;
		if (!props.virtual) return;
		const geometry = virtualMeasurements();
		if (!geometry) return;
		// Virtual rows scroll with the page, while the header belongs to the horizontal scroller.
		// Reuse the same frame and keep the heading inside the last row of this table.
		if (header.value && props.bodyMaxHeight == null) {
			const top = header.value.offsetHeight - geometry.bodyTop;
			// Only changing the row window should render cell slots. Keep sticky motion on the header.
			const offset = Math.max(0, Math.min(top, visibleRows.value.length * virtualRowHeight.value));
			header.value.style.transform = offset ? "translateY(" + offset + "px)" : "";
		}
		// While the first request is pending the loading row already establishes the body's
		// position. Measure the initial capacity now so we never mount surplus rows just to discard them.
		const total = visibleRows.value.length;
		const next = computeUiTableVirtualWindow({
			total: total || INITIAL_VIRTUAL_ROWS,
			rowHeight: virtualRowHeight.value,
			overscan: props.overscan,
			bodyTop: geometry.bodyTop,
			viewportHeight: geometry.viewportHeight,
		});
		virtualStart.value = total ? next.start : 0;
		virtualEnd.value = next.end;
	});
}
const internalWidths = reactive<Record<string, number>>({});
/** 滚动容器内容宽度；固定布局的自适应列宽按它等比放大。 */
const frameWidth = ref(0);
/** 任一声明了 minWidth 的列都会让整表切换成自适应列宽。 */
const adaptiveLayout = computed(() => props.columns.some((column) => column.minWidth != null));
const adaptiveWidths = computed<Record<string, number>>(() =>
	adaptiveLayout.value ? computeUiTableColumnWidths({ columns: props.columns, frameWidth: frameWidth.value }) : {},
);
function columnWidth(column: UiTableColumn): number | undefined {
	// 用户拖拽过的列宽优先，其次才是按容器分配的自适应宽度。
	const explicit = props.columnWidths?.[column.key] ?? internalWidths[column.key];
	if (explicit != null) return explicit;
	if (adaptiveLayout.value) return adaptiveWidths.value[column.key];
	return typeof column.width === "number" ? column.width : undefined;
}
const numericWidth = computed(() =>
	props.columns.every((column) => columnWidth(column) != null)
		? props.columns.reduce((total, column) => total + (columnWidth(column) ?? 0), 0)
		: undefined,
);
const tableMinWidth = computed(() => {
	if (typeof props.minWidth === "number") return Math.max(props.minWidth, numericWidth.value ?? 0);
	if (typeof props.minWidth === "string") return props.minWidth;
	return numericWidth.value;
});
const colspan = computed(() => props.columns.length + (props.selection ? 1 : 0));
const scroller = ref<HTMLElement>();
const scrollLimit = ref(0);
function measureScroll(): void {
	const element = scroller.value;
	if (!element) return;
	frameWidth.value = element.clientWidth;
	scrollLimit.value = element.scrollWidth - element.clientWidth;
}
let scrollObserver: ResizeObserver | undefined;
onMounted(() => {
	measureScroll();
	// 隐藏/显示 tab 时窗口尺寸会变化；重新测量，避免恢复显示后只剩 overscan 行。
	scrollObserver = new ResizeObserver(() => {
		measureScroll();
		handleVirtualViewportChange();
	});
	if (scroller.value) scrollObserver.observe(scroller.value);
	if (scroller.value) scrollObserver.observe(scroller.value.firstElementChild ?? scroller.value);
	bindVirtualScrollRoot();
	scheduleVirtualMeasure();
});
onBeforeUnmount(() => {
	scrollObserver?.disconnect();
	unbindVirtualScrollRoot();
	if (virtualFrame !== null && typeof window !== "undefined") window.cancelAnimationFrame(virtualFrame);
	virtualFrame = null;
});
watch(
	[
		() => props.rows,
		() => props.columns,
		() => props.loading,
		() => props.bodyMaxHeight,
		() => props.virtual,
		() => props.rowHeight,
		() => props.overscan,
	],
	() => {
		if (header.value && (!props.virtual || props.bodyMaxHeight != null)) header.value.style.transform = "";
		if (!props.virtual) {
			unbindVirtualScrollRoot();
			measureScroll();
			return;
		}
		// 数据加载后页面才可能出现纵向溢出；此时重新识别滚动容器，不能一直等 window。
		bindVirtualScrollRoot();
		measureScroll();
		scheduleVirtualMeasure();
	},
	{ flush: "post" },
);
function keyForRow(row: UiTableRow, index: number): string | number {
	const key = typeof props.rowKey === "function" ? props.rowKey(row) : row[props.rowKey];
	// 空串不是可用行键：多行共享同一个 "" 会让 keyed diff 把不同行打到同一个 vnode 上。
	if (typeof key === "number") return key;
	return typeof key === "string" && key.length > 0 ? key : index;
}
const rowKeys = computed(() => visibleRows.value.map(keyForRow));
const selected = computed(() => new Set(props.selectedKeys));
const allSelected = computed(() => rowKeys.value.length > 0 && rowKeys.value.every((key) => selected.value.has(key)));
const someSelected = computed(() => rowKeys.value.some((key) => selected.value.has(key)));
function sortState(column: UiTableColumn): UiSortOrder {
	return effectiveSort.value.key === column.key ? effectiveSort.value.order : null;
}
function sortColumn(column: UiTableColumn, order: UiSortOrder) {
	if (!column.sortable) return;
	if (!props.sortBy) internalSort.value = { key: column.key, order };
	emit("sort", { key: column.key, order });
}
function changeSort(column: UiTableColumn, order: "asc" | "desc" | false): void {
	sortColumn(column, order === false ? null : order);
}
function filtersForColumn(column: UiTableColumn): readonly UiTableActiveFilter[] {
	const keys = new Set((column.filters ?? []).map((field) => field.key));
	// 自定义筛选没有字段声明，条件键与列键一致；否则表头激活态和 chip 都找不到它。
	if (column.filterable) keys.add(column.key);
	return props.activeFilters.filter((filter) => keys.has(filter.key));
}
function filterable(column: UiTableColumn): boolean {
	return column.filterable === true || (column.filters?.length ?? 0) > 0;
}
const mobileSortable = computed(() => props.columns.filter((column) => column.sortable));
const mobileFilterable = computed(() => props.columns.filter(filterable));
const mobileSortValue = computed(() => {
	const sort = effectiveSort.value;
	return sort.key && sort.order ? sort.key + ":" + sort.order : "";
});
function mobileSort(event: Event): void {
	const [key, order] = String((event.target as HTMLSelectElement).value).split(":");
	const column = props.columns.find((candidate) => candidate.key === key);
	if (column && (order === "asc" || order === "desc")) changeSort(column, order);
}
function selectRow(key: string | number, checked: boolean) {
	if (props.selection === "single") emit("update:selectedKeys", checked ? [key] : []);
	else
		emit(
			"update:selectedKeys",
			checked ? [...new Set([...props.selectedKeys, key])] : props.selectedKeys.filter((selected) => selected !== key),
		);
}
function selectAll(checked: boolean) {
	const visibleKeys = new Set(rowKeys.value);
	emit(
		"update:selectedKeys",
		checked ? [...new Set([...props.selectedKeys, ...visibleKeys])] : props.selectedKeys.filter((key) => !visibleKeys.has(key)),
	);
}
function activateRow(event: KeyboardEvent, row: UiTableRow, index: number) {
	if (!props.rowClickable) return;
	event.preventDefault();
	emit("rowClick", row, index);
}
function clickRow(event: MouseEvent, row: UiTableRow, index: number): void {
	if (isTableRowInteractiveTarget(event)) return;
	emit("rowClick", row, index);
}
function ariaSort(column: UiTableColumn): "ascending" | "descending" | "none" | undefined {
	if (!column.sortable) return undefined;
	const state = sortState(column);
	return state === "asc" ? "ascending" : state === "desc" ? "descending" : "none";
}
let resizing: { key: string; startX: number; startWidth: number; maxWidth: number } | null = null;
function updateWidth(key: string, width: number) {
	const next = Math.max(40, Math.min(resizing?.maxWidth ?? 600, Math.round(width)));
	if (!props.columnWidths) internalWidths[key] = next;
	emit("columnResize", key, next);
	emit("update:columnWidths", { ...(props.columnWidths ?? {}), [key]: next });
}
/** 0 表示交回自适应：调用方的宽度表里删掉这一列，窗口变化时它重新参与分配。 */
function clearWidth(key: string) {
	if (!props.columnWidths) delete internalWidths[key];
	const next = { ...(props.columnWidths ?? {}) };
	delete next[key];
	emit("columnResize", key, 0);
	emit("update:columnWidths", next);
}
function beginResize(event: PointerEvent, column: UiTableColumn) {
	if (!props.resizable) return;
	event.preventDefault();
	event.stopPropagation();
	const th = (event.currentTarget as HTMLElement).closest("th");
	resizing = {
		key: column.key,
		startX: event.clientX,
		startWidth: columnWidth(column) ?? th?.getBoundingClientRect().width ?? 120,
		maxWidth: column.maxWidth ?? 600,
	};
	document.addEventListener("pointermove", moveResize);
	document.addEventListener("pointerup", stopResize, { once: true });
}
function moveResize(event: PointerEvent) {
	if (!resizing) return;
	updateWidth(resizing.key, resizing.startWidth + event.clientX - resizing.startX);
}
function stopResize() {
	resizing = null;
	document.removeEventListener("pointermove", moveResize);
	document.removeEventListener("pointerup", stopResize);
}
function resetWidth(column: UiTableColumn) {
	// 自适应表格没有固定宽度可回退，清掉手动宽度后重新参与分配。
	if (typeof column.width !== "number") {
		clearWidth(column.key);
		return;
	}
	if (!props.columnWidths) delete internalWidths[column.key];
	emit("columnResize", column.key, column.width);
	emit("update:columnWidths", { ...(props.columnWidths ?? {}), [column.key]: column.width });
}
</script>

<template>
	<div
		class="ui-table-wrapper"
		:class="[
			'ui-table-wrapper--' + appearance,
			mobileCards && 'ui-table-wrapper--' + cardLayout,
			{ 'ui-table-wrapper--compact': compact, 'ui-table-wrapper--mobile-cards': mobileCards },
		]"
		:aria-busy="loading || undefined"
	>
		<UiActiveFilters
			v-if="activeFilters.length"
			:filters="activeFilters"
			:layout="filterLayout"
			@remove="(key, value) => emit('removeFilter', key, value)"
			@clear="emit('clearFilters')"
		/>
		<div v-if="mobileCards && (mobileSortable.length || mobileFilterable.length)" class="ui-table__mobile-bar">
			<label v-if="mobileSortable.length" class="ui-table__mobile-sort">
				<span class="ui-table__mobile-sort-label">{{ t("Sort") }}</span>
				<select class="ui-table__mobile-sort-select" :value="mobileSortValue" @change="mobileSort">
					<option value="" disabled>{{ t("Choose a column…") }}</option>
					<template v-for="column in mobileSortable" :key="column.key">
						<option :value="column.key + ':asc'">{{ column.label }} {{ t("(A→Z)") }}</option>
						<option :value="column.key + ':desc'">{{ column.label }} {{ t("(Z→A)") }}</option>
					</template>
				</select>
			</label>
			<div v-if="mobileFilterable.length" class="ui-table__mobile-filters">
				<div v-for="column in mobileFilterable" :key="column.key" class="ui-table__mobile-filter">
					<span class="ui-table__mobile-filter-label">{{ column.label }}</span>
					<UiHeaderFilterButton
						:label="column.label"
						:fields="column.filters ?? []"
						:active="filtersForColumn(column)"
						@change="emit('filterChange', $event)"
					>
						<template v-if="$slots['mobile-filter-' + column.key]" #default="{ close, session }">
							<slot :name="'mobile-filter-' + column.key" :column="column" :close="close" :session="session" />
						</template>
					</UiHeaderFilterButton>
				</div>
			</div>
		</div>
		<div class="ui-table-frame">
			<UiColumnScroll v-if="scrollLimit > 4 && frameWidth > 0" :viewport="frameWidth" :limit="scrollLimit" :scroller="scroller" />
			<div ref="scroller" class="ui-table-scroll" :style="scrollStyle">
				<table
					class="ui-table"
					:class="{
						'ui-table--sticky': stickyHeader,
						'ui-table--fixed': fixedLayout,
						'ui-table--cards': mobileCards,
					}"
					:style="{ minWidth: typeof tableMinWidth === 'number' ? tableMinWidth + 'px' : tableMinWidth }"
				>
					<thead ref="header" :class="{ 'ui-table__virtual-header': virtual && bodyMaxHeight == null }">
						<tr>
							<th v-if="selection" scope="col" class="ui-table__selection">
								<UiCheckbox
									v-if="selection === 'multiple'"
									:model-value="allSelected"
									:indeterminate="someSelected && !allSelected"
									:label="t('Select all rows')"
									@update:model-value="selectAll"
								/>
							</th>
							<th
								scope="col"
								v-for="column in columns"
								:key="column.key"
								:class="{
									'ui-table__cell--ellipsis': column.ellipsis,
									'ui-table__cell--sticky-left': column.sticky === 'left',
									'ui-table__cell--sticky-right': column.sticky === 'right',
								}"
								:style="{
									width: columnWidth(column) == null ? column.width : columnWidth(column) + 'px',
									maxWidth: column.maxWidth == null ? undefined : column.maxWidth + 'px',
									textAlign: column.align,
								}"
								:aria-sort="ariaSort(column)"
							>
								<div class="ui-table__header">
									<UiTableSortLabel
										v-if="column.sortable"
										:label="column.label"
										:state="sortState(column) ?? false"
										:initial="column.initialSortOrder ?? 'asc'"
										:allow-clear="sortClearable"
										@change="changeSort(column, $event)"
									>
										<slot :name="'header-' + column.key" :column="column">{{ column.label }}</slot>
									</UiTableSortLabel>
									<span v-else class="ui-table__header-label" :title="column.label"
										><slot :name="'header-' + column.key" :column="column">{{ column.label }}</slot></span
									>
									<UiPopover v-if="column.tooltip" :content="column.tooltip"
										><UiIcon name="InfoCircleOutlined" class="ui-table__info"
									/></UiPopover>
									<UiHeaderFilterButton
										v-if="filterable(column)"
										:label="column.label"
										:fields="column.filters ?? []"
										:active="filtersForColumn(column)"
										@change="emit('filterChange', $event)"
									>
										<template v-if="$slots['filter-' + column.key]" #default="{ close, session }">
											<slot :name="'filter-' + column.key" :column="column" :close="close" :session="session" />
										</template>
									</UiHeaderFilterButton>
								</div>
								<span
									v-if="resizable"
									class="ui-table__resizer"
									aria-hidden="true"
									@pointerdown="beginResize($event, column)"
									@click.stop
									@dblclick.stop="resetWidth(column)"
								/>
							</th>
						</tr>
					</thead>
					<tbody ref="tableBody">
						<tr v-if="loading" class="ui-table__state">
							<td :colspan="colspan">
								<div class="ui-table__status" role="status" :style="{ width: frameWidth ? frameWidth + 'px' : undefined }">
									<slot name="loading">{{ loadingText ?? t("Loading...") }}</slot>
								</div>
							</td>
						</tr>
						<template v-else>
							<tr v-if="virtual && virtualWindow.top > 0" class="ui-table__spacer" aria-hidden="true">
								<td :colspan="colspan" :style="{ height: virtualWindow.top + 'px', padding: 0, border: 0 }"></td>
							</tr>
							<template v-if="$slots.row">
								<slot
									v-for="(row, index) in renderedRows"
									:key="keyForRow(row, renderedIndex(index))"
									name="row"
									:row="row"
									:index="renderedIndex(index)"
								/>
							</template>
							<template v-else>
								<tr
									v-for="(row, index) in renderedRows"
									:key="keyForRow(row, renderedIndex(index))"
									class="ui-table__row"
									:class="{
										'ui-table__row--selected': selected.has(keyForRow(row, renderedIndex(index))),
										'ui-table__row--clickable': rowClickable,
									}"
									:tabindex="rowClickable ? 0 : undefined"
									@keydown.enter.self="rowClickable && emit('rowClick', row, renderedIndex(index))"
									@keydown.space.self="activateRow($event, row, renderedIndex(index))"
									@click="clickRow($event, row, renderedIndex(index))"
								>
									<td v-if="selection" class="ui-table__selection" :data-label="t('Select')" @click.stop>
										<UiCheckbox
											:model-value="selected.has(keyForRow(row, renderedIndex(index)))"
											:label="
												selectionLabel
													? selectionLabel(row, renderedIndex(index))
													: t('Select row') + ' ' + (renderedIndex(index) + 1)
											"
											@update:model-value="selectRow(keyForRow(row, renderedIndex(index)), $event)"
										/>
									</td>
									<td
										v-for="column in columns"
										:key="column.key"
										:class="[
											column.cellClass,
											{
												'ui-table__cell--sticky-left': column.sticky === 'left',
												'ui-table__cell--ellipsis': column.ellipsis,
												'ui-table__cell--sticky-right': column.sticky === 'right',
											},
										]"
										:style="{ textAlign: column.align }"
										:data-label="column.label"
									>
										<slot
											:name="'cell-' + column.key"
											:row="row"
											:value="readTableValue(row, column)"
											:index="renderedIndex(index)"
											>{{ displayTableValue(readTableValue(row, column)) }}</slot
										>
									</td>
								</tr>
							</template>
							<tr v-if="virtual && virtualWindow.bottom > 0" class="ui-table__spacer" aria-hidden="true">
								<td :colspan="colspan" :style="{ height: virtualWindow.bottom + 'px', padding: 0, border: 0 }"></td>
							</tr>
						</template>
						<tr v-if="!loading && !visibleRows.length" class="ui-table__state">
							<td :colspan="colspan">
								<div class="ui-table__status" role="status" :style="{ width: frameWidth ? frameWidth + 'px' : undefined }">
									<slot name="empty"><UiEmptyState compact :description="emptyDescription" /></slot>
								</div>
							</td>
						</tr>
					</tbody>
				</table>
			</div>
		</div>
	</div>
</template>
