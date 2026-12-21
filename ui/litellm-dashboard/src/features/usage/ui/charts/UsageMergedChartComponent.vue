<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import "../../styles/UsageChartsStyles.css";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import VChart from "vue-echarts";
import { use } from "echarts/core";
import { SVGRenderer } from "echarts/renderers";
import { CustomChart } from "echarts/charts";
use([SVGRenderer, CustomChart]);
import { chartValue, usageColors, type ChartRow } from "../../logic/UsageChartLogic";
import { usageMergedGeometry } from "../../logic/UsageMergedGeometryLogic";
import { measureUsageTickText } from "../../render/UsageTickTextRender";
import { usageChartRowAt, usageCategoryCoordinate } from "../../logic/UsageChartPointerLogic";
import { isNoDataRow } from "../../logic/UsageEmptyDaysLogic";

/**
 * 「上柱 + 下细带」的合并日图：上半画 token 的堆叠柱，下半把花费画成按实体分色的平滑流量带。
 *
 * 两张图本来并排放着，读者要在同一段时间上来回对照「这个模型用了多少 token、又花了多少钱」。
 * 合到一张里之后两套量级仍各占一条刻度：token 是十亿级、花费是百美元级，共用一根轴会把
 * 花费压成贴着零线的平线。
 *
 * 为什么不做成两张图上下拼：那样只是把两张卡挤进一个框，读者仍要分别看两套图例；合成
 * 一张后图例只有一份，悬浮时同一天的两个指标在同一块浮层里并排给出。
 *
 * 为什么柱与带不互相叠：19 个实体的半透明带压在柱子上，两种形状互相污染，谁也看不清。
 * 分成两块楼层之后，带子仍然保留「按实体堆叠」的读法，柱子保持原来的整洁外观。
 */
const props = withDefaults(
	defineProps<{
		/** 按日期升序的行；缺日期的行由调用方先补齐（见 `padUsageRows`）。 */
		data: readonly ChartRow[];
		index: string;
		/** 上方柱子的系列，键名必须与 `data` 里的字段一致。 */
		categories: string[];
		/** 下方流量带的系列，通常是同一批实体在 spend 上的字段。 */
		bandCategories: string[];
		/** 上方柱子的颜色，与 `categories` 一一对应。 */
		colors: string[];
		/** 下方流量带的颜色，与 `bandCategories` 一一对应。 */
		bandColors: string[];
		/** 聚光到某个系列；其它系列降低透明度，不隐藏以防改变堆叠合计。 */
		focused?: string | null;
		height?: number;
		yAxisWidth?: number;
		/** 上方楼层的刻度文案。 */
		format: (value: number) => string;
		/** 下方楼层的刻度文案。 */
		bandFormat: (value: number) => string;
	}>(),
	{
		height: 380,
		yAxisWidth: 76,
		focused: null,
	},
);
const root = ref<HTMLElement>(),
	width = ref(0);
let observer: ResizeObserver | undefined;
function measure() {
	const element = root.value;
	if (element) width.value = element.clientWidth;
}
onMounted(() => {
	measure();
	if (!root.value) return;
	observer = new ResizeObserver(measure);
	observer.observe(root.value);
});
onBeforeUnmount(() => observer?.disconnect());
const geometry = computed(() =>
	usageMergedGeometry({
		data: props.data,
		index: props.index,
		categories: props.categories,
		bandCategories: props.bandCategories,
		width: width.value,
		height: props.height,
		yAxisWidth: props.yAxisWidth,
		showXAxis: true,
		format: props.format,
		bandFormat: props.bandFormat,
		measureText: measureUsageTickText,
	}),
);
const palette = computed(() => props.colors.map((color) => usageColors[color] ?? color)),
	bandPalette = computed(() => props.bandColors.map((color) => usageColors[color] ?? color));
/**
 * 带子的颜色按**实体**取，不按名次取。
 *
 * 柱子按 token 榜排、带子按花费榜排，两个榜单的名次几乎不会一致：拿带子的序号去查柱子
 * 的颜色表，等于把一个模型的名字配给了另一个模型的颜色，同一张图里上下两层就对不上号。
 * 调用方传进来的两份颜色表各自已经按实体对齐（同实体在两榜同色）。
 */
function bandColor(seriesIndex: number): string {
	return bandPalette.value[seriesIndex] ?? palette.value[seriesIndex % Math.max(1, palette.value.length)] ?? "#94a3b8";
}
function focusedDimmed(label: string): boolean {
	return Boolean(props.focused && props.focused !== label);
}
/**
 * 柱子只有最上面那段带圆角。
 *
 * ECharts 的 rect 没有圆角参数，这里用一条自带圆角的路径代替：整摞柱子的顶边是圆的，
 * 中间各段仍是方块，看起来才像一根柱子而不是一叠积木。
 */
function barPath(x: number, y: number, w: number, h: number, rounded: boolean): string {
	const radius = rounded ? Math.max(0, Math.min(3, w / 2, h)) : 0;
	if (!radius) return `M${x},${y}h${w}v${h}h${-w}Z`;
	return `M${x},${y + h}L${x},${y + radius}Q${x},${y} ${x + radius},${y}L${x + w - radius},${y}Q${x + w},${y} ${x + w},${y + radius}L${x + w},${y + h}Z`;
}
const option = computed(() => {
	const layout = geometry.value;
	if (!layout.bars.length && !layout.bands.length) return { animation: false, series: [] };
	return {
		animation: false,
		series: [
			...props.categories.map((key, seriesIndex) => ({
				name: key,
				type: "custom" as const,
				coordinateSystem: "none" as const,
				emphasis: { disabled: true },
				data: props.data.map((row, rowIndex) => [rowIndex, chartValue(row, key) ?? 0]),
				renderItem: (params: { dataIndex: number }) => {
					const bar = layout.bars.find((entry) => entry.rowIndex === params.dataIndex && entry.seriesIndex === seriesIndex);
					if (!bar) return undefined;
					return {
						type: "path",
						emphasisDisabled: true,
						shape: { pathData: barPath(bar.x, bar.y, bar.width, bar.height, Boolean(bar.roundedTop)) },
						style: {
							fill: palette.value[seriesIndex % Math.max(1, palette.value.length)],
							opacity: focusedDimmed(key) ? 0.16 : 1,
						},
					};
				},
			})),
			// 带子是一整条闭合路径，一个系列一条，不再按天分项。
			...layout.bands.map((band) => ({
				name: band.label,
				type: "custom" as const,
				coordinateSystem: "none" as const,
				emphasis: { disabled: true },
				data: [[band.seriesIndex, 0]],
				renderItem: () => ({
					type: "path",
					emphasisDisabled: true,
					shape: { pathData: band.path },
					// 白色细描边把相邻两条带分开，接缝不会糊成一片。
					style: {
						fill: bandColor(band.seriesIndex),
						stroke: "#fff",
						lineWidth: 1,
						lineJoin: "round",
						opacity: focusedDimmed(band.label) ? 0.16 : 1,
					},
				}),
			})),
			...(layout.totalPath
				? [
						{
							name: "total",
							type: "custom" as const,
							coordinateSystem: "none" as const,
							emphasis: { disabled: true },
							silent: true,
							data: [[0, 0]],
							renderItem: () => ({
								type: "path",
								emphasisDisabled: true,
								shape: { pathData: layout.totalPath },
								// 带子很薄时，花费的走势全靠这条线认。
								style: {
									fill: "none",
									stroke: "#0f172a",
									lineWidth: 1.4,
									lineJoin: "round",
									lineCap: "round",
									opacity: props.focused ? 0.3 : 0.75,
								},
							}),
						},
					]
				: []),
		],
	};
});
const hover = ref<{ rowIndex: number; row: ChartRow; x: number; y: number } | null>(null);
const tooltipBox = ref<HTMLElement>();
function plotPointer(event: MouseEvent) {
	const bounds = root.value?.getBoundingClientRect(),
		layout = geometry.value;
	if (!bounds || !layout) return;
	const x = event.clientX - bounds.left,
		y = event.clientY - bounds.top,
		rowIndex = usageChartRowAt(layout, props.data.length, x, y, layout.positions);
	if (rowIndex === null) {
		hover.value = null;
		return;
	}
	hover.value = {
		rowIndex,
		row: props.data[rowIndex]!,
		x: bounds.left + usageCategoryCoordinate(layout, props.data.length, rowIndex, layout.positions),
		y: bounds.top + layout.bandsFloor.top,
	};
}
function leave() {
	hover.value = null;
}
const tooltipPosition = computed(() => {
	const point = hover.value;
	if (!point) return {};
	const bounds = root.value?.getBoundingClientRect(),
		origin = bounds?.left ?? 0,
		tooltipWidth = tooltipBox.value?.getBoundingClientRect().width ?? 0;
	let left = point.x - origin + 12;
	// 靠近右边缘时翻到指针左边，浮层不会顶出卡片。
	if (bounds && left + tooltipWidth > bounds.width) left = point.x - origin - 12 - tooltipWidth;
	return { left: origin + "px", top: point.y + "px", transform: `translate(${Math.max(0, left)}px,0px)` };
});
const cursor = computed(() => {
	const layout = geometry.value,
		point = hover.value;
	if (!layout || !point) return null;
	const coordinate = usageCategoryCoordinate(layout, props.data.length, point.rowIndex, layout.positions),
		band = usageSlotBand(layout);
	return { x: coordinate - band / 2, y: layout.top, width: band, height: layout.plotHeight };
});
/** 悬停底色与十字线共用柱子槽宽，两块楼层一起被照亮。 */
function usageSlotBand(layout: { positions: number[]; plotWidth: number }): number {
	const first = layout.positions[0],
		second = layout.positions[1];
	return second !== undefined && first !== undefined ? Math.abs(second - first) : layout.plotWidth;
}
/**
 * 某天没有数据时整列是灰的，浮层也只说 No data。
 *
 * 花费为 0 与「当天没有请求」在图上差别很大：前者有一条贴着零线的带子，后者整列留灰。
 */
const noData = computed(() => Boolean(hover.value && isNoDataRow(hover.value.row)));
</script>
<template>
	<div ref="root" class="usage-chart usage-merged-chart" :style="{ height: height + 'px' }" @mouseleave="leave" @mousemove="plotPointer">
		<svg
			v-if="geometry && data.length"
			class="usage-merged-axes"
			:width="geometry.width"
			:height="geometry.height"
			:viewBox="`0 0 ${geometry.width} ${geometry.height}`"
			aria-hidden="true"
		>
			<g fill="none" stroke="#e5e7eb"><line v-for="(line, lineIndex) in geometry.grid" :key="lineIndex" v-bind="line" /></g>
			<g fill="#6b7280" font-size="12">
				<text
					v-for="(tick, tickIndex) in [...geometry.xTicks, ...geometry.yTicks]"
					:key="tickIndex"
					:x="tick.x"
					:y="tick.y"
					:transform="tick.transform"
					:text-anchor="tick.anchor"
				>
					<tspan :x="tick.x" :dy="tick.dy">{{ tick.text }}</tspan>
				</text>
			</g>
			<g fill="#9ca3af" font-size="10" letter-spacing="0.08em">
				<text v-for="label in geometry.panelLabels" :key="label.text" :x="label.x" :y="label.y" :text-anchor="label.anchor">
					{{ label.text }}
				</text>
			</g>
		</svg>
		<svg v-if="cursor && geometry" class="usage-chart-cursor" :width="geometry.width" :height="geometry.height" aria-hidden="true">
			<rect :x="cursor.x" :y="cursor.y" :width="cursor.width" :height="cursor.height" fill="#d1d5db" opacity="0.15" />
		</svg>
		<!-- 没有数据的日子在图上不是空白：整列画灰带并写 No data，读者才不会把它当成 0。 -->
		<svg
			v-if="geometry && data.length"
			class="usage-chart-no-data"
			:width="geometry.width"
			:height="geometry.height"
			aria-hidden="true"
		>
			<g v-for="band in geometry.categoryBands" :key="band.index">
				<template v-if="isNoDataRow(data[band.index] ?? {})">
					<rect :x="band.x" :y="band.y" :width="band.width" :height="band.height" fill="#f3f4f6" />
					<text
						v-if="band.width >= 56"
						:x="band.x + band.width / 2"
						:y="band.labelY"
						text-anchor="middle"
						fill="#9ca3af"
						font-size="11"
						dy="0.355em"
					>
						{{ t("No data") }}
					</text>
				</template>
			</g>
		</svg>
		<VChart :option="option" :init-options="{ renderer: 'svg' }" autoresize />
		<div v-if="!data.length" class="usage-chart-empty">{{ t("No data") }}</div>
		<Teleport to="body">
			<div
				v-if="hover"
				ref="tooltipBox"
				class="usage-chart-tooltip usage-chart-tooltip--custom usage-chart-tooltip--merged"
				:style="tooltipPosition"
			>
				<slot name="tooltip" :row="hover.row" :no-data="noData" />
			</div>
		</Teleport>
	</div>
</template>
<style>
.usage-merged-axes,
.usage-merged-chart .usage-chart-cursor,
.usage-merged-chart .usage-chart-no-data {
	position: absolute;
	inset: 0;
	pointer-events: none;
	max-width: none;
}
</style>
