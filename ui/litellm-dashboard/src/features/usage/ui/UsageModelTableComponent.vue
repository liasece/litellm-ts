<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import "../styles/UsageTablesStyles.css";
import { computed, ref } from "vue";
import UiTable from "../../platform/ui/UiTable.vue";
import type { UiTableColumn, UiTableRow } from "../../platform/support/UiTypes";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import UsageChart from "./charts/UsageChartComponent.vue";
import UsageTokensCell from "./UsageTokensCellComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import type { ModelRanking } from "../support/UsageModels";
const props = defineProps<{ rows: ModelRanking[] }>();
const limit = ref(5),
	mode = ref("table"),
	money = useMoneyFormatter(),
	visible = computed(() => props.rows.slice(0, limit.value));
const tableRows = computed<readonly UiTableRow[]>(() => visible.value as unknown as readonly UiTableRow[]);
const columns: readonly UiTableColumn[] = [
	{
		key: "key",
		get label() {
			return t("Model");
		},
		width: 280,
	},
	{
		key: "spend",
		get label() {
			return t("Spend");
		},
		width: 160,
	},
	{
		key: "successful_requests",
		get label() {
			return t("Successful");
		},
		width: 130,
		cellClass: "usage-success",
	},
	{
		key: "failed_requests",
		get label() {
			return t("Failed");
		},
		width: 100,
		cellClass: "usage-failed",
	},
	{
		key: "tokens",
		label: "Tokens",
		width: 150,
		get tooltip() {
			return t("Cache read, input (excluding cache reads) and output tokens, plus the share of all tokens read from cache.");
		},
	},
];
function modelRow(row: UiTableRow): ModelRanking {
	return row as unknown as ModelRanking;
}
</script>
<template>
	<div class="usage-model-table-toolbar">
		<div class="usage-segmented">
			<button v-for="n in [5, 10, 25, 50]" :key="n" :class="{ active: limit === n }" @click="limit = n">{{ n }}</button>
		</div>
		<div>
			<button :class="{ active: mode === 'table' }" @click="mode = 'table'">{{ t("Table View") }}</button
			><button :class="{ active: mode === 'chart' }" @click="mode = 'chart'">{{ t("Chart View") }}</button>
		</div>
	</div>
	<UiTable
		v-if="mode === 'table'"
		:columns="columns"
		:rows="tableRows"
		row-key="key"
		fixed-layout
		mobile-cards
		:sticky-header="limit > 5"
		:body-max-height="limit > 5 ? 360 : undefined"
		:empty-text="t('No logs found')"
	>
		<template #cell-key="{ row }"
			><ModelName class="usage-model-cell" :model="modelRow(row).key" :size="16" :truncate="true"
		/></template>
		<template #cell-spend="{ row }">{{ money(modelRow(row).spend, 2, modelRow(row).key) }}</template>
		<template #cell-successful_requests="{ row }">{{ modelRow(row).successful_requests.toLocaleString() }}</template>
		<template #cell-failed_requests="{ row }">{{ modelRow(row).failed_requests.toLocaleString() }}</template>
		<template #cell-tokens="{ row }"><UsageTokensCell :metrics="modelRow(row).metrics" /></template>
	</UiTable>
	<div v-else class="usage-model-chart">
		<UsageChart
			:data="visible as unknown as Record<string, unknown>[]"
			index="key"
			model-tooltip
			:categories="['spend']"
			horizontal
			:height="visible.length * 40"
			:y-axis-width="200"
			:format="(v) => money(v, 2)"
		/>
	</div>
</template>
