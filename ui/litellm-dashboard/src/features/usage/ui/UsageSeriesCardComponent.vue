<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { usageEntityLabel, type UsageEntityKind } from "../logic/UsageEntityLabels";
import { computed, ref, watch } from "vue";
import UiTable from "../../platform/ui/UiTable.vue";
import type { UiTableColumn, UiTableRow } from "../../platform/support/UiTypes";
import UsageMergedChart from "./charts/UsageMergedChartComponent.vue";
import UsageChartLoader from "./UsageChartLoaderComponent.vue";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { formatNumberWithCommas } from "../../formatting/logic/NumberFormattingLogic";
import { activityTooltipRows, type ActivitySeries, type ActivitySeriesChart, type ActivitySeriesEntity } from "../logic/UsageSeriesLogic";
import type { ChartRow } from "../logic/UsageChartLogic";
import { padUsageRows } from "../logic/UsageEmptyDaysLogic";
/**
 * 一张「Token 柱 + 花费流量带」的合并日图。
 *
 * 这里原本是并排两张卡：一张 Token 堆叠柱、一张花费堆叠柱。读者关心的是「同一个实体这段
 * 时间用了多少 token、又花了多少钱」，两张并排的图要求眼神在左右之间来回对齐日期，实体
 * 一多还容易看串行。合并之后图例只有一份，悬浮时同一天的 token 与花费并排给出。
 *
 * 花费做成流量带而不是第二组柱子：花费是连续消耗，平滑的堆叠带比一摞柱子更能说明「这段
 * 时间一直在花钱」；token 仍用柱子，因为它是按天结算的量，柱子的离散感更准确。
 *
 * 两块楼层各有一条刻度。token 是十亿级、花费是百美元级，共用一根轴会把花费压成贴着零线
 * 的平线，所以合并图必须双纵轴。
 */
const props = defineProps<{
	series: ActivitySeries;
	entityKind: UsageEntityKind;
	/** 所选范围内每一天；用来给没有请求的日子补占位。 */
	dates?: string[];
	/** 明细还在路上时先撑住卡片，避免先闪一句「范围内没有用量」。 */
	loading?: boolean;
	isDateChanging?: boolean;
	/** 图表高度；展开区的交叉图一屏要放好几张，比页面顶部的趋势图矮一档。 */
	height?: number;
}>();
const money = useMoneyFormatter();
const noun = computed(() => usageEntityLabel(props.entityKind));
const nounLower = computed(() => usageEntityLabel(props.entityKind, true));

const tokensChart = computed<ActivitySeriesChart>(() => props.series.tokens);
const spendChart = computed<ActivitySeriesChart>(() => props.series.spend);
/**
 * 花费系列在合并行里的键前缀。
 *
 * 两张图用的是同一批实体名，直接摊进同一行会让「花费」覆盖「token」。加前缀之后一份行
 * 数组同时装两套指标，槽位、日期标签和 No data 判定就只有一个来源。
 */
const SPEND_PREFIX = "spend:";
const tokenRows = computed(() => padUsageRows(tokensChart.value.rows, props.dates ?? []));
const spendRowsByDate = computed(() => new Map(spendChart.value.rows.map((row) => [String(row.date ?? ""), row])));
const rows = computed(() =>
	tokenRows.value.map((row) => {
		const spendRow = spendRowsByDate.value.get(String(row.date ?? "")),
			merged: ChartRow = { ...row };
		for (const label of spendChart.value.categories) merged[SPEND_PREFIX + label] = spendRow ? (spendRow[label] ?? null) : null;
		return merged;
	}),
);
const bandCategories = computed(() => spendChart.value.categories.map((label) => SPEND_PREFIX + label));
/**
 * 图例取两张图实体的并集并按 Token 榜排序。
 *
 * 颜色由 `activitySeriesColors` 按「Token 榜 → 花费榜」的顺序一次分配，同一实体在两套指标
 * 里同色，所以图例只需要一份名字，不必分别标注「哪个颜色是 token、哪个是花费」。
 */
const legend = computed(() => {
	const entries = tokensChart.value.slices.map((slice) => ({ label: slice.label, color: slice.color })),
		seen = new Set(entries.map((entry) => entry.label));
	for (const slice of spendChart.value.slices) {
		if (seen.has(slice.label)) continue;
		seen.add(slice.label);
		entries.push({ label: slice.label, color: slice.color });
	}
	return entries;
});
const title = computed(() => t("Token usage and spend by {entity}", { entity: noun.value }));
/** 聚光只降低其它系列的透明度；不隐藏，累计柱高仍与所有实体合计一致。 */
const spotlight = ref<string | null>(null);
watch(
	() => legend.value.map((entry) => entry.label),
	(labels) => {
		if (spotlight.value && !labels.includes(spotlight.value)) spotlight.value = null;
	},
	{ immediate: true },
);
function toggleSpotlight(label: string): void {
	spotlight.value = spotlight.value === label ? null : label;
}
/**
 * 全区间花费都是 0：图例照列实体（免费模型、按 $0 记账的请求），但带子只能贴着零线。
 * 补一句说明，读者才不会把它当成下方那层没画出来。
 */
const noSpend = computed(() => spendChart.value.slices.length > 0 && spendChart.value.slices.every((slice) => slice.spend === 0));
const hint = computed(() => {
	const base = t("Bars show daily tokens and bands show daily spend. Each {entity} has its own color.", { entity: nounLower.value });
	return noSpend.value ? base + " " + t("No spend was recorded in this range.") : base;
});
/**
 * 十亿级 token 用 1.2B 这类紧凑写法，否则纵轴会被 11 位数字撑爆。
 * 刻度值来自浮点除法（可能是 999999999.9999999），阈值留半个单位再取整，避免
 * 同一根轴上出现 “2.0B” 与 “1,000,000,000” 两种写法互相挤压。
 */
function tokens(value: number): string {
	const magnitude = Math.abs(value);
	if (magnitude >= 1e9 - 0.5) return formatNumberWithCommas(value, 1, true);
	if (magnitude >= 1e6 - 0.5) return formatNumberWithCommas(value, 0, true);
	return formatNumberWithCommas(value, 0, false);
}
function exactTokens(value: number): string {
	return formatNumberWithCommas(value, 0, false);
}
function spend(value: number): string {
	return money(value, 2);
}
function axisSpend(value: number): string {
	return money(value, "compact");
}
/** 某一行的花费视图：把合并行还原成花费图认识的行，复用它的排序与过滤规则。 */
function spendRowOf(row: ChartRow): ChartRow {
	const restored: ChartRow = { date: row.date };
	for (const label of spendChart.value.categories) restored[label] = row[SPEND_PREFIX + label] ?? null;
	return restored;
}
const entityColumns: readonly UiTableColumn[] = [
	{
		key: "label",
		get label() {
			return t("Name");
		},
		sortable: true,
		width: 240,
	},
	{
		key: "tokens",
		get label() {
			return t("Tokens");
		},
		sortable: true,
		initialSortOrder: "desc",
		align: "right",
		width: 140,
	},
	{
		key: "spend",
		get label() {
			return t("Spend");
		},
		sortable: true,
		initialSortOrder: "desc",
		align: "right",
		width: 110,
	},
	{
		key: "cacheRead",
		get label() {
			return t("Cache read");
		},
		sortable: true,
		initialSortOrder: "desc",
		align: "right",
		width: 160,
	},
	{
		key: "rate",
		get label() {
			return t("Cache hit rate");
		},
		sortable: true,
		initialSortOrder: "desc",
		align: "right",
		width: 130,
	},
];
/** 默认按 Token 降序；列标题也是可访问的原生排序按钮，逐实体数值与图表同源。 */
const entityRows = computed<readonly UiTableRow[]>(
	() =>
		[...props.series.entities]
			.sort((left, right) => right.tokens - left.tokens || left.label.localeCompare(right.label))
			.map((entity) => ({ ...entity })) as unknown as readonly UiTableRow[],
);
function entityOf(row: UiTableRow): ActivitySeriesEntity {
	return row as unknown as ActivitySeriesEntity;
}
function entityRate(row: UiTableRow): string {
	const rate = entityOf(row).rate;
	return rate === null ? "—" : Math.round(rate) + "%";
}
function tokenTotal(entries: { value: number }[]): string {
	return exactTokens(entries.reduce((sum, entry) => sum + entry.value, 0));
}
function spendTotal(entries: { value: number }[]): string {
	return spend(entries.reduce((sum, entry) => sum + entry.value, 0));
}
</script>
<template>
	<div class="usage-series-chart">
		<div class="usage-trends-head">
			<h2>{{ title }}</h2>
			<p class="usage-trends-hint">{{ hint }}</p>
		</div>
		<UsageChartLoader v-if="loading" :is-date-changing="isDateChanging" />
		<template v-else>
			<div v-if="legend.length" class="usage-trends-legend" @keydown.esc="spotlight = null">
				<button
					v-for="entry in legend"
					:key="entry.label"
					type="button"
					class="usage-legend-button"
					:class="{ 'usage-legend-button--dimmed': spotlight && spotlight !== entry.label }"
					:aria-pressed="spotlight === entry.label"
					:title="entry.label"
					@click="toggleSpotlight(entry.label)"
				>
					<i :style="{ backgroundColor: entry.color }" />{{ entry.label }}
				</button>
			</div>
			<p v-else class="usage-trends-empty">{{ t("No {entity} usage in the selected range.", { entity: nounLower }) }}</p>
			<UsageMergedChart
				v-if="legend.length"
				:data="rows"
				index="date"
				:categories="tokensChart.categories"
				:band-categories="bandCategories"
				:colors="tokensChart.colors"
				:band-colors="spendChart.colors"
				:focused="spotlight"
				:height="height ?? 380"
				:y-axis-width="76"
				:format="tokens"
				:band-format="axisSpend"
			>
				<template #tooltip="{ row }">
					<div class="usage-merged-tooltip">
						<p class="usage-trends-tooltip-date">{{ String(row.date ?? "") }}</p>
						<div class="usage-merged-tooltip-columns">
							<div class="usage-merged-tooltip-column">
								<p class="usage-merged-tooltip-head">
									<span>{{ t("Tokens") }}</span
									><b>{{ tokenTotal(activityTooltipRows(tokensChart, row)) }}</b>
								</p>
								<div v-for="entry in activityTooltipRows(tokensChart, row)" :key="entry.label">
									<span :title="entry.label"><i :style="{ backgroundColor: entry.color }" />{{ entry.label }}</span
									><b>{{ exactTokens(entry.value) }}</b>
								</div>
							</div>
							<div class="usage-merged-tooltip-column">
								<p class="usage-merged-tooltip-head">
									<span>{{ t("Spend") }}</span
									><b>{{ spendTotal(activityTooltipRows(spendChart, spendRowOf(row))) }}</b>
								</p>
								<div v-for="entry in activityTooltipRows(spendChart, spendRowOf(row))" :key="entry.label">
									<span :title="entry.label"><i :style="{ backgroundColor: entry.color }" />{{ entry.label }}</span
									><b>{{ spend(entry.value) }}</b>
								</div>
							</div>
						</div>
					</div>
				</template>
			</UsageMergedChart>
			<details v-if="series.entities.length" class="usage-activity-details">
				<summary>{{ t("All {entity} in the selected range", { entity: nounLower }) }} · {{ series.entities.length }}</summary>
				<p class="usage-activity-details-hint">
					{{
						t("Click a column heading to sort. The default order is Token descending. Totals cover the entire selected range.")
					}}
				</p>
				<UiTable :columns="entityColumns" :rows="entityRows" row-key="label" compact>
					<template #cell-tokens="{ row }">{{ exactTokens(entityOf(row).tokens) }}</template>
					<template #cell-spend="{ row }">{{ spend(entityOf(row).spend) }}</template>
					<template #cell-cacheRead="{ row }">{{ exactTokens(entityOf(row).cacheRead) }}</template>
					<template #cell-rate="{ row }">{{ entityRate(row) }}</template>
				</UiTable>
			</details>
		</template>
	</div>
</template>
