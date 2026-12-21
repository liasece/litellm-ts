<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import "../../styles/UsageChartsStyles.css";
import { computed, onBeforeUnmount, onMounted, ref, useSlots, watch } from "vue";
import VChart from "vue-echarts";
import { use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { CustomChart } from "echarts/charts";
import { chartValue, usageColors, type ChartRow } from "../../logic/UsageChartLogic";
use([SVGRenderer, CustomChart]);
import { usageBarGeometry } from "../../logic/UsageBarGeometryLogic";
import { measureUsageTickText } from "../../render/UsageTickTextRender";
import UsageBarAxes from "./UsageBarAxesComponent.vue";
import UsageChartLegend from "./UsageChartLegendComponent.vue";
import UsageDonutChart from "./UsageDonutChartComponent.vue";
import UsageDefaultTooltip from "./UsageDefaultTooltipComponent.vue";
import { usageChartRowAt, usageCategoryCoordinate } from "../../logic/UsageChartPointerLogic";
import { isNoDataRow } from "../../logic/UsageEmptyDaysLogic";
import { usageLineGeometry } from "../../logic/UsageLineGeometryLogic";
import { usageLineSeries, usageSecondaryLineSeries } from "../../logic/UsageLineSeriesLogic";
import { usageRankingViewport, usageDrawingPoint } from "../../logic/UsageRankingViewportLogic";
import UsageChartDrawingLayer from "../../render/UsageChartDrawingLayerRender";
const props = withDefaults(
	defineProps<{
		data: readonly ChartRow[];
		index: string;
		categories: string[];
		colors?: string[];
		kind?: "bar" | "line" | "area" | "donut";
		curve?: "linear" | "natural";
		connectNulls?: boolean;
		horizontal?: boolean;
		height?: number;
		yAxisWidth?: number;
		legend?: boolean;
		legendHeight?: number;
		stack?: boolean;
		format?: (value: number) => string;
		ranking?: boolean;
		tooltipTone?: "light" | "dark";
		showXAxis?: boolean;
		xAxisLabelAngle?: number;
		modelTooltip?: boolean;
		secondaryCategories?: string[];
		secondaryMax?: number;
		secondaryFormat?: (value: number) => string;
		secondaryColors?: string[];
		secondaryDashed?: boolean;
		/** 启用按系列不同的线型（目前用于命中率图，图例必须显示同样的线型）。 */
		lineDashes?: boolean;
		/** 聚光到某个系列；其它系列降低透明度以保留总量与上下文，不改变堆叠合计。 */
		focused?: string | null;
	}>(),
	{
		colors: () => ["cyan"],
		kind: "bar",
		curve: "linear",
		tooltipTone: "light",
		showXAxis: true,
		xAxisLabelAngle: 0,
		modelTooltip: false,
		height: 320,
		yAxisWidth: 56,
		legendHeight: 60,
		format: (v: number) => v.toLocaleString(),
		secondaryCategories: () => [],
		secondaryMax: 100,
		secondaryFormat: (v: number) => v + "%",
		secondaryColors: () => ["amber"],
		secondaryDashed: true,
		lineDashes: false,
		focused: null,
	},
);
const emit = defineEmits<{ select: [row: ChartRow] }>();
const chartInitOptions = { renderer: "svg" as const };
const root = ref<HTMLElement>(),
	hover = ref<{ row: ChartRow; rowIndex: number; x: number; y: number; transform?: string } | null>(null);
const slots = useSlots(),
	tooltipBox = ref<HTMLElement>();
const width = ref(0),
	viewportSize = ref({ width: 0, height: 0 });
/** 手机端排行榜每行至少容纳一条柱子加注释，否则柱子会压住类目名和数值注释。 */
const RANKING_ROW = 22,
	RANKING_CHROME = 38,
	RANKING_MIN = 150;
let observer: ResizeObserver | undefined;
const narrow = ref(false);
let media: MediaQueryList | undefined;
function syncNarrow(event?: MediaQueryListEvent) {
	narrow.value = event ? event.matches : Boolean(media?.matches);
}
let lastPointer: Pick<MouseEvent, "clientX" | "clientY"> | null = null;
function measureChart() {
	const element = root.value;
	if (!element) return;
	width.value = element.clientWidth;
	const bounds = element.getBoundingClientRect();
	viewportSize.value = { width: bounds.width, height: bounds.height };
}
onMounted(() => {
	if (root.value) {
		measureChart();
		observer = new ResizeObserver(measureChart);
		observer.observe(root.value);
	}
	if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
		media = window.matchMedia("(max-width: 767px)");
		syncNarrow();
		media.addEventListener("change", syncNarrow);
	}
});
onBeforeUnmount(() => {
	observer?.disconnect();
	media?.removeEventListener("change", syncNarrow);
});
const chartHeight = computed(() => {
	if (!props.ranking || !narrow.value) return props.height;
	return Math.max(props.height, props.data.length * RANKING_ROW + RANKING_CHROME, RANKING_MIN);
});
const lineGeometry = computed(() =>
	["area", "line"].includes(props.kind)
		? usageLineGeometry({
				...props,
				height: chartHeight.value,
				width: width.value,
				legendHeight: props.legend ? props.legendHeight : 0,
				rightAxisWidth: props.secondaryCategories.length ? 48 : 0,
				measureText: measureUsageTickText,
			})
		: null,
);
const geometry = computed(() =>
	props.kind === "bar"
		? usageBarGeometry({
				...props,
				height: chartHeight.value,
				width: width.value,
				legendHeight: props.legend ? props.legendHeight : 0,
				measureText: measureUsageTickText,
			})
		: (lineGeometry.value?.axes ?? null),
);
const rankingViewport = computed(() =>
	props.ranking && geometry.value
		? usageRankingViewport(geometry.value.width, geometry.value.height, viewportSize.value.width, viewportSize.value.height)
		: null,
);
watch(
	[geometry, rankingViewport],
	() => {
		if (lastPointer) plotPointer(lastPointer);
	},
	{ flush: "post" },
);
/**
 * 没有数据的日期在图上不是空白：按类目槽位画浅灰竖带，并写 No data。
 *
 * 连续的空日期合并成一段，只标一次；否则一个只用过一天、范围却选了 30 天的新 key 会得到
 * 29 个并排的 “No data”，比空白更难读。
 */
const noDataBands = computed(() => {
	const layout = geometry.value;
	// 隐藏分支（v-show 的另一个 tab）宽度为 0，此时槽位是负的，画出来只是垃圾 DOM。
	if (!layout || layout.horizontal || layout.ranking || layout.plotWidth <= 0) return [];
	const spans: { x: number; y: number; width: number; height: number }[] = [];
	for (const band of layout.categoryBands) {
		if (!isNoDataRow(props.data[band.index] ?? {})) continue;
		const previous = spans[spans.length - 1];
		// 半个像素的容差：相邻槽位的边界是浮点算出来的。
		if (previous && Math.abs(previous.x + previous.width - band.x) < 0.5) previous.width += band.width;
		else spans.push({ x: band.x, y: band.y, width: band.width, height: band.height });
	}
	return spans;
});
/** 灰带太窄时只留底色，文字会挤在一起反而看不清是哪一天。 */
const NO_DATA_LABEL_MIN = 56;
const palette = computed(() => props.colors.map((c) => usageColors[c] ?? c));
const secondaryPalette = computed(() => props.secondaryColors.map((c) => usageColors[c] ?? c));
const option = computed(() => {
	if (lineGeometry.value) {
		const series: object[] = usageLineSeries(lineGeometry.value, palette.value, props.kind === "area", {
			dashes: props.lineDashes,
			focused: props.focused,
		});
		if (lineGeometry.value.secondarySeries.length)
			series.push(...usageSecondaryLineSeries(lineGeometry.value, secondaryPalette.value, props.secondaryDashed));
		return { animation: false, series };
	}
	if (geometry.value) {
		const layout = geometry.value;
		return {
			animation: false,
			series: props.categories.map((key, seriesIndex) => ({
				name: key,
				type: "custom",
				coordinateSystem: "none",
				emphasis: { disabled: true },
				data: props.data.map((row, rowIndex) => [rowIndex, chartValue(row, key) ?? 0]),
				renderItem: (params: { dataIndex: number }) => {
					const bar = layout.bars.find((bar) => bar.rowIndex === params.dataIndex && bar.seriesIndex === seriesIndex);
					return bar
						? {
								type: "rect",
								emphasisDisabled: true,
								shape: { x: bar.x, y: bar.y, width: bar.width, height: bar.height },
								style: {
									fill: palette.value[seriesIndex % palette.value.length],
									opacity: props.focused && props.focused !== key ? 0.16 : 1,
								},
							}
						: undefined;
				},
			})),
		};
	}
	return { animation: false, series: [] };
});
const tooltipPosition = computed(() => {
	const point = hover.value;
	if (!point) return {};
	const bounds = root.value?.getBoundingClientRect();
	if (props.ranking) return { left: point.x + "px", top: point.y + "px", transform: point.transform };

	const origin = bounds?.left ?? 0,
		tooltipWidth = tooltipBox.value?.getBoundingClientRect().width ?? 0;
	let left = point.x - origin + 10;
	if (bounds && left + tooltipWidth > bounds.width) left = point.x - origin - 10 - tooltipWidth;
	// The original tooltip uses a translated child; preserve its fractional placement.
	return { left: origin + "px", top: point.y + "px", transform: `translate(${Math.max(0, left)}px,0px)` };
});
const cursor = computed(() => {
	if (!geometry.value || !hover.value) return null;
	const layout = geometry.value,
		coordinate = usageCategoryCoordinate(layout, props.data.length, hover.value.rowIndex, lineGeometry.value?.positions);
	if (lineGeometry.value) return { kind: "line", x: coordinate, y: layout.top, width: 0, height: layout.plotHeight };
	const band = (layout.horizontal ? layout.plotHeight : layout.plotWidth - 40) / props.data.length;
	return layout.horizontal
		? { kind: "bar", curve: "linear", x: layout.left, y: coordinate - band / 2, width: layout.plotWidth, height: band }
		: { kind: "bar", curve: "linear", x: coordinate - band / 2, y: layout.top, width: band, height: layout.plotHeight };
});
function plotPointer(event: Pick<MouseEvent, "clientX" | "clientY">) {
	lastPointer = { clientX: event.clientX, clientY: event.clientY };
	const bounds = root.value?.getBoundingClientRect(),
		layout = geometry.value;
	if (!bounds || !layout) return;
	const point = usageDrawingPoint(rankingViewport.value, event.clientX - bounds.left, event.clientY - bounds.top);
	const rowIndex = usageChartRowAt(layout, props.data.length, point.x, point.y, lineGeometry.value?.positions);
	if (rowIndex === null) {
		hover.value = null;
		return;
	}
	const coordinate = usageCategoryCoordinate(layout, props.data.length, rowIndex, lineGeometry.value?.positions);
	if (props.ranking) {
		const viewport = root.value?.parentElement?.getBoundingClientRect() ?? bounds,
			// The original HTML portal is anchored in unscaled Recharts coordinates.
			x = bounds.left + Math.round(event.clientX - bounds.left) / (rankingViewport.value?.pointerScale ?? 1),
			y = bounds.top + coordinate;
		const left = x > viewport.left + (viewport.width * 2) / 3,
			above = y > viewport.top + viewport.height / 2;
		hover.value = {
			row: props.data[rowIndex],
			rowIndex,
			x: x + (left ? -8 : 8),
			y: y + (above ? -8 : 8),
			transform: `translate(${left ? "-100%" : "0"},${above ? "-100%" : "0"})`,
		};
	} else hover.value = { row: props.data[rowIndex], rowIndex, x: bounds.left + coordinate, y: bounds.top };
}
function leavePlot() {
	lastPointer = null;
	hover.value = null;
}
function pointer(params: unknown) {
	const event = params as { dataIndex?: number; event?: { event?: MouseEvent; offsetX?: number; offsetY?: number } };
	if (event.dataIndex === undefined || !props.data[event.dataIndex]) return;
	const mouse = event.event?.event,
		bounds = root.value?.getBoundingClientRect();
	if (mouse) {
		plotPointer(mouse);
		return;
	}
	hover.value = {
		row: props.data[event.dataIndex],
		rowIndex: event.dataIndex,
		x: (bounds?.left ?? 0) + (event.event?.offsetX ?? 0),
		y: (bounds?.top ?? 0) + (event.event?.offsetY ?? 0),
	};
}
function select(params: unknown) {
	const index = (params as { dataIndex: number }).dataIndex;
	if (props.data[index]) emit("select", props.data[index]);
}
</script>
<template>
	<UsageDonutChart
		v-if="kind === 'donut'"
		class="usage-chart"
		:data="data"
		:index="index"
		:category="categories[0]"
		:colors="palette"
		:height="height"
		:format="format"
		@select="emit('select', $event)"
	/>
	<div
		v-else
		ref="root"
		class="usage-chart"
		:style="{ height: chartHeight + 'px' }"
		@mouseleave="leavePlot"
		@mouseenter="plotPointer"
		@mousemove="plotPointer"
	>
		<UsageChartDrawingLayer :active="Boolean(ranking)" :viewport="rankingViewport">
			<svg
				v-if="noDataBands.length && geometry"
				class="usage-chart-no-data"
				:width="geometry.width"
				:height="geometry.height"
				aria-hidden="true"
			>
				<g v-for="(band, spanIndex) in noDataBands" :key="spanIndex">
					<rect :x="band.x" :y="band.y" :width="band.width" :height="band.height" fill="#f3f4f6" />
					<text
						v-if="band.width >= NO_DATA_LABEL_MIN"
						:x="band.x + band.width / 2"
						:y="band.y + band.height / 2"
						text-anchor="middle"
						fill="#9ca3af"
						font-size="11"
						dy="0.355em"
					>
						{{ t("No data") }}
					</text>
				</g>
			</svg>
			<UsageBarAxes v-if="geometry && data.length" :geometry="geometry" />
			<UsageChartLegend v-if="!ranking && legend && data.length" :categories="categories" :colors="palette" />
			<svg v-if="cursor && geometry" class="usage-chart-cursor" :width="geometry.width" :height="geometry.height" aria-hidden="true">
				<line
					v-if="cursor.kind === 'line'"
					:x1="cursor.x"
					:x2="cursor.x"
					:y1="cursor.y"
					:y2="cursor.y + cursor.height"
					stroke="#d1d5db"
				/>
				<rect
					v-else
					:x="cursor.x"
					:y="cursor.y"
					:width="cursor.width"
					:height="cursor.height"
					:fill="ranking ? '#ccc' : '#d1d5db'"
					:opacity="ranking ? 1 : 0.15"
				/>
			</svg>
			<VChart
				:option="option"
				:init-options="chartInitOptions"
				autoresize
				@mouseover="pointer"
				@mousemove="pointer"
				@globalout="hover = null"
				@click="select"
			/>
			<svg
				v-if="geometry && $slots.annotation"
				class="usage-chart-annotations"
				:width="geometry.width"
				:height="geometry.height"
				:viewBox="`0 0 ${geometry.width} ${geometry.height}`"
				aria-hidden="true"
			>
				<foreignObject
					v-for="bar in geometry.bars.filter((bar) => bar.seriesIndex === 0)"
					:key="bar.rowIndex"
					:x="bar.x + 8"
					:y="bar.y"
					:width="58"
					:height="bar.height"
					><div class="usage-chart-annotation"><slot name="annotation" :row="bar.row" /></div
				></foreignObject>
			</svg>
		</UsageChartDrawingLayer>
		<UsageChartLegend v-if="ranking && legend && data.length" :categories="categories" :colors="palette" />
		<div v-if="!data.length" class="usage-chart-empty">{{ t("No data") }}</div>
		<Teleport to="body"
			><div
				v-if="hover"
				ref="tooltipBox"
				class="usage-chart-tooltip"
				:class="{
					'usage-chart-tooltip--ranking': ranking,
					'usage-chart-tooltip--dark': tooltipTone === 'dark',
					'usage-chart-tooltip--custom': Boolean(slots.tooltip),
				}"
				:style="tooltipPosition"
			>
				<div v-if="isNoDataRow(hover.row)" class="usage-chart-tooltip-no-data">
					<b>{{ chartValue(hover.row, index) }}</b>
					<p>{{ t("No data") }}</p>
				</div>
				<slot v-else name="tooltip" :row="hover.row"
					><UsageDefaultTooltip
						:row="hover.row"
						:index="index"
						:categories="categories"
						:colors="palette"
						:format="format"
						:compact="kind === 'area'"
						:model-tooltip="modelTooltip"
						:secondary-categories="secondaryCategories"
						:secondary-format="secondaryFormat"
						:secondary-colors="secondaryPalette"
				/></slot></div
		></Teleport>
	</div>
</template>

<style>
.usage-chart-annotations {
	position: absolute;
	inset: 0;
	pointer-events: none;
	max-width: none;
}
.usage-chart-annotation {
	display: flex;
	height: 100%;
	align-items: center;
	overflow: hidden;
	white-space: nowrap;
}
.usage-chart-annotation > span {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	color: #6b7280;
	font-size: 11px;
	line-height: 16.5px;
}
</style>
