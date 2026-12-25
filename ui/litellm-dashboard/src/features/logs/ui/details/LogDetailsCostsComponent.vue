<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import type { LogEntry } from "../../support/LogsModels";
import { costView } from "../../logic/LogDetailsMetricsLogic";
import { formatFreshness } from "../../../models/support/UpstreamModelInfoModels";
import { priceBackfill, priceSnapshot, priceSnapshotRows, upstreamPriceFields } from "../../support/LogsPriceModels";
import { tokenCostBreakdown } from "../../logic/LogsPresentationLogic";
import { useMoneyFormatter } from "../../../formatting/stores/PriceDisplayStore";
import LogsPriceTierBadge from "../LogsPriceTierBadgeComponent.vue";
const props = defineProps<{ log: LogEntry }>();
const money = useMoneyFormatter();
const view = computed(() =>
	costView(
		props.log.metadata?.cost_breakdown,
		props.log.spend ?? 0,
		props.log.prompt_tokens,
		props.log.completion_tokens,
		props.log.cache_hit,
	),
);
// 费用按有效数字显示：一次请求的金额量级横跨六个数量级，固定小数位在两端都错
// （$0.0031 会补成八位小数，极小费用会被抹成近似零）。
const format = (value: number | undefined) => money(value, "significant", props.log);
// 单价在请求发生时冻结；详情页直接铺开，不再用图标让人猜来源。
const snapshot = computed(() => priceSnapshot(props.log));
const priceRows = computed(() => (snapshot.value === undefined ? [] : priceSnapshotRows(snapshot.value)));
const upstreamPriced = computed(() => upstreamPriceFields(snapshot.value).length > 0);
// 补记行不冒充“请求时冻结”：标题与角标都标出来，鼠标悬停给出补记原因。
const backfill = computed(() => priceBackfill(props.log));
// 缓存费用与列表行费用气泡共用 tokenCostBreakdown 的推导（含历史行的总数减法兜底），详情不另算。
const cacheCost = computed(() => tokenCostBreakdown(props.log).cacheInputCost);
// 只有单价快照（峰谷档位/补记/实收单价列）而没有费用明细的历史行也要露出单价区，
// 否则列表费用格里的峰时角标在详情里找不到出处。
const showPrices = computed(
	() => snapshot.value !== undefined && (priceRows.value.length > 0 || snapshot.value.peak !== undefined || backfill.value !== undefined),
);
const percent = (value: number | undefined) => (value === undefined ? "-" : (value * 100).toFixed(2) + "%");
</script>
<template>
	<div v-if="view.visible || showPrices" class="ld-costs">
		<div v-if="showPrices && snapshot" class="ld-costs__prices">
			<div class="ld-costs__prices-title">
				{{ t("Billing unit price (") }}{{ backfill ? t("Backfilled") : t("Frozen at request time") }}）
				<LogsPriceTierBadge :peak="snapshot.peak" />
				<span v-if="upstreamPriced" class="ld-costs__prices-badge">{{ t("Includes upstream price") }}</span>
				<span v-if="backfill" class="ld-costs__prices-badge is-backfill" :title="backfill.reason ?? backfill.at">{{
					t("Backfilled")
				}}</span>
			</div>
			<div class="ld-costs__prices-rows">
				<span v-for="row in priceRows" :key="row.field" class="ld-costs__prices-item" :class="{ 'is-upstream': row.fromUpstream }">
					<span class="ld-costs__muted">{{ row.label }}</span>
					<span
						:title="
							snapshot.peak && snapshot.peak.multiplier > 1
								? `基础价 ${row.perMillion}/1M ×${snapshot.peak.multiplier}`
								: undefined
						"
						>{{ row.appliedPerMillion }}/1M</span
					>
					<span class="ld-costs__muted">{{ row.sourceLabel }}</span>
				</span>
			</div>
			<div v-if="snapshot.upstream" class="ld-costs__prices-source">
				{{ t("Upstream") }} {{ snapshot.upstream.upstreamModel }} · {{ snapshot.upstream.source }} {{ t("· fetched at") }}
				{{ formatFreshness(snapshot.upstream.fetchedAt) }}
			</div>
		</div>
		<div v-if="view.visible" class="ld-costs__group">
			<div v-if="cacheCost !== undefined" class="ld-costs__row">
				<span>{{ t("Cache Input Cost:") }}</span
				><span>{{ format(cacheCost) }}</span>
			</div>
			<div class="ld-costs__row">
				<span>{{ t("Input Cost:") }}</span
				><span
					>{{ format(view.input)
					}}<span v-if="log.prompt_tokens !== undefined" class="ld-costs__muted">
						({{ log.prompt_tokens?.toLocaleString() }} {{ t("prompt tokens)") }}</span
					></span
				>
			</div>
			<div class="ld-costs__row">
				<span>{{ t("Output Cost:") }}</span
				><span
					>{{ format(view.output)
					}}<span v-if="log.completion_tokens !== undefined" class="ld-costs__muted">
						({{ log.completion_tokens?.toLocaleString() }} {{ t("completion tokens)") }}</span
					></span
				>
			</div>
			<div v-if="(view.number('tool_usage_cost') ?? 0) > 0" class="ld-costs__row">
				<span>{{ t("Tool Usage Cost:") }}</span
				><span>{{ format(view.number("tool_usage_cost")) }}</span>
			</div>
			<div v-if="(log.mcp_tool_call_count || 0) > 0 && (log.mcp_tool_call_spend || 0) > 0" class="ld-costs__row">
				<span>{{ t("MCP Tool Calls (incl.):") }}</span
				><span
					>{{ format(log.mcp_tool_call_spend ?? undefined)
					}}<span class="ld-costs__muted">
						{{ t("(from") }} {{ log.mcp_tool_call_count }} {{ t("MCP calls, included in total)") }}</span
					></span
				>
			</div>
			<div v-for="[key, value] in view.additional" :key="key" class="ld-costs__row">
				<span>{{ key }}:</span><span>{{ format(value) }}</span>
			</div>
		</div>
		<div v-if="view.visible && !view.isCached" class="ld-costs__original">
			<div class="ld-costs__row">
				<span>{{ t("Original LLM Cost:") }}</span
				><span>{{ format(view.original) }}</span>
			</div>
		</div>
		<div v-if="view.discount || view.margin" class="ld-costs__adjustments">
			<div v-if="view.number('discount_percent')" class="ld-costs__row">
				<span>{{ t("Discount (") }}{{ percent(view.number("discount_percent")) }}):</span
				><span>-{{ format(view.number("discount_amount")) }}</span>
			</div>
			<div v-if="view.number('discount_amount') !== undefined && view.number('discount_percent') === undefined" class="ld-costs__row">
				<span>{{ t("Discount Amount:") }}</span
				><span>-{{ format(view.number("discount_amount")) }}</span>
			</div>
			<div v-if="view.number('margin_percent')" class="ld-costs__row">
				<span>{{ t("Margin (") }}{{ percent(view.number("margin_percent")) }}):</span
				><span>+{{ format((view.number("margin_total_amount") || 0) - (view.number("margin_fixed_amount") || 0)) }}</span>
			</div>
			<div v-if="view.number('margin_fixed_amount')" class="ld-costs__row">
				<span>{{ t("Margin:") }}</span
				><span>+{{ format(view.number("margin_fixed_amount")) }}</span>
			</div>
		</div>
		<div class="ld-costs__final">
			<div class="ld-costs__row">
				<span>{{ t("Final Calculated Cost:") }}</span
				><span>{{ format(view.total) }}{{ view.isCached ? " " + t("(Cached)") : "" }}</span>
			</div>
		</div>
	</div>
</template>
