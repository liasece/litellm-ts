<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { usageEntityLabel, type UsageEntityKind } from "../logic/UsageEntityLabels";
import { computed, ref, watch } from "vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UsageChart from "./charts/UsageChartComponent.vue";
import UsageSeriesCard from "./UsageSeriesCardComponent.vue";
import { activityRateTooltipRows, type ActivitySeries } from "../logic/UsageSeriesLogic";
import { usageLineDash } from "../logic/UsageLineSeriesLogic";
import type { ChartRow } from "../logic/UsageChartLogic";
import { padUsageRows } from "../logic/UsageEmptyDaysLogic";
const props = defineProps<{
	series: ActivitySeries;
	entityKind: UsageEntityKind;
	/** 所选范围内每一天；用来给三张图补齐没有请求的日子。 */
	dates?: string[];
}>();
const noun = computed(() => usageEntityLabel(props.entityKind));
const nounLower = computed(() => usageEntityLabel(props.entityKind, true));
/** Token/spend 卡两侧各自聚光；命中率图用线型 + 颜色双重编码，选中不改变数值。 */
const spotlight = ref<string | null>(null);
watch(
	() => props.series.hitRate.categories,
	(labels) => {
		if (spotlight.value && !labels.includes(spotlight.value)) spotlight.value = null;
	},
	{ immediate: true },
);
function toggleSpotlight(label: string): void {
	spotlight.value = spotlight.value === label ? null : label;
}

function day(row: ChartRow): string {
	return String(row.date ?? "");
}
/**
 * 命中率图只画有 token 的实体；它们全都没有缓存读取时，一条 0% 的平线不比一句结论
 * 更有信息量，还会把纵轴压成 0–4% 这种读不出刻度的区间。
 */
const hasCacheReads = computed(() => props.series.hitRate.slices.some((slice) => slice.cacheRead > 0));
const rateChartRows = computed(() => padUsageRows(props.series.hitRate.rows, props.dates ?? []));
const rateHint = computed(() =>
	props.series.hitRate.slices.length
		? t("No tokens were read from cache in the selected range.")
		: t("No tokens recorded for any {entity} in the selected range.", { entity: nounLower.value }),
);
function rateRows(row: ChartRow) {
	return activityRateTooltipRows(props.series.hitRate, row);
}
</script>
<template>
	<section class="usage-trends">
		<UiCard appearance="tremor" class="usage-trends-card" data-testid="activity-tokens-trend">
			<UsageSeriesCard :series="series" :entity-kind="entityKind" :dates="dates" />
		</UiCard>
		<UiCard appearance="tremor" class="usage-trends-card" data-testid="activity-hit-rate-trend">
			<div class="usage-trends-head">
				<h2>{{ t("Cache hit rate by {entity}", { entity: noun }) }}</h2>
				<p class="usage-trends-hint">
					{{
						t(
							"Each color and line style represents a different {entity}. The rate is the daily share of cached tokens in all input and output tokens. Days without requests show no data.",
							{ entity: nounLower },
						)
					}}
				</p>
			</div>
			<div v-if="hasCacheReads" class="usage-trends-legend" @keydown.esc="spotlight = null">
				<button
					v-for="(slice, index) in series.hitRate.slices"
					:key="slice.label"
					type="button"
					class="usage-legend-button"
					:class="{ 'usage-legend-button--dimmed': spotlight && spotlight !== slice.label }"
					:aria-pressed="spotlight === slice.label"
					:title="slice.label + ' · ' + slice.rate + t('% of tokens read from cache')"
					@click="toggleSpotlight(slice.label)"
				>
					<svg class="usage-legend-line" width="24" height="10" viewBox="0 0 24 10" aria-hidden="true">
						<line
							x1="1"
							y1="5"
							x2="23"
							y2="5"
							:stroke="slice.color"
							stroke-width="2.5"
							:stroke-dasharray="usageLineDash(index).join(' ') || undefined"
						/></svg
					><span>{{ slice.label }}</span
					><b>{{ slice.rate }}%</b>
				</button>
			</div>
			<p v-if="!hasCacheReads" class="usage-trends-empty">{{ rateHint }}</p>
			<UsageChart
				v-else
				:data="rateChartRows"
				index="date"
				:categories="series.hitRate.categories"
				:colors="series.hitRate.colors"
				kind="line"
				:legend="false"
				:height="280"
				:y-axis-width="48"
				:line-dashes="true"
				:focused="spotlight"
				:format="(value) => Math.round(value) + '%'"
			>
				<template #tooltip="{ row }"
					><div class="usage-trends-tooltip">
						<p class="usage-trends-tooltip-date">{{ day(row) }}</p>
						<div v-for="entry in rateRows(row)" :key="entry.label">
							<span :title="entry.label"><i :style="{ backgroundColor: entry.color }" />{{ entry.label }}</span
							><b>{{ entry.value }}%</b>
						</div>
					</div></template
				>
			</UsageChart>
		</UiCard>
	</section>
</template>
