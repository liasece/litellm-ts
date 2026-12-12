<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { use, graphic, type ComposeOption } from "echarts/core";
import { CustomChart, type CustomSeriesOption } from "echarts/charts";
import { SVGRenderer } from "echarts/renderers";
import VChart from "vue-echarts";
import {
	buildSpeedStrokeStops,
	formatTps,
	formatTtft,
	SPEED_TTFT_COLOR,
	speedStrokeColor,
	type SpeedChartRow,
} from "../logic/ModelSpeedLogic";
import { speedChartGeometry, speedTooltipPosition } from "../logic/SpeedChartGeometryLogic";
import { completeSpeedTickMeasurement, measureSpeedTickText } from "../render/SpeedChartTextRender";
import type { SpeedBucket } from "../support/SpeedModels";
import SpeedChartAxesComponent from "./SpeedChartAxesComponent.vue";
use([CustomChart, SVGRenderer]);
const props = defineProps<{
	rows: SpeedChartRow[];
	bucket: SpeedBucket;
	timezone: string;
	yMax: number;
	saturationTps: number;
	/** 右轴（TTFT）上限，单位秒；0 表示本页没有可测算的首字延迟。 */
	ttftMax: number;
	/** 横轴右端时刻（毫秒）：区间含今天时是「现在」，null 表示沿用最后一个桶。 */
	axisEnd?: number | null;
}>();
const root = ref<HTMLElement>(),
	tooltip = ref<HTMLElement>(),
	width = ref(0);
// 手机版需要更高的图和更大的轴标签；桌面版是 150px/10px，手机版取两倍高度。
const narrow = ref(false);
let media: MediaQueryList | undefined;
function syncNarrow(): void {
	narrow.value = Boolean(media?.matches);
}
const hover = ref<{ index: number; y: number } | null>(null),
	tooltipSize = ref({ width: 0, height: 0 });
// 曲线画的是中位数（row.tps / row.ttft），所以渐变与纵轴上限也都按中位数取值。
const values = computed(() => props.rows.flatMap((row) => (row.tps === null ? [] : [row.tps])));
const geometry = computed(() =>
	speedChartGeometry({
		rows: props.rows,
		bucket: props.bucket,
		timezone: props.timezone,
		maximum: props.yMax,
		ttftMaximum: props.ttftMax,
		width: width.value,
		measureLabel: measureSpeedTickText,
		height: narrow.value ? 300 : undefined,
		labelSize: narrow.value ? 12 : undefined,
		axisEnd: props.axisEnd ?? null,
	}),
);
let observer: ResizeObserver | undefined;
watch(
	root,
	(element) => {
		observer?.disconnect();
		if (!element) return;
		const measure = () => {
			width.value = element.clientWidth;
			hover.value = null;
			// Populate the first axis measurement cache before the original10px phase.
			void geometry.value;
			void nextTick(completeSpeedTickMeasurement);
		};
		measure();
		observer = new ResizeObserver(measure);
		observer.observe(element);
	},
	{ flush: "post" },
);
onMounted(() => {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
	media = window.matchMedia("(max-width: 767px)");
	syncNarrow();
	media.addEventListener("change", syncNarrow);
});
onBeforeUnmount(() => {
	observer?.disconnect();
	media?.removeEventListener("change", syncNarrow);
});
const option = computed<ComposeOption<CustomSeriesOption>>(() => {
	const layout = geometry.value;
	const gradient = new graphic.LinearGradient(
		0,
		0,
		0,
		1,
		buildSpeedStrokeStops(Math.min(...values.value), Math.max(...values.value), props.saturationTps),
	);
	// 每条曲线一个 custom 系列：renderItem 返回的图形在系列内绘制，两条线各自独立。
	const series: CustomSeriesOption[] = [
		{
			type: "custom",
			coordinateSystem: "none",
			data: [0],
			silent: true,
			renderItem: () => ({
				type: "group",
				children: [
					{
						type: "path",
						shape: { pathData: layout.path },
						style: { fill: "none", stroke: gradient, lineWidth: 2, lineCap: "butt", lineJoin: "miter" },
					},
				],
			}),
		},
	];
	// TTFT 用固定颜色而不是渐变：它与 TPS 方向相反，同一套「越红越快」的标尺会被读反。
	// 虚线加半透明，让实线的 TPS 始终是主曲线，TTFT 作为参照叠在同一张图上。
	if (layout.ttftMaximum > 0 && layout.ttftPath) {
		series.push({
			type: "custom",
			coordinateSystem: "none",
			data: [1],
			silent: true,
			renderItem: () => ({
				type: "group",
				children: [
					{
						type: "path",
						shape: { pathData: layout.ttftPath },
						style: {
							fill: "none",
							stroke: SPEED_TTFT_COLOR,
							lineWidth: 1.5,
							lineDash: [5, 4],
							lineCap: "butt",
							lineJoin: "miter",
							opacity: 0.55,
						},
					},
				],
			}),
		});
	}
	return { animation: false, series };
});
function move(event: MouseEvent) {
	const element = root.value;
	if (!element || !props.rows.length) return;
	const rect = element.getBoundingClientRect(),
		x = event.clientX - rect.left,
		y = event.clientY - rect.top;
	const layout = geometry.value;
	if (x < layout.left || x > layout.width - layout.right || y < layout.top || y > layout.height - layout.bottom) {
		hover.value = null;
		return;
	}
	let index = 0,
		distance = Infinity;
	for (let candidate = 0; candidate < layout.coordinates.length; candidate++) {
		const difference = Math.abs(layout.coordinates[candidate]! - x);
		if (difference < distance) {
			distance = difference;
			index = candidate;
		}
	}
	hover.value = { index, y };
}
const activeRow = computed(() => (hover.value ? props.rows[hover.value.index] : undefined));
// 十字准线的纵坐标取鼠标位置并夹在绘图区内：靠近上下边缘时线不会画到坐标轴外。
const crosshair = computed(() => {
	const layout = geometry.value,
		active = hover.value;
	if (!active) return undefined;
	return {
		x: layout.coordinates[active.index] ?? layout.left,
		y: Math.min(Math.max(active.y, layout.top), layout.height - layout.bottom),
	};
});
// 鼠标处的取值按所在纵轴的比例反算：左轴是 TPS，右轴是 TTFT 秒数。取整到轴刻度的
// 显示精度，读数才不会出现 412.8374 这类比曲线本身更精确的假精度。
const cursorValues = computed(() => {
	const marker = crosshair.value,
		layout = geometry.value;
	if (!marker) return undefined;
	const plotHeight = layout.height - layout.top - layout.bottom;
	if (!(plotHeight > 0)) return undefined;
	const ratio = (layout.height - layout.bottom - marker.y) / plotHeight;
	return {
		tps: Math.max(0, ratio * props.yMax),
		ttft: layout.ttftMaximum > 0 ? Math.max(0, ratio * layout.ttftMaximum) : null,
	};
});
watch(
	[tooltip, activeRow],
	async () => {
		await nextTick();
		const rect = tooltip.value?.getBoundingClientRect();
		if (rect) tooltipSize.value = { width: rect.width, height: rect.height };
	},
	{ flush: "post" },
);
const position = computed(() => {
	const layout = geometry.value,
		active = hover.value;
	if (!active) return undefined;
	const x = speedTooltipPosition(
		layout.coordinates[active.index] ?? layout.left,
		tooltipSize.value.width,
		layout.left,
		layout.width - layout.right,
	);
	const y = speedTooltipPosition(active.y, tooltipSize.value.height, layout.top, layout.height - layout.bottom);
	return { transform: "translate(" + x + "px," + y + "px)" };
});
watch(
	() => props.rows,
	() => {
		hover.value = null;
	},
);
</script>
<template>
	<div
		v-if="values.length"
		ref="root"
		class="speed-chart"
		:style="{ height: geometry.height + 'px' }"
		data-testid="model-speed-chart"
		@mousemove="move"
		@mouseleave="hover = null"
	>
		<SpeedChartAxesComponent
			v-if="width"
			:geometry="geometry"
			:cursor="crosshair"
			:cursor-values="cursorValues"
			:cursor-label="activeRow?.label"
		/>
		<VChart v-if="width" class="speed-chart-drawing" :option="option" :init-options="{ renderer: 'svg' }" autoresize />
		<svg
			v-if="width"
			class="speed-chart-dots"
			:width="width"
			:height="geometry.height"
			:viewBox="'0 0 ' + width + ' ' + geometry.height"
			aria-hidden="true"
		>
			<circle
				v-for="dot in geometry.dots"
				:key="dot.index"
				:cx="dot.x"
				:cy="dot.y"
				:r="rows.length > 80 ? 1.6 : 2.4"
				:fill="speedStrokeColor(dot.row.tps!, saturationTps)"
				stroke="none"
			/>
			<circle
				v-for="dot in geometry.ttftDots"
				:key="'ttft-' + dot.index"
				:cx="dot.x"
				:cy="dot.y"
				:r="rows.length > 80 ? 1.2 : 1.8"
				:fill="SPEED_TTFT_COLOR"
				fill-opacity="0.55"
				stroke="none"
			/>
		</svg>
		<div
			v-if="activeRow && (activeRow.tps !== null || activeRow.ttft !== null)"
			ref="tooltip"
			class="speed-chart-tooltip"
			:style="position"
			role="tooltip"
		>
			<div>{{ activeRow.label }}</div>
			<div v-if="activeRow.tps !== null" class="speed-tooltip-average">{{ t("Median") }} {{ formatTps(activeRow.tps) }} TPS</div>
			<div v-if="activeRow.tps !== null">
				{{ t("Average") }} {{ formatTps(activeRow.avgTps) }} · {{ activeRow.requests.toLocaleString("en-US") }} {{ t("requests") }}
			</div>
			<div v-if="activeRow.ttft !== null" class="speed-tooltip-ttft">{{ t("Median TTFT") }} {{ formatTtft(activeRow.ttft) }} s</div>
			<div v-if="activeRow.ttft !== null">{{ t("Avg TTFT") }} {{ formatTtft(activeRow.avgTtft) }} s</div>
		</div>
	</div>
</template>
