<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, reactive, ref } from "vue";
import { localDateTime } from "../logic/DateTimeLogic";
import {
	ALL_TIME_UNIT,
	TIME_RANGE_SCALE_OPTIONS,
	computeTimeWindow,
	formatDateTimeLabel,
	formatDuration,
	formatTimeRangeText,
	parseLocalDateTime,
	presetTimeDraft,
	ratioForTime,
	snapStepMs,
	snapTime,
	timeAtRatio,
	timeTicks,
	validateTimeRange,
	type TimeRangeDraft,
	type TimeRangeInterval,
	type TimeRangePresetOption,
	type TimeRangeScale,
	type TimeRangeSelection,
	type TimeRangeWindow,
} from "../logic/TimeRangeLogic";

const props = withDefaults(
	defineProps<{
		startTime: string;
		endTime: string;
		startUnbounded: boolean;
		endUnbounded: boolean;
		/** 当前已应用的预设；null 表示自定义区间。 */
		preset?: TimeRangeInterval | null;
		/** 业务提供的快捷档位；至少应包含一个 unit=all 的“全部时间”。 */
		presets: readonly TimeRangePresetOption[];
		title?: string;
		description?: string;
	}>(),
	{ preset: null, title: undefined, description: undefined },
);
const emit = defineEmits<{ apply: [value: TimeRangeSelection]; dismiss: [] }>();

const draft = reactive<TimeRangeDraft>({
	startTime: props.startTime,
	endTime: props.endTime,
	startUnbounded: props.startUnbounded,
	endUnbounded: props.endUnbounded,
	preset: props.preset ? { ...props.preset } : null,
});
const scale = ref<TimeRangeScale>("week");
const view = ref<TimeRangeWindow>(computeTimeWindow(draft, scale.value));
const rail = ref<HTMLElement>();
const railWidth = ref(0);
const dragging = ref<"start" | "end" | "band" | null>(null);
let observer: ResizeObserver | undefined;
let pointerId: number | null = null;
let bandStartX = 0;
let bandStartMs = 0;
let bandEndMs = 0;

const CAP = 30;
const EDGE = 12;
/** 轨道内缘的有限吸附档：第一档是当前视野边界，第二档才是外侧的 ∞。 */
const DETENT = 10;
const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const width = computed(() => railWidth.value || 360);
const trackLeft = CAP;
const trackRight = computed(() => Math.max(trackLeft + 1, width.value - CAP));
const validationError = computed(() => validateTimeRange(draft));
const duration = computed(() => formatDuration(draft.startTime, draft.endTime, draft.startUnbounded, draft.endUnbounded));
const summary = computed(() => formatTimeRangeText(draft, props.presets));
const ticks = computed(() =>
	timeTicks(view.value, scale.value).map((tick) => ({
		...tick,
		x: trackLeft + ratioForTime(tick.at, view.value) * (trackRight.value - trackLeft),
	})),
);
const nowX = computed(() => {
	const now = Date.now();
	if (now < view.value.start || now > view.value.end) return null;
	return trackLeft + ratioForTime(now, view.value) * (trackRight.value - trackLeft);
});
const startMs = computed(() => parseLocalDateTime(draft.startTime)?.getTime() ?? view.value.start);
const endMs = computed(() => parseLocalDateTime(draft.endTime)?.getTime() ?? view.value.end);
const startX = computed(() =>
	draft.startUnbounded ? EDGE : trackLeft + ratioForTime(startMs.value, view.value) * (trackRight.value - trackLeft),
);
const endX = computed(() =>
	draft.endUnbounded ? width.value - EDGE : trackLeft + ratioForTime(endMs.value, view.value) * (trackRight.value - trackLeft),
);
const bandLeft = computed(() => Math.min(startX.value, endX.value));
const bandRight = computed(() => Math.max(startX.value, endX.value));
const snapLabel = computed(() => (scale.value === "day" ? "5m" : scale.value === "week" ? "15m" : scale.value === "month" ? "1h" : "1d"));

function measure(): void {
	railWidth.value = rail.value?.getBoundingClientRect().width ?? 0;
}
function syncView(): void {
	view.value = computeTimeWindow(draft, scale.value);
}
function containsDraftRange(): boolean {
	const start = parseLocalDateTime(draft.startTime)?.getTime();
	const end = parseLocalDateTime(draft.endTime)?.getTime();
	return (
		(draft.startUnbounded || (start !== undefined && start >= view.value.start)) &&
		(draft.endUnbounded || (end !== undefined && end <= view.value.end))
	);
}
function keepRangeVisible(): void {
	if (!containsDraftRange()) syncView();
}
function sameInterval(option: TimeRangePresetOption): boolean {
	return draft.preset?.value === option.value && draft.preset?.unit === option.unit;
}
function choosePreset(option: TimeRangePresetOption): void {
	Object.assign(draft, presetTimeDraft(option));
	// 预设是一个新的观察目标；即使旧视野刚好包含它，也要重新居中，避免从旧范围边缘拉手柄。
	syncView();
}
function clearPreset(): void {
	draft.preset = null;
}
function normalizeAllOpen(): void {
	if (!(draft.startUnbounded && draft.endUnbounded)) return;
	const allTime = props.presets.find((option) => option.unit === ALL_TIME_UNIT);
	draft.preset = allTime ? { value: allTime.value, unit: allTime.unit } : null;
}
function inputValue(event: Event): string {
	return (event.target as HTMLInputElement).value;
}
function onInput(side: "start" | "end", event: Event): void {
	const value = inputValue(event);
	if (side === "start") draft.startTime = value;
	else draft.endTime = value;
	clearPreset();
	keepRangeVisible();
}
/** 从 ∞ 回到有限值时使用当前视野边缘，避免把兜底的“最近 24 小时”当成用户选择。 */
function makeFinite(side: "start" | "end"): void {
	clearPreset();
	const boundary = side === "start" ? view.value.start : view.value.end;
	if (side === "start") {
		draft.startTime = localDateTime(new Date(boundary));
		draft.startUnbounded = false;
		if (
			parseLocalDateTime(draft.endTime) &&
			parseLocalDateTime(draft.startTime)!.getTime() >= parseLocalDateTime(draft.endTime)!.getTime()
		) {
			draft.startTime = localDateTime(new Date(parseLocalDateTime(draft.endTime)!.getTime() - 60_000));
		}
	} else {
		draft.endTime = localDateTime(new Date(boundary));
		draft.endUnbounded = false;
		if (
			parseLocalDateTime(draft.startTime) &&
			parseLocalDateTime(draft.endTime)!.getTime() <= parseLocalDateTime(draft.startTime)!.getTime()
		) {
			draft.endTime = localDateTime(new Date(parseLocalDateTime(draft.startTime)!.getTime() + 60_000));
		}
	}
	keepRangeVisible();
}
function setUnbounded(side: "start" | "end"): void {
	clearPreset();
	if (side === "start") draft.startUnbounded = true;
	else draft.endUnbounded = true;
	normalizeAllOpen();
}
function toggleBound(side: "start" | "end"): void {
	if (side === "start" ? draft.startUnbounded : draft.endUnbounded) makeFinite(side);
	else setUnbounded(side);
}
function setFiniteAt(side: "start" | "end", at: number, source: "drag" | "keyboard" = "drag"): void {
	clearPreset();
	const snapped = snapTime(at, scale.value);
	const step = 60_000;
	if (side === "start") {
		const endBound = draft.endUnbounded ? Number.POSITIVE_INFINITY : endMs.value;
		const value = Math.min(snapped, endBound - step);
		draft.startTime = localDateTime(new Date(value));
		draft.startUnbounded = false;
	} else {
		const startBound = draft.startUnbounded ? Number.NEGATIVE_INFINITY : startMs.value;
		const value = Math.max(snapped, startBound + step);
		draft.endTime = localDateTime(new Date(value));
		draft.endUnbounded = false;
	}
	if (source === "keyboard") keepRangeVisible();
}
function setScale(next: TimeRangeScale): void {
	scale.value = next;
	syncView();
}
function railX(event: PointerEvent): number {
	const rect = rail.value?.getBoundingClientRect();
	return rect ? event.clientX - rect.left : 0;
}
function updateFromPointer(side: "start" | "end", event: PointerEvent): void {
	const x = railX(event);
	const left = trackLeft,
		right = trackRight.value;
	if (side === "start") {
		if (draft.startUnbounded && x < left + DETENT) return;
		if (x <= left - 12) {
			setUnbounded("start");
			return;
		}
		if (x <= left + DETENT) {
			setFiniteAt("start", view.value.start);
			return;
		}
		const finiteX = Math.min(right - 1, Math.max(left, x));
		setFiniteAt("start", timeAtRatio((finiteX - left) / (right - left), view.value));
	} else {
		if (draft.endUnbounded && x > right - DETENT) return;
		if (x >= right + 12) {
			setUnbounded("end");
			return;
		}
		if (x >= right - DETENT) {
			setFiniteAt("end", view.value.end);
			return;
		}
		const finiteX = Math.min(right, Math.max(left + 1, x));
		setFiniteAt("end", timeAtRatio((finiteX - left) / (right - left), view.value));
	}
}
function attachDrag(): void {
	window.addEventListener("pointermove", moveDrag);
	window.addEventListener("pointerup", endDrag);
	window.addEventListener("pointercancel", endDrag);
}
function beginDrag(side: "start" | "end", event: PointerEvent): void {
	event.preventDefault();
	event.stopPropagation();
	dragging.value = side;
	pointerId = event.pointerId;
	(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
	attachDrag();
}
/** 拖整条选区：两端都有限时保持时长整体平移，单端开区间时只移动有限端。 */
function beginBandDrag(event: PointerEvent): void {
	if (draft.startUnbounded && draft.endUnbounded) return;
	event.preventDefault();
	event.stopPropagation();
	dragging.value = "band";
	pointerId = event.pointerId;
	bandStartX = event.clientX;
	bandStartMs = draft.startUnbounded ? view.value.start : startMs.value;
	bandEndMs = draft.endUnbounded ? view.value.end : endMs.value;
	(event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
	attachDrag();
}
function moveBand(event: PointerEvent): void {
	const left = trackLeft,
		right = trackRight.value;
	if (right - left <= 0) return;
	const delta = ((event.clientX - bandStartX) / (right - left)) * (view.value.end - view.value.start);
	const step = snapStepMs(scale.value);
	const shift = Math.round(delta / step) * step;
	clearPreset();
	// 日志不可能出现在未来；选区整体前移时把右端停在 now，避免拖出一个空结果。
	const dataEnd = Math.min(view.value.end, Date.now());
	if (!draft.startUnbounded && !draft.endUnbounded) {
		const duration = bandEndMs - bandStartMs;
		const bounded = Math.max(duration, 60_000);
		// 双端有限时只在当前视野内平移；不要用 now 再压一次，否则长选区会被顶回视野起点。
		const start = Math.min(Math.max(bandStartMs + shift, view.value.start), view.value.end - bounded);
		draft.startTime = localDateTime(new Date(start));
		draft.endTime = localDateTime(new Date(start + duration));
	} else if (!draft.startUnbounded) {
		const start = Math.min(Math.max(bandStartMs + shift, view.value.start), Math.max(view.value.start, dataEnd - 60_000));
		draft.startTime = localDateTime(new Date(start));
	} else {
		const end = Math.min(Math.max(bandEndMs + shift, view.value.start + 60_000), dataEnd);
		draft.endTime = localDateTime(new Date(end));
	}
}
function moveDrag(event: PointerEvent): void {
	if (!dragging.value) return;
	if (dragging.value === "band") moveBand(event);
	else updateFromPointer(dragging.value, event);
}
function endDrag(event: PointerEvent): void {
	if (!dragging.value) return;
	if (pointerId !== null && (event.currentTarget as HTMLElement | null)?.hasPointerCapture?.(pointerId)) {
		(event.currentTarget as HTMLElement).releasePointerCapture(pointerId);
	}
	dragging.value = null;
	pointerId = null;
	window.removeEventListener("pointermove", moveDrag);
	window.removeEventListener("pointerup", endDrag);
	window.removeEventListener("pointercancel", endDrag);
}
function keydown(side: "start" | "end", event: KeyboardEvent): void {
	const isStart = side === "start";
	if (event.shiftKey && ((isStart && event.key === "Home") || (!isStart && event.key === "End"))) {
		event.preventDefault();
		setUnbounded(side);
		return;
	}
	if (event.key === "Home" || event.key === "End") {
		event.preventDefault();
		const target = event.key === "Home" ? view.value.start : view.value.end;
		setFiniteAt(side, target, "keyboard");
		return;
	}
	if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
	event.preventDefault();
	const direction = event.key === "ArrowRight" ? 1 : -1;
	const current = isStart ? (draft.startUnbounded ? view.value.start : startMs.value) : draft.endUnbounded ? view.value.end : endMs.value;
	setFiniteAt(side, current + direction * snapStepMs(scale.value), "keyboard");
}
function dismiss(): void {
	emit("dismiss");
}
function apply(): void {
	if (validationError.value) return;
	emit("apply", {
		startTime: draft.startTime,
		endTime: draft.endTime,
		startUnbounded: draft.startUnbounded,
		endUnbounded: draft.endUnbounded,
		preset: draft.preset ? { ...draft.preset } : null,
	});
}
function onResize(): void {
	measure();
}
onMounted(() => {
	measure();
	if (typeof ResizeObserver !== "undefined" && rail.value) {
		observer = new ResizeObserver(measure);
		observer.observe(rail.value);
	}
	window.addEventListener("resize", onResize);
});
onBeforeUnmount(() => {
	observer?.disconnect();
	window.removeEventListener("resize", onResize);
	window.removeEventListener("pointermove", moveDrag);
	window.removeEventListener("pointerup", endDrag);
	window.removeEventListener("pointercancel", endDrag);
});
</script>

<template>
	<div class="ui-time-panel" role="group" :aria-label="title ?? t('Time range')">
		<div class="ui-time-panel__head">
			<div>
				<strong>{{ title ?? t("Time range") }}</strong>
				<p>{{ description ?? t("Presets update the draft only; Apply sends one request.") }}</p>
			</div>
			<span class="ui-time-panel__local">{{ t("Local ·") }} {{ timeZone }}</span>
		</div>

		<div class="ui-time-presets" role="group" :aria-label="t('Time presets')">
			<button
				v-for="option in presets"
				:key="option.label"
				type="button"
				class="ui-time-preset"
				:class="{ 'is-active': sameInterval(option) }"
				@click="choosePreset(option)"
			>
				{{ option.label }}
			</button>
		</div>

		<div class="ui-time-custom">
			<div class="ui-time-fields">
				<div class="ui-time-field" :class="{ 'has-error': validationError && !draft.startUnbounded }">
					<label for="ui-time-start">{{ t("Start") }}</label>
					<div class="ui-time-field__control">
						<input
							v-if="!draft.startUnbounded"
							id="ui-time-start"
							type="datetime-local"
							:aria-label="t('Start time')"
							:value="draft.startTime"
							@change="onInput('start', $event)"
						/>
						<button v-else type="button" class="ui-time-field__unlimited" @click="makeFinite('start')">
							{{ t("Unlimited") }}
						</button>
						<button
							type="button"
							class="ui-time-bound"
							:class="{ 'is-on': draft.startUnbounded }"
							:aria-label="draft.startUnbounded ? t('Make start finite') : t('Make start unlimited')"
							:aria-pressed="draft.startUnbounded"
							@click="toggleBound('start')"
						>
							∞
						</button>
					</div>
				</div>
				<div class="ui-time-field" :class="{ 'has-error': validationError && !draft.endUnbounded }">
					<label for="ui-time-end">{{ t("End") }}</label>
					<div class="ui-time-field__control">
						<input
							v-if="!draft.endUnbounded"
							id="ui-time-end"
							type="datetime-local"
							:aria-label="t('End time')"
							:value="draft.endTime"
							@change="onInput('end', $event)"
						/>
						<button v-else type="button" class="ui-time-field__unlimited" @click="makeFinite('end')">
							{{ t("Unlimited") }}
						</button>
						<button
							type="button"
							class="ui-time-bound"
							:class="{ 'is-on': draft.endUnbounded }"
							:aria-label="draft.endUnbounded ? t('Make end finite') : t('Make end unlimited')"
							:aria-pressed="draft.endUnbounded"
							@click="toggleBound('end')"
						>
							∞
						</button>
					</div>
				</div>
			</div>
			<div class="ui-time-duration">
				<span>{{ t("Duration") }}</span>
				<b>{{ duration }}</b>
			</div>
			<p v-if="validationError" class="ui-time-error" role="alert">{{ validationError }}</p>
		</div>

		<div class="ui-time-timeline">
			<div class="ui-time-timeline__head">
				<span>{{ t("Timeline") }}</span>
				<div class="ui-time-scales" role="group" :aria-label="t('Timeline scale')">
					<button
						v-for="option in TIME_RANGE_SCALE_OPTIONS"
						:key="option.key"
						type="button"
						:class="{ 'is-active': scale === option.key }"
						:aria-pressed="scale === option.key"
						@click="setScale(option.key)"
					>
						{{ option.label }}
					</button>
				</div>
			</div>
			<div class="ui-time-axis" aria-hidden="true">
				<span
					v-for="(tick, index) in ticks"
					:key="tick.at"
					:style="{ left: tick.x + 'px' }"
					:class="{ 'is-edge': index === 0 || index === ticks.length - 1 }"
				>
					{{ tick.label }}
				</span>
			</div>
			<div ref="rail" class="ui-time-rail" :class="{ 'is-dragging': dragging }">
				<span class="ui-time-track" aria-hidden="true"></span>
				<span
					class="ui-time-band"
					:style="{ left: bandLeft + 'px', right: width - bandRight + 'px' }"
					aria-hidden="true"
					@pointerdown="beginBandDrag"
				></span>
				<span v-if="nowX !== null" class="ui-time-now" :style="{ left: nowX + 'px' }" aria-hidden="true"></span>
				<button
					type="button"
					class="ui-time-cap ui-time-cap--start"
					:class="{ 'is-on': draft.startUnbounded }"
					:aria-label="t('Set start to unlimited')"
					@click="setUnbounded('start')"
				>
					∞
				</button>
				<button
					type="button"
					class="ui-time-cap ui-time-cap--end"
					:class="{ 'is-on': draft.endUnbounded }"
					:aria-label="t('Set end to unlimited')"
					@click="setUnbounded('end')"
				>
					∞
				</button>
				<button
					type="button"
					class="ui-time-handle ui-time-handle--start"
					:class="{ 'is-open': draft.startUnbounded }"
					:style="{ left: startX + 'px' }"
					role="slider"
					:aria-label="t('Range start')"
					:aria-valuetext="draft.startUnbounded ? 'Unlimited' : formatDateTimeLabel(draft.startTime)"
					:aria-valuemin="0"
					:aria-valuemax="100"
					:aria-valuenow="draft.startUnbounded ? 0 : Math.round(ratioForTime(startMs, view) * 100)"
					@pointerdown="beginDrag('start', $event)"
					@keydown="keydown('start', $event)"
				>
					<span v-if="draft.startUnbounded" aria-hidden="true">∞</span>
				</button>
				<button
					type="button"
					class="ui-time-handle ui-time-handle--end"
					:class="{ 'is-open': draft.endUnbounded }"
					:style="{ left: endX + 'px' }"
					role="slider"
					:aria-label="t('Range end')"
					:aria-valuetext="draft.endUnbounded ? 'Unlimited' : formatDateTimeLabel(draft.endTime)"
					:aria-valuemin="0"
					:aria-valuemax="100"
					:aria-valuenow="draft.endUnbounded ? 100 : Math.round(ratioForTime(endMs, view) * 100)"
					@pointerdown="beginDrag('end', $event)"
					@keydown="keydown('end', $event)"
				>
					<span v-if="draft.endUnbounded" aria-hidden="true">∞</span>
				</button>
			</div>
			<p class="ui-time-hint">
				{{ t("Drag handles or the band; drag past either cap to set that side unlimited. Snap") }} {{ snapLabel }}.
				<span>{{ t("Keyboard: arrows, Home/End, Shift+Home/Shift+End.") }}</span>
			</p>
		</div>

		<div class="ui-time-footer">
			<div class="ui-time-summary">
				<span>{{ t("Selected") }}</span>
				<b :title="summary">{{ summary }}</b>
			</div>
			<div class="ui-time-actions">
				<button type="button" class="ui-time-button" @click="dismiss">{{ t("Cancel") }}</button>
				<button type="button" class="ui-time-button ui-time-button--primary" :disabled="!!validationError" @click="apply">
					{{ t("Apply") }}
				</button>
			</div>
		</div>
	</div>
</template>

<style scoped>
.ui-time-panel {
	box-sizing: border-box;
	display: grid;
	gap: 12px;
	width: min(468px, calc(100vw - 16px));
	max-height: min(78vh, 720px);
	max-height: min(calc(var(--ui-viewport-height) - 16px), 720px);
	overflow-y: auto;
	padding: 14px;
	border: 1px solid #e5e7eb;
	border-radius: 12px;
	background: #fff;
	box-shadow:
		0 16px 42px rgb(15 23 42 / 18%),
		0 2px 8px rgb(15 23 42 / 8%);
	color: #1f2937;
	font-family: var(--ui-font-antd, ui-sans-serif, system-ui, sans-serif);
	font-size: 12px;
}
.ui-time-panel__head {
	display: flex;
	align-items: flex-start;
	justify-content: space-between;
	gap: 10px;
}
.ui-time-panel__head strong {
	display: block;
	font-size: 14px;
	letter-spacing: -0.01em;
}
.ui-time-panel__head p {
	margin: 3px 0 0;
	color: #7b8a9d;
	font-size: 11px;
	line-height: 1.45;
}
.ui-time-panel__local {
	flex: none;
	color: #8b98a9;
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 10px;
}
.ui-time-presets {
	display: grid;
	grid-template-columns: repeat(3, minmax(0, 1fr));
	gap: 6px;
}
.ui-time-preset,
.ui-time-button,
.ui-time-bound,
.ui-time-field__unlimited,
.ui-time-scales button,
.ui-time-cap,
.ui-time-handle {
	font: inherit;
}
.ui-time-preset {
	min-height: 30px;
	padding: 0 8px;
	border: 1px solid #e3e8ef;
	border-radius: 7px;
	color: #4b5b70;
	background: #fff;
	cursor: pointer;
}
.ui-time-preset:hover {
	border-color: #c9d7eb;
	background: #f7faff;
}
.ui-time-preset.is-active {
	border-color: #b8cef0;
	color: #1d4ed8;
	background: #edf4ff;
	font-weight: 600;
}
.ui-time-custom {
	display: grid;
	gap: 8px;
	padding-top: 2px;
}
.ui-time-fields {
	display: grid;
	grid-template-columns: repeat(2, minmax(0, 1fr));
	gap: 8px;
}
.ui-time-field {
	display: grid;
	gap: 4px;
	min-width: 0;
}
.ui-time-field label {
	color: #66768b;
	font-size: 10px;
	font-weight: 600;
	letter-spacing: 0.01em;
}
.ui-time-field__control {
	display: flex;
	align-items: stretch;
	min-width: 0;
	height: 34px;
	border: 1px solid #d9e0e8;
	border-radius: 7px;
	background: #fff;
	overflow: hidden;
}
.ui-time-field.has-error .ui-time-field__control {
	border-color: #e9a0a0;
}
.ui-time-field input {
	min-width: 0;
	flex: 1;
	padding: 0 8px;
	border: 0;
	outline: 0;
	color: #27364a;
	background: transparent;
	font: inherit;
	font-size: 12px;
}
.ui-time-field input::-webkit-calendar-picker-indicator {
	opacity: 0.55;
	cursor: pointer;
}
.ui-time-field__unlimited {
	display: flex;
	flex: 1;
	align-items: center;
	gap: 5px;
	padding: 0 9px;
	border: 0;
	color: #6d7f95;
	background: linear-gradient(180deg, #fbfdff, #f4f8fe);
	cursor: pointer;
	font-size: 11px;
}
.ui-time-bound {
	flex: none;
	width: 34px;
	border: 0;
	border-left: 1px solid #eef2f7;
	color: #a1afbf;
	background: #fbfdff;
	cursor: pointer;
	font-size: 16px;
	line-height: 1;
}
.ui-time-bound:hover,
.ui-time-bound.is-on {
	color: #1d4ed8;
	background: #edf4ff;
}
.ui-time-duration {
	display: flex;
	justify-content: space-between;
	align-items: center;
	color: #8b98a9;
	font-size: 10px;
}
.ui-time-duration b {
	color: #546477;
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 10px;
	font-weight: 600;
}
.ui-time-error {
	margin: 0;
	color: #b45353;
	font-size: 10px;
}
.ui-time-timeline {
	display: grid;
	gap: 4px;
	padding: 8px 0 2px;
	border-top: 1px solid #f0f3f7;
}
.ui-time-timeline__head {
	display: flex;
	align-items: center;
	justify-content: space-between;
	gap: 10px;
	color: #66768b;
	font-size: 10px;
	font-weight: 600;
}
.ui-time-scales {
	display: inline-flex;
	gap: 2px;
	padding: 2px;
	border-radius: 6px;
	background: #f4f7fb;
}
.ui-time-scales button {
	padding: 3px 7px;
	border: 0;
	border-radius: 4px;
	color: #8291a4;
	background: transparent;
	cursor: pointer;
	font-size: 10px;
	line-height: 14px;
}
.ui-time-scales button:hover {
	color: #3c5d88;
}
.ui-time-scales button.is-active {
	color: #1d4ed8;
	background: #fff;
	box-shadow: 0 1px 3px rgb(15 23 42 / 12%);
}
.ui-time-axis {
	position: relative;
	height: 16px;
	margin: 2px 30px 0;
	color: #98a5b5;
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 9px;
}
.ui-time-axis span {
	position: absolute;
	top: 0;
	transform: translateX(-50%);
	white-space: nowrap;
}
.ui-time-axis span.is-edge:first-child {
	transform: none;
}
.ui-time-axis span.is-edge:last-child {
	transform: translateX(-100%);
}
.ui-time-rail {
	position: relative;
	height: 42px;
	touch-action: none;
	user-select: none;
}
.ui-time-track,
.ui-time-band {
	position: absolute;
	top: 17px;
	height: 8px;
	border-radius: 999px;
}
.ui-time-track {
	left: 30px;
	right: 30px;
	background: #eef2f7;
	box-shadow: inset 0 1px 2px rgb(15 23 42 / 5%);
}
.ui-time-band {
	background: linear-gradient(90deg, #dbe8fb, #cfe1fb);
	border: 1px solid #c4d8f5;
	box-sizing: border-box;
	cursor: grab;
}
/* 8px 的可见带太窄，伪元素把抓取区扩大到 26px；z-index 仍低于手柄。 */
.ui-time-band::after {
	content: "";
	position: absolute;
	inset: -9px 0;
}
.ui-time-now {
	position: absolute;
	top: 12px;
	bottom: 10px;
	width: 1px;
	background: #e39b66;
	opacity: 0.75;
}
.ui-time-now::after {
	content: "NOW";
	position: absolute;
	top: -12px;
	left: 50%;
	transform: translateX(-50%);
	color: #c48252;
	font-size: 7px;
	font-weight: 700;
	letter-spacing: 0.04em;
}
.ui-time-cap {
	position: absolute;
	top: 8px;
	display: grid;
	place-items: center;
	width: 24px;
	height: 26px;
	padding: 0;
	border: 0;
	border-radius: 50%;
	color: #9aabbf;
	background: transparent;
	cursor: pointer;
	font-size: 15px;
	line-height: 1;
}
.ui-time-cap--start {
	left: 0;
}
.ui-time-cap--end {
	right: 0;
}
.ui-time-cap:hover,
.ui-time-cap.is-on {
	color: #2f5fb3;
}
.ui-time-handle {
	position: absolute;
	top: 8px;
	z-index: 2;
	display: grid;
	place-items: center;
	width: 14px;
	height: 26px;
	margin-left: -7px;
	padding: 0;
	border: 1px solid #9dbbe8;
	border-radius: 5px;
	color: #24539c;
	background: #fff;
	box-shadow: 0 2px 6px rgb(15 23 42 / 13%);
	cursor: ew-resize;
	font-size: 12px;
	line-height: 1;
}
.ui-time-handle::before {
	content: "";
	width: 3px;
	height: 12px;
	border-radius: 2px;
	background: repeating-linear-gradient(180deg, #b8cbe6 0 2px, transparent 2px 4px);
}
.ui-time-handle.is-open {
	width: 22px;
	margin-left: -11px;
	border-color: transparent;
	border-radius: 50%;
	color: #2f5fb3;
	background: radial-gradient(circle at 32% 24%, #fff, #eef5ff 62%, #dfeafb);
	box-shadow: 0 5px 16px rgb(70 117 207 / 20%);
}
.ui-time-handle.is-open::before {
	display: none;
}
.ui-time-handle:focus-visible,
.ui-time-cap:focus-visible,
.ui-time-preset:focus-visible,
.ui-time-scales button:focus-visible,
.ui-time-button:focus-visible {
	outline: 2px solid #2f6fdd;
	outline-offset: 2px;
}
.ui-time-hint {
	margin: 0;
	color: #94a1b1;
	font-size: 9px;
	line-height: 1.45;
}
.ui-time-hint span {
	display: block;
	color: #a7b2c0;
}
.ui-time-footer {
	display: flex;
	align-items: flex-end;
	justify-content: space-between;
	gap: 12px;
	padding-top: 9px;
	border-top: 1px solid #f0f3f7;
}
.ui-time-summary {
	display: grid;
	gap: 2px;
	min-width: 0;
}
.ui-time-summary span {
	color: #95a2b2;
	font-size: 9px;
}
.ui-time-summary b {
	overflow: hidden;
	color: #37465a;
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 10px;
	font-weight: 600;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.ui-time-actions {
	display: flex;
	flex: none;
	gap: 6px;
}
.ui-time-button {
	height: 30px;
	padding: 0 12px;
	border: 1px solid #e2e8f0;
	border-radius: 6px;
	color: #53657a;
	background: #fff;
	cursor: pointer;
	font-size: 11px;
}
.ui-time-button:hover {
	border-color: #cbd8e8;
	background: #f8fafc;
}
.ui-time-button--primary {
	border-color: #1d4ed8;
	color: #fff;
	background: #1d4ed8;
}
.ui-time-button--primary:hover {
	border-color: #1e40af;
	background: #1e40af;
}
.ui-time-button--primary:disabled {
	border-color: #cbd5e1;
	color: #fff;
	background: #cbd5e1;
	cursor: not-allowed;
}
@media (max-width: 420px) {
	.ui-time-panel {
		padding: 12px;
	}
	.ui-time-panel__local {
		display: none;
	}
	.ui-time-fields {
		grid-template-columns: 1fr;
	}
	.ui-time-presets {
		gap: 5px;
	}
	.ui-time-preset {
		padding: 0 4px;
		font-size: 10px;
	}
	.ui-time-axis span:nth-child(2),
	.ui-time-axis span:nth-child(3) {
		display: none;
	}
	.ui-time-footer {
		align-items: stretch;
		flex-direction: column;
	}
	.ui-time-actions {
		justify-content: flex-end;
	}
}
</style>
