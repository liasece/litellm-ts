<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { formatTps, formatTtft, speedTooltipRows, type SpeedChartRow } from "../logic/ModelSpeedLogic";
import { speedChartGeometry } from "../logic/SpeedChartGeometryLogic";
import { completeSpeedTickMeasurement, measureSpeedTickText } from "../render/SpeedChartTextRender";
import type { SpeedBucket } from "../support/SpeedModels";
import type { SpeedMetric, SpeedScales } from "../support/SpeedChartModels";
import SpeedChartAxesComponent from "./SpeedChartAxesComponent.vue";
const props = defineProps<{
	rows: SpeedChartRow[];
	bucket: SpeedBucket;
	timezone: string;
	scales: SpeedScales;
	bands: boolean;
	saturationTps: number;
	axisEnd?: number | null;
}>();
const root = ref<HTMLElement>(),
	width = ref(0),
	activated = ref(false);
const selection = ref<{ index: number; metric?: SpeedMetric; y?: number } | null>(null);
const pinned = ref(false);
const metrics = computed<SpeedMetric[]>(() => (props.rows.some((row) => row.ttft !== null) ? ["tps", "ttft"] : ["tps"]));
const height = computed(() => (width.value < 360 ? 164 : 154));
const geometry = computed(() =>
	speedChartGeometry({
		rows: props.rows,
		bucket: props.bucket,
		timezone: props.timezone,
		width: width.value,
		axisEnd: props.axisEnd,
		measureLabel: measureSpeedTickText,
		height: height.value,
		labelSize: 11,
	}),
);
const active = computed(() => (selection.value ? props.rows[selection.value.index] : undefined));
const tooltipRight = computed(() => selection.value && geometry.value.coordinates[selection.value.index] < width.value / 2);
const percentiles = computed(() => (active.value ? speedTooltipRows(active.value, props.bands) : []));
let resize: ResizeObserver | undefined, intersection: IntersectionObserver | undefined;
onMounted(() => {
	if (!root.value) return;
	resize = new ResizeObserver(([entry]) => {
		width.value = Math.round(entry.contentRect.width);
		if (activated.value) void nextTick(completeSpeedTickMeasurement);
	});
	resize.observe(root.value);
	// 只延迟首次绘制。快速缩放或滚动时，同一批通知可能既有离开又有进入。
	// 已绘制的卡片保持完整，切换到中位线或移除卡片时再释放画布。
	if (typeof IntersectionObserver === "undefined") {
		activated.value = true;
		return;
	}
	intersection = new IntersectionObserver(
		(entries) => {
			if (!entries.some((entry) => entry.isIntersecting)) return;
			activated.value = true;
			void nextTick(completeSpeedTickMeasurement);
			intersection?.disconnect();
		},
		{ rootMargin: "400px" },
	);
	intersection.observe(root.value);
});
onBeforeUnmount(() => {
	resize?.disconnect();
	intersection?.disconnect();
});
function clear() {
	pinned.value = false;
	selection.value = null;
}
watch([() => props.rows, () => props.bands, width], clear);
function point(event: MouseEvent, metric: SpeedMetric, click = false) {
	if (!click && pinned.value) return;
	const { left, right, top, height, bottom, coordinates } = geometry.value;
	const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
	const x = event.clientX - rect.left,
		y = event.clientY - rect.top;
	if (!coordinates.length || x < left || x > width.value - right || y < top || y > height - bottom) {
		if (!pinned.value) clear();
		return;
	}
	let index = 0;
	for (let i = 1; i < coordinates.length; i++) if (Math.abs(coordinates[i] - x) < Math.abs(coordinates[index] - x)) index = i;
	if (!props.rows[index].requests || (click && pinned.value && selection.value?.index === index)) {
		clear();
		return;
	}
	pinned.value = click;
	selection.value = { index, metric, y };
}
function keyboard(event: KeyboardEvent) {
	if (event.key === "Escape") {
		clear();
		return;
	}
	const last = props.rows.length - 1;
	const index = selection.value?.index ?? last;
	const options: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: last };
	if (!Object.hasOwn(options, event.key) || last < 0) return;
	event.preventDefault();
	pinned.value = true;
	selection.value = { index: Math.min(last, Math.max(0, options[event.key])) };
}
</script>
<template>
	<div
		ref="root"
		class="speed-chart"
		data-testid="model-speed-chart"
		tabindex="0"
		role="group"
		:aria-label="t('Use arrow keys to inspect intervals. Escape clears the selection.')"
		@focus="activated = true"
		@keydown="keyboard"
		@blur="clear"
		@pointerleave="!pinned && clear()"
	>
		<div v-for="metric in metrics" :key="metric" class="speed-track">
			<div class="speed-track-title">
				<b :class="'speed-' + metric">{{ metric === "tps" ? "TPS" : "TTFT" }}</b>
				<span>{{ metric === "tps" ? t("Output speed ↑") : t("Time to first token (s) ↓") }}</span>
				<span v-if="scales[metric].logarithmic" class="speed-log">{{ t("Log scale") }}</span>
			</div>
			<SpeedChartAxesComponent
				v-if="width && activated"
				:metric="metric"
				:rows="rows"
				:geometry="geometry"
				:scale="scales[metric]"
				:bands="bands"
				:saturation-tps="saturationTps"
				:activated="activated"
				:selected="selection?.index"
				:cursor-y="selection?.metric === metric ? selection.y : undefined"
				@pointermove="point($event, metric)"
				@click="point($event, metric, true)"
			/>
			<div v-else :style="{ height: height + 'px' }" />
		</div>
		<div
			v-if="active?.requests"
			class="speed-chart-tooltip"
			:class="{ 'speed-chart-tooltip-right': tooltipRight }"
			role="tooltip"
			aria-live="polite"
		>
			<div class="speed-tooltip-title">
				{{ active.label }} <span v-if="pinned"> · {{ t("Pinned") }}</span>
			</div>

			<div>{{ active.requests.toLocaleString("en-US") }} {{ t("requests") }}</div>
			<table>
				<thead>
					<tr>
						<th>{{ t("Percentile") }}</th>
						<th class="speed-tps">TPS</th>
						<th class="speed-ttft">{{ t("TTFT (s)") }}</th>
					</tr>
				</thead>
				<tbody>
					<tr
						v-for="entry in percentiles"
						:key="entry.percentile"
						:class="{
							'speed-median': entry.percentile === 50,
							'speed-boundary': entry.percentile === 1 || entry.percentile === 99,
						}"
					>
						<td>P{{ entry.percentile }}</td>
						<td>{{ formatTps(entry.tps) }}</td>
						<td>{{ formatTtft(entry.ttft) }}</td>
					</tr>
					<tr>
						<td>{{ t("Average") }}</td>
						<td>{{ formatTps(active.avgTps) }}</td>
						<td>{{ formatTtft(active.avgTtft) }}</td>
					</tr>
				</tbody>
			</table>
		</div>
	</div>
</template>
