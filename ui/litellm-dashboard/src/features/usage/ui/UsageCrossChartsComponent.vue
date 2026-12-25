<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UsageSeriesCard from "./UsageSeriesCardComponent.vue";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import { dailyActivityApi } from "../data/DailyActivityData";
import {
	crossActivitySeries,
	crossDimensionKind,
	crossDetailView,
	crossDimensions,
	hasCrossData,
	type UsageCrossEntityKind,
} from "../logic/UsageCrossLogic";
import type { UsageCrossBreakdown, UsageCrossDimension, UsageQuery, UsageTeam } from "../support/UsageModels";

/**
 * 展开区里的「这个实体在其它维度上怎么用的」图表组。
 *
 * 折叠列表给的是当前维度的排名，展开后想知道的是同一批用量摊在模型、Key、Endpoint 上
 * 各是什么形状；数据来自同一批已按实体过滤的行（后端 `cross=1`），所以每天各段之和
 * 就是上面统计卡的总量，不会出现对不上的两套数字。
 */
const props = defineProps<{
	/** 当前展开的实体种类，决定请求哪个明细视图、补哪几个其它维度。 */
	kind: UsageCrossEntityKind;
	/** 实体主键，原样作为 detail 的 entity 参数。 */
	entity: string;
	/** 当前日期范围与主体；为空时不发请求。 */
	query: UsageQuery | null;
	/** 是否可看上游账号维度；与后端 `isUsageAdmin` 同口径。 */
	allowAccounts: boolean;
	/** 所选范围内每一天，交给卡片补齐没有请求的日子。 */
	dates?: string[];
}>();
const app = useApplicationStore();
const breakdown = ref<UsageCrossBreakdown | null>(null),
	loading = ref(false),
	failed = ref(false);
/** teams 只用来把 Key 指纹换成可读名称；与折叠列表用的是同一份数据。 */
const teams = computed<UsageTeam[]>(() => app.state.teams);
const dimensions = computed<UsageCrossDimension[]>(() => crossDimensions(props.kind, props.allowAccounts));
/**
 * 每个维度一张合并图。
 *
 * 这里原本每个维度出两张卡（花费一张、Token 一张），四个维度就是八张并排的图。合并之后
 * 一张卡同时给出 token 柱与花费带，维度数量直接减半，宽屏下两列也还装得下。
 */
const cards = computed(() =>
	dimensions.value.map((dimension) => ({
		key: dimension,
		kind: crossDimensionKind(dimension),
		series: crossActivitySeries(breakdown.value, dimension, teams.value),
	})),
);
const hasData = computed(() => hasCrossData(breakdown.value, dimensions.value));
let controller: AbortController | null = null;
/**
 * 取当前实体的交叉拆分。
 *
 * 日期范围或实体一变就重新请求：交叉拆分与明细同源，留着旧范围的柱子会与上面的统计卡
 * 对不上。旧请求用同一个 controller 取消，避免慢响应盖掉新范围。
 */
async function load(): Promise<void> {
	const query = props.query;
	controller?.abort();
	controller = null;
	// 先清空：新范围还在路上时继续画旧柱子，读者会把它当成当前范围。
	breakdown.value = null;
	failed.value = false;
	if (!query) {
		loading.value = false;
		return;
	}
	const current = new AbortController();
	controller = current;
	loading.value = true;
	try {
		const detail = await dailyActivityApi.detail(query, crossDetailView(props.kind), 1, current.signal, {
			entity: props.entity,
			cross: true,
		});
		if (!current.signal.aborted) breakdown.value = detail.cross ?? null;
	} catch {
		// 交叉图是补充信息：取不到就整块不画，不在展开区里堆一条错误提示。
		if (!current.signal.aborted) failed.value = true;
	} finally {
		if (!current.signal.aborted) loading.value = false;
	}
}
watch(
	() => [props.query?.from?.getTime(), props.query?.to?.getTime(), props.query?.selected.join(","), props.entity],
	() => {
		void load();
	},
	{ immediate: true },
);
onBeforeUnmount(() => controller?.abort());
</script>
<template>
	<div v-if="!failed && (loading || hasData)" class="usage-cross-charts" data-testid="usage-cross-charts">
		<UiCard v-for="card in cards" :key="card.key" appearance="tremor" class="usage-trends-card">
			<UsageSeriesCard :series="card.series" :entity-kind="card.kind" :dates="dates" :height="300" :loading="loading" />
		</UiCard>
	</div>
	<p v-else-if="!failed" class="usage-cross-empty">
		{{ t("No usage recorded in other dimensions for this") }} {{ kind === "account" ? "account" : kind }}
		{{ t("in the selected range.") }}
	</p>
</template>
