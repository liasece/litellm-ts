<script setup lang="ts">
import { computed, ref, getCurrentInstance, watchPostEffect } from "vue";
import { buildSpeedStrokeStops, formatTps, formatTtft, type SpeedChartRow } from "../logic/ModelSpeedLogic";
import { metricGeometry } from "../logic/SpeedChartGeometryLogic";
import { paintSpeedDensity } from "../render/SpeedDensityRender";
import type { SpeedChartGeometry, SpeedMetric, SpeedScale } from "../support/SpeedChartModels";

const props = defineProps<{
	geometry: SpeedChartGeometry;
	rows: readonly SpeedChartRow[];
	metric: SpeedMetric;
	scale: SpeedScale;
	bands: boolean;
	activated: boolean;
	saturationTps: number;
	selected?: number;
	cursorY?: number;
}>();
const canvas = ref<HTMLCanvasElement>();
const gradientId = "speed-" + getCurrentInstance()?.uid;
const series = computed(() => metricGeometry(props.rows, props.geometry, props.metric, props.scale));
const color = computed(() => (props.metric === "tps" ? "#b5363e" : "#2457b6"));
const stops = computed(() =>
	!props.bands && props.metric === "tps" ? buildSpeedStrokeStops(0, props.scale.maximum, props.saturationTps) : [],
);
const marker = computed(() => (props.selected === undefined ? null : series.value.points[props.selected]));
const cursorValue = computed(() => {
	if (props.cursorY === undefined) return "";
	const { top, height, bottom } = props.geometry;
	const value = props.scale.unproject((props.scale.maximum * (height - bottom - props.cursorY)) / (height - bottom - top));
	return props.metric === "tps" ? formatTps(value) : formatTtft(value) + "s";
});
watchPostEffect(() => {
	if (!canvas.value) return;
	const { maximum, project, unproject } = props.scale;
	paintSpeedDensity(canvas.value, {
		...props.geometry,
		metric: props.metric,
		maximum,
		project,
		unproject,
		quantiles: series.value.quantiles,
	});
});
</script>
<template>
	<div class="speed-plot" :style="{ height: geometry.height + 'px' }" aria-hidden="true">
		<canvas v-if="bands && activated" ref="canvas" class="speed-chart-density" :data-metric="metric" />
		<svg
			class="speed-chart-axes"
			:viewBox="[0, 0, geometry.width, geometry.height].join(' ')"
			:style="{ '--speed-axis-font': geometry.labelSize + 'px' }"
		>
			<defs v-if="stops.length">
				<linearGradient
					:id="gradientId"
					gradientUnits="userSpaceOnUse"
					x1="0"
					x2="0"
					:y1="geometry.top"
					:y2="geometry.height - geometry.bottom"
				>
					<stop v-for="stop in stops" :key="stop.offset" :offset="stop.offset" :stop-color="stop.color" />
				</linearGradient>
			</defs>
			<rect
				v-for="gap in geometry.gaps"
				:key="gap.x"
				:x="gap.x"
				:width="gap.width"
				:y="geometry.top"
				:height="geometry.height - geometry.bottom - geometry.top"
				fill="#f6f8fb"
			/>
			<g v-for="tick in series.ticks" :key="tick.value">
				<line
					:x1="geometry.left"
					:x2="geometry.width - geometry.right"
					:y1="tick.y"
					:y2="tick.y"
					stroke="#ced6e2"
					stroke-opacity=".54"
					:stroke-dasharray="tick.value ? '3 3' : undefined"
				/>
				<text :x="geometry.left - 7" :y="tick.y" dominant-baseline="central" text-anchor="end" fill="#637186">
					{{ tick.value }}
				</text>
			</g>
			<text
				v-for="tick in geometry.xTicks"
				:key="tick.value"
				:x="tick.labelCoordinate"
				:y="geometry.height - 4"
				text-anchor="middle"
				fill="#637186"
			>
				{{ tick.label }}
			</text>
			<path
				:d="series.path"
				fill="none"
				:stroke="stops.length ? 'url(#' + gradientId + ')' : color"
				stroke-width="1.7"
				stroke-linecap="round"
			/>
			<circle v-for="dot in series.isolated" :key="dot.x" :cx="dot.x" :cy="dot.y" r="2.5" :fill="color" />
			<g v-if="selected !== undefined">
				<line
					:x1="geometry.coordinates[selected]"
					:x2="geometry.coordinates[selected]"
					:y1="geometry.top"
					:y2="geometry.height - geometry.bottom"
					stroke="#64748b"
					stroke-dasharray="3 3"
				/>
				<g v-if="cursorY !== undefined">
					<line
						:y1="cursorY"
						:y2="cursorY"
						:x1="geometry.left"
						:x2="geometry.width - geometry.right"
						stroke="#64748b"
						stroke-dasharray="3 3"
					/>
					<rect x="0" :y="cursorY - 8" width="47" height="16" rx="3" fill="#334155" />
					<text x="23.5" :y="cursorY" dominant-baseline="central" text-anchor="middle" fill="white">{{ cursorValue }}</text>
				</g>
				<circle v-if="marker" :cx="marker.x" :cy="marker.y" r="4" fill="#fff" :stroke="color" stroke-width="2" />
			</g>
		</svg>
	</div>
</template>
