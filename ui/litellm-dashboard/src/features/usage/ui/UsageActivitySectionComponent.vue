<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UsageChart from "./charts/UsageChartComponent.vue";
import UsageLegend from "./charts/UsageLegendComponent.vue";
import UsageKeyModel from "./UsageKeyModelComponent.vue";
import UsageCrossCharts from "./UsageCrossChartsComponent.vue";
import type { UsageCrossEntityKind } from "../logic/UsageCrossLogic";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { formatNumberWithCommas } from "../../formatting/logic/NumberFormattingLogic";
import { tokenChartFields, usageTokenBreakdown } from "../logic/UsageTokenLogic";
import type { ModelActivityData, DailyData, UsageQuery } from "../support/UsageModels";
import { isNoDataRow, padUsageRows } from "../logic/UsageEmptyDaysLogic";
import type { ChartRow } from "../logic/UsageChartLogic";
const props = defineProps<{
	metrics: ModelActivityData;
	hidePromptCachingMetrics?: boolean;
	dates?: string[];
	/** 展开区交叉图要的上下文：实体种类、主键、日期范围与主体。 */
	kind?: UsageCrossEntityKind;
	entity?: string;
	query?: UsageQuery | null;
	allowAccounts?: boolean;
}>();
const money = useMoneyFormatter(),
	number = (n: number) => formatNumberWithCommas(n, 0, false);
const keyLabels = computed(() => {
	const labels = props.metrics.top_api_keys.map((k) => {
		const label = k.key_alias || k.key_name || k.api_key.slice(0, 10) + "...";
		return k.team_id ? label + " (team_id: " + k.team_id + ")" : label;
	});
	const counts = new Map<string, number>();
	for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);
	return labels.map((label, i) =>
		counts.get(label)! > 1 ? label + " (" + props.metrics.top_api_keys[i].api_key.slice(0, 8) + ")" : label,
	);
});
const keys = computed(() => props.metrics.top_api_keys.map((k, i) => ({ ...k, key: keyLabels.value[i] })));
const bySpend = computed(() => [...keys.value].sort((a, b) => b.spend - a.spend)),
	byTokens = computed(() => [...keys.value].sort((a, b) => b.tokens - a.tokens));
const tokens = computed(() =>
	usageTokenBreakdown({
		prompt_tokens: props.metrics.prompt_tokens,
		completion_tokens: props.metrics.completion_tokens,
		total_tokens: props.metrics.total_tokens,
		cache_read_input_tokens: props.metrics.total_cache_read_input_tokens,
		cache_creation_input_tokens: props.metrics.total_cache_creation_input_tokens,
	}),
);
/** 补齐范围内每一天：这个实体当天没有请求的日子也占位，图上标成 No data 而不是被略过。 */
const dailyRows = computed<ChartRow[]>(() => padUsageRows(props.metrics.daily_data, props.dates ?? []));
const tokenDays = computed(() =>
	dailyRows.value.map((row) => (isNoDataRow(row) ? row : { date: row.date, ...tokenChartFields((row as unknown as DailyData).metrics) })),
);

const charts = computed(() => [
	{
		title: t("Token Usage"),
		kind: "area" as const,
		data: tokenDays.value,
		categories: ["input", "output", "cache_read"],
		colors: ["blue", "cyan", "emerald"],
		legendCategories: ["input", "output", "cache_read", "hit_rate"],
		legendColors: ["blue", "cyan", "emerald", "amber"],
		dashed: [false, false, false, true],
		yAxisWidth: 88,
		secondaryCategories: ["hit_rate"],
		format: number,
	},
	{
		title: t("Requests per day"),
		kind: "bar" as const,
		data: dailyRows.value,
		categories: ["metrics.api_requests"],
		colors: ["blue"],
		format: (v: number) => (v >= 1e6 ? (v / 1e6).toFixed(2) + "M" : v >= 1000 ? v / 1000 + "k" : String(v)),
	},
	{
		title: t("Success vs Failed Requests"),
		kind: "area" as const,
		data: dailyRows.value,
		categories: ["metrics.successful_requests", "metrics.failed_requests"],
		colors: ["green", "red"],
		format: (v: number) => v.toLocaleString(),
	},
	...(!props.hidePromptCachingMetrics
		? [
				{
					cacheTotals: true,
					title: t("Prompt Caching Metrics"),
					kind: "area" as const,
					data: dailyRows.value,
					categories: ["metrics.cache_read_input_tokens", "metrics.cache_creation_input_tokens"],
					colors: ["cyan", "purple"],
					yAxisWidth: 88,
					format: number,
				},
			]
		: []),
]);
</script>
<template>
	<div class="usage-model-section">
		<div class="usage-grid-four">
			<UiCard appearance="tremor"
				><p>{{ t("Total Requests") }}</p>
				<h2>{{ metrics.total_requests.toLocaleString() }}</h2></UiCard
			><UiCard appearance="tremor"
				><p>{{ t("Total Successful Requests") }}</p>
				<h2>{{ metrics.total_successful_requests.toLocaleString() }}</h2></UiCard
			><UiCard appearance="tremor"
				><p>{{ t("Total Tokens") }}</p>
				<h2>{{ number(metrics.total_tokens) }}</h2>
				<p>{{ tokens.hitRate }}{{ t("% cache hit rate") }}</p></UiCard
			><UiCard appearance="tremor"
				><p>{{ t("Total Spend") }}</p>
				<h2>{{ money(metrics.total_spend, 2) }}</h2>
				<p>{{ money(metrics.total_spend / metrics.total_successful_requests, 3) }} {{ t("per successful request") }}</p></UiCard
			>
		</div>
		<div class="usage-model-key-charts">
			<template v-if="keys.length">
				<UiCard v-for="metric in ['spend', 'tokens']" :key="metric" appearance="tremor"
					><h2>{{ t("Top Virtual Keys by") }} {{ metric === "spend" ? t("Spend") : "Tokens" }}</h2>
					<div class="usage-model-key-bars">
						<UsageChart
							:data="metric === 'spend' ? bySpend : byTokens"
							index="key"
							:categories="[metric]"
							:colors="[metric === 'spend' ? 'cyan' : 'indigo']"
							horizontal
							:height="keys.length * 36 + 30"
							:y-axis-width="160"
							:format="metric === 'spend' ? (v) => money(v, 2) : number"
						/></div
				></UiCard>
			</template>
		</div>
		<!-- 展开区的按日拆分：原先只有一张单序列的 Spend per day，看不出花费落在哪些模型/Key/Endpoint 上。 -->
		<UsageCrossCharts
			v-if="kind && entity && query"
			:kind="kind"
			:entity="entity"
			:query="query"
			:allow-accounts="allowAccounts ?? false"
			:dates="dates"
		/>
		<UsageKeyModel :models="metrics.top_models" />
		<div class="usage-model-time-charts">
			<UiCard v-for="chart in charts" :key="chart.title" appearance="tremor"
				><header>
					<h2>{{ chart.title }}</h2>
					<UsageLegend
						:categories="chart.legendCategories ?? chart.categories"
						:colors="chart.legendColors ?? chart.colors"
						:dashed="chart.dashed"
					/>
				</header>
				<div v-if="'cacheTotals' in chart" class="usage-cache-totals">
					<p>{{ t("Cache Read:") }} {{ number(metrics.total_cache_read_input_tokens) }} tokens</p>
					<p>{{ t("Cache Creation:") }} {{ number(metrics.total_cache_creation_input_tokens) }} tokens</p>
				</div>
				<UsageChart
					:data="chart.data"
					index="date"
					:categories="chart.categories"
					:colors="chart.colors"
					:kind="chart.kind"
					:y-axis-width="chart.yAxisWidth"
					:secondary-categories="chart.secondaryCategories"
					:height="240"
					:format="chart.format"
			/></UiCard>
		</div>
	</div>
</template>
