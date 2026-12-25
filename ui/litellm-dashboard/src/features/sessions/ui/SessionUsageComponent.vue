<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { t, locale } from "../../platform/i18n/Locale";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { localLogTime } from "../../logs/logic/LogsPresentationLogic";
import UiButton from "../../platform/ui/UiButton.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { eventLabel, inputHitRate, percent } from "../logic/SessionDetailLogic";
import { usageGeometry, usageIndexAt } from "../render/SessionUsageRender";
import type { SessionUsagePoint } from "../data/SessionDetailData";

const props = defineProps<{ points: readonly SessionUsagePoint[] }>();
defineEmits<{ "open-log": [requestId: string] }>();
const money = useMoneyFormatter();
const geometry = computed(() => usageGeometry(props.points));
const focused = ref<string>();
const index = computed(() => {
	const exact = props.points.findIndex((p) => p.request_id === focused.value);
	return exact === -1 ? props.points.length - 1 : exact;
});
const current = computed(() => props.points[index.value]);
const compact = (value: number) => new Intl.NumberFormat(locale.value, { notation: "compact", maximumSignificantDigits: 3 }).format(value);
const tracks = computed(() => {
	const g = geometry.value;
	return [
		{ title: t("Peak context"), maximum: compact(g.contextMax), color: "#275bd1", path: g.context },
		{ title: t("Input cache hit rate"), maximum: "100%", color: "#0d8272", path: g.cache },
		{ title: t("Spend"), maximum: money(g.spendMax, "significant"), color: "#7547b5", path: g.cost },
	];
});
const position = (i: number) => ((i + 0.5) * 100) / props.points.length + "%";
function select(i: number) {
	focused.value = props.points[i]?.request_id;
}
function pointer(event: PointerEvent) {
	const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
	if (bounds.width > 0) select(usageIndexAt((event.clientX - bounds.left) / bounds.width, props.points.length));
}
function nextEvent(indices: number[]) {
	select(indices.find((i) => i > index.value) ?? indices[0] ?? index.value);
}
watch(
	() => props.points,
	() => {
		if (!props.points.some((p) => p.request_id === focused.value)) focused.value = undefined;
	},
);
</script>
<template>
	<section v-if="current" class="session-usage">
		<div class="sd-heading">
			<strong>{{ t("Session usage") }}</strong
			><span>{{ t("Settled requests across all branches") }}</span>
		</div>
		<div class="session-usage__readout" aria-live="off">
			<div class="sd-heading">
				<strong
					>{{ localLogTime(current.startTime)
					}}<template v-if="current.request_count > 1"> – {{ localLogTime(current.endTime) }}</template></strong
				>
				<UiButton variant="link" size="small" @click="$emit('open-log', current.request_id)">{{
					current.request_count > 1 ? t("View last log in interval") : t("View Log")
				}}</UiButton>
			</div>
			<div class="session-usage__stats">
				<span
					>{{ t("Requests") }} <b>{{ current.request_count.toLocaleString() }}</b></span
				>
				<span
					>{{ t("Peak context") }} <b>{{ current.context_tokens.toLocaleString() }}</b></span
				>
				<span
					>{{ t("Input cache hit rate") }} <b>{{ percent(inputHitRate(current)) }}</b></span
				>
				<span
					>{{ t("Spend") }} <b>{{ money(current.spend, 6) }}</b></span
				>
				<span>{{ t("Last model") }} <ModelName :model="current.model" /></span>
			</div>
			<div class="session-usage__tags">
				<UiTag v-for="event in current.events" :key="event" color="blue">{{ eventLabel(event) }}</UiTag>
			</div>
		</div>
		<div class="session-usage__plot">
			<template v-for="track in tracks" :key="track.title">
				<div class="session-usage__axis">
					<span>{{ track.maximum }}</span
					><strong :style="{ color: track.color }">{{ track.title }}</strong
					><span>0</span>
				</div>
				<div class="session-usage__track" @pointermove="pointer" @pointerdown="pointer">
					<svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
						<path :d="track.path.area" :fill="track.color" fill-opacity=".09" />
						<path
							:d="track.path.stroke"
							fill="none"
							:stroke="track.color"
							stroke-width="2.2"
							stroke-linecap="round"
							vector-effect="non-scaling-stroke"
						/>
					</svg>
					<i :style="{ left: position(index) }" />
				</div>
			</template>
			<template v-for="marker in geometry.markers" :key="marker.kind">
				<button
					type="button"
					class="session-usage__jump"
					:style="{ color: marker.color }"
					@click="nextEvent(marker.indexes)"
					:aria-label="t('Next event · {name}', { name: eventLabel(marker.kind) })"
				>
					{{ eventLabel(marker.kind) }} · {{ marker.indexes.length }}
				</button>
				<div class="session-usage__events" @pointermove="pointer" @pointerdown="pointer">
					<span
						v-for="i in marker.indexes"
						:key="i"
						:style="{ left: position(i), backgroundColor: marker.color }"
						:title="eventLabel(marker.kind) + ' · ' + localLogTime(points[i]?.startTime)"
					/>
					<i :style="{ left: position(index) }" />
				</div>
			</template>
			<div class="session-usage__dates">
				<span>{{ localLogTime(points[0]?.startTime) }}</span
				><span>{{ localLogTime(points.at(-1)?.startTime) }}</span>
			</div>
			<input
				type="range"
				:aria-label="t('Usage interval')"
				:aria-valuetext="localLogTime(current.startTime)"
				:min="0"
				:max="points.length - 1"
				:value="index"
				@input="select(Number(($event.target as HTMLInputElement).value))"
			/>
		</div>
		<p class="sd-muted">
			{{
				t(
					"Each point shows the peak input, cached input divided by total input, and total spend for that interval. Select an event label to jump to its next occurrence.",
				)
			}}
		</p>
	</section>
</template>
