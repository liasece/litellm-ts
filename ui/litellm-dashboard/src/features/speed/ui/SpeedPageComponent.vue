<script setup lang="ts">
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import { t } from "@/features/platform/i18n/Locale";
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import UiInputNumber from "../../platform/ui/UiInputNumber.vue";
import SpeedEmptyStateComponent from "./SpeedEmptyStateComponent.vue";
import { formatNumberWithCommas } from "../../formatting/logic/NumberFormattingLogic";
import { getProviderLogoAndName, modelSupplier } from "../../providers/logic/ProviderIdentityLogic";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import {
	filterSpeedModels,
	SPEED_RANGE_OPTIONS,
	sortSpeedModels,
	speedChartAxisEnd,
	speedModelKey,
	speedStrokeColor,
} from "../logic/ModelSpeedLogic";
import { speedScales } from "../logic/SpeedScaleLogic";
import { createModelSpeedStore } from "../stores/ModelSpeedStore";
import ModelSpeedCardComponent from "./ModelSpeedCardComponent.vue";
import "./SpeedStyles.css";
const store = createModelSpeedStore(),
	state = store.state;
// 「现在」要跟着走：computed 不会因为时间流逝重新求值，页面开着不动时右端会停在打开
// 那一刻，半小时后看起来就像「最右侧是上一段时间」。用一个每分钟推进的时钟驱动它。
const bands = ref(true);
const clock = ref(Date.now()),
	models = computed(() => sortSpeedModels(filterSpeedModels(state.data?.models ?? [], state.query))),
	// 区间包含今天时，图中最后一个桶还没走完；横轴右端取此刻，避免画到下一个整点。
	axisEnd = computed(() => speedChartAxisEnd(state.data?.end_date ?? "", state.data?.timezone ?? state.timezone, new Date(clock.value))),
	scales = computed(() => speedScales(models.value, bands.value)),
	without = computed(() =>
		(state.data?.models_without_speed ?? []).map((entry) => {
			const supplier = modelSupplier(entry.model, entry.provider);
			return { ...entry, supplier: supplier, supplierLabel: supplier ? getProviderLogoAndName(supplier).displayName : "" };
		}),
	),
	count = computed(() => state.data?.models.length ?? 0);
function withoutTitle(entry: { model: string; supplierLabel: string; calls: number }): string {
	const identity = entry.supplierLabel ? entry.model + " · " + entry.supplierLabel : entry.model;
	return identity + " · " + entry.calls + " " + t("calls");
}
const saturationDraft = ref<number | null>(state.saturationTps),
	gradient = computed(
		() =>
			"linear-gradient(90deg, " +
			speedStrokeColor(0, state.saturationTps) +
			", " +
			speedStrokeColor(state.saturationTps / 2, state.saturationTps) +
			", " +
			speedStrokeColor(state.saturationTps, state.saturationTps) +
			")",
	);
function changeSaturation(value: number | null) {
	saturationDraft.value = value;
	if (value !== null) store.setSaturationTps(value);
}
function commitSaturation() {
	store.setSaturationTps(saturationDraft.value);
	saturationDraft.value = state.saturationTps;
}
let clockTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
	store.initialize();
	clockTimer = setInterval(() => {
		if (document.visibilityState === "visible") clock.value = Date.now();
	}, 60000);
});
onBeforeUnmount(() => {
	if (clockTimer !== undefined) clearInterval(clockTimer);
	store.dispose();
});
</script>
<template>
	<div class="ui-page-stack speed-page">
		<UiPageHeader :title="t('Speed')">
			<template #description>{{ t("Compare output speed and time to first token by upstream model and provider.") }}</template>
			<template #default>
				<details class="speed-method">
					<summary>{{ t("How speed is measured") }}</summary>
					<p>
						{{
							t(
								"Output speed uses the same formula as request logs. Divide output tokens by the time from the first token to completion. After a fallback, the final model and provider receive the sample.",
							)
						}}
					</p>
					<p>
						{{
							t(
								"Samples need at least {tokens} output tokens and a generation window of at least {ms} ms and 1% of total time. Intervals with fewer than {requests} qualifying requests leave a gap.",
								{
									tokens: state.data?.min_output_tokens ?? 20,
									ms: state.data?.min_generation_window_ms ?? 300,
									requests: state.data?.min_bucket_requests ?? 3,
								},
							)
						}}
					</p>
					<p>
						{{
							t(
								"Bands show the middle 98% of each interval. Hover to see the minimum (P0) and maximum (P100), or click to pin. All eligible requests count toward averages and medians.",
							)
						}}
					</p>
					<p>
						{{
							t(
								"TPS measures output speed. Average TPS divides total output tokens by total generation time. TTFT measures seconds to first token for the same requests. Large ranges use a logarithmic scale that includes zero.",
							)
						}}
					</p>
				</details>
			</template>
			<template #actions>
				<div class="speed-header-controls">
					<div class="speed-range" role="group" :aria-label="t('Date range')">
						<button
							v-for="option in SPEED_RANGE_OPTIONS"
							:key="option.value"
							type="button"
							class="speed-range-pill"
							:class="{ 'speed-range-pill--active': state.rangeDays === option.value }"
							:aria-pressed="state.rangeDays === option.value"
							@click="store.setRange(option.value)"
						>
							{{ option.label }}
						</button>
					</div>
					<div class="speed-mode" role="group" :aria-label="t('Speed')">
						<button :aria-pressed="bands" @click="bands = true">{{ t("Density bands") }}</button>
						<button :aria-pressed="!bands" @click="bands = false">{{ t("Median only") }}</button>
					</div>
					<div
						v-if="!bands"
						class="speed-saturation"
						:title="t('The speed at which the color turns fully red; stored in this browser')"
					>
						<span>{{ t("Color cap") }}</span>
						<UiInputNumber
							:model-value="saturationDraft"
							:min="1"
							:max="10000"
							:step="10"
							:precision="0"
							:aria-label="t('Color saturation cap TPS')"
							@update:model-value="changeSaturation"
							@blur="commitSaturation"
							@press-enter="commitSaturation"
						/>
						<span>TPS</span>
					</div>
				</div>
			</template>
		</UiPageHeader>
		<UiAlert v-if="state.error" type="error" :title="t('Failed to load model speed')">
			{{ state.error.message || t("Please try again later") }}
			<template #action
				><UiButton @click="store.load(true)">{{ t("Retry") }}</UiButton></template
			>
		</UiAlert>
		<div v-if="state.loading && !state.data" class="speed-loading" role="status">
			<UiSpinner />
			<p>{{ t("Loading model speed…") }}</p>
		</div>
		<template v-if="state.data"
			><div class="speed-summary">
				<span
					>{{ state.range.startDate }} {{ t("to") }} {{ state.range.endDate }}（{{ state.timezone }}，{{
						state.data.bucket === "hour" ? t("bucketed by hour") : t("bucketed by day")
					}}）</span
				><span class="speed-separator">|</span
				><span>{{ formatNumberWithCommas(count) }} {{ t("model/provider pairs have a measurable output speed") }}</span
				><template v-if="without.length"
					><span class="speed-separator">|</span
					><span
						>{{ t("Plus") }} {{ formatNumberWithCommas(without.length) }}
						{{ t("model/provider pairs had calls but no measurable output") }}</span
					></template
				><template v-if="count"
					><span class="speed-separator">|</span
					><span v-if="bands" class="speed-legend">
						<span aria-hidden="true" class="speed-ramp"></span
						>{{ t("Bands span P1–P99. Darker areas show denser requests. Lines show medians.") }}
					</span>
					<span v-else class="speed-legend"
						>{{ t("Redder is faster") }}<span class="speed-cap" aria-hidden="true" :style="{ background: gradient }" />0 /
						{{ state.saturationTps }} TPS</span
					>
				</template>
			</div>
			<UiInput
				v-if="count"
				v-model="state.query"
				clearable
				:aria-label="t('Search models or providers')"
				class="speed-search"
				:placeholder="t('Search models or providers')"
			/>
			<div v-if="models.length" class="speed-grid">
				<ModelSpeedCardComponent
					v-for="model in models"
					:key="speedModelKey(model)"
					:model="model"
					:buckets="state.data.buckets"
					:bucket="state.data.bucket"
					:timezone="state.data.timezone"
					:scales="scales"
					:bands="bands"
					:saturation-tps="state.saturationTps"
					:axis-end="axisEnd"
				/>
			</div>
			<SpeedEmptyStateComponent
				class="speed-empty-slot"
				v-else
				:description="
					count
						? t('No models or providers match “{query}”', { query: state.query.trim() })
						: t('No measurable output speed data in the selected range')
				"
			/>
			<div v-if="without.length" class="speed-without">
				<div>{{ t("Model/provider pairs with calls but no measurable output speed") }}</div>
				<p>
					{{
						t(
							"These model/provider pairs only have calls that cannot be measured in this range (image generation, retrieval tools, failed requests, fewer than",
						)
					}}
					{{ state.data.min_output_tokens ?? 20 }}
					{{ t("tokens of output, or a generation window after the first token shorter than") }}
					{{ state.data.min_generation_window_ms ?? 300 }} {{ t("ms), or every bucket has fewer than") }}
					{{ state.data.min_bucket_requests ?? 3 }}
					{{
						t(
							'requests; that is why they have no TPS curve. They are listed to explain "why a model shows up here with no chart".',
						)
					}}
				</p>
				<div class="speed-without-models">
					<ModelName
						v-for="entry in without"
						:key="speedModelKey(entry)"
						class="speed-without-model"
						:model="entry.model"
						:provider="entry.supplier"
						:size="14"
						:title="withoutTitle(entry)"
					>
						<span class="speed-without-name">{{ entry.model }}</span>
						<span v-if="entry.supplierLabel" class="speed-without-provider">· {{ entry.supplierLabel }}</span>
						<span class="speed-without-calls">({{ formatNumberWithCommas(entry.calls) }})</span>
					</ModelName>
				</div>
			</div>
		</template>
	</div>
</template>

<style scoped>
.speed-empty-slot {
	margin: 0 8px;
}
</style>
