<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { formatNumberWithCommas } from "../../formatting/logic/NumberFormattingLogic";
import { usageTokenBreakdown } from "../logic/UsageTokenLogic";
import { requestComposition } from "../logic/UsageRequestCompositionLogic";
import type { UsageMetadata } from "../support/UsageModels";
const props = defineProps<{
	metadata: UsageMetadata;
	totalSpend: number;
	maxBudget: number | null;
	dateRangeLabel: string;
}>();
const money = useMoneyFormatter(),
	number = (v: number) => formatNumberWithCommas(v, 0, false),
	percent = (v: number) => formatNumberWithCommas(v, 1) + "%",
	precisePercent = (v: number) => formatNumberWithCommas(v, 2) + "%";
interface MetricTile {
	label: string;
	value: string;
	color?: string;
	tooltip?: string;
	hint?: string;
}
/** 成功率不是“成功率+失败率=100%”：总数里还包括既非 success 也非 failure 的终态。 */
const composition = computed(() => requestComposition(props.metadata));
const tiles = computed<MetricTile[]>(() => [
	{ label: t("Total Spend"), value: money(props.totalSpend, 4) },
	{ label: t("Max Budget"), value: props.maxBudget === null ? t("No limit") : money(props.maxBudget, 4) },
	{ label: t("Total Requests"), value: composition.value.total.toLocaleString() },
	{
		label: t("Successful Requests"),
		value: composition.value.successful.toLocaleString(),
		color: "#059669",
		hint:
			composition.value.successRate === null
				? t("No requests in the selected range")
				: percent(composition.value.successRate) + " · " + t("success ÷ all requests"),
		tooltip: t("Successful responses divided by all requests, including successful, failed, and unclassified."),
	},
	{
		label: t("Failed Requests"),
		value: composition.value.failed.toLocaleString(),
		color: "#e11d48",
		tooltip: t("Includes routing, tool usage, and other request failures where a provider may not be available."),
	},
	{
		label: t("Other / Unclassified"),
		value: composition.value.unclassified.toLocaleString(),
		color: "#64748b",
		hint: composition.value.unclassifiedShare === null ? undefined : precisePercent(composition.value.unclassifiedShare),
		tooltip: t(
			"Requests with a final status other than success or failure, such as aborted or cancelled requests. Derived as total requests minus successful and failed requests.",
		),
	},
	{
		label: t("Avg. Cost / Request"),
		value: composition.value.total > 0 ? money(props.totalSpend / composition.value.total, 4) : "—",
		tooltip: t("Total spend divided by all requests in the selected range."),
	},
]);
const tokens = computed(() =>
	usageTokenBreakdown({
		prompt_tokens: props.metadata.total_prompt_tokens,
		completion_tokens: props.metadata.total_completion_tokens,
		total_tokens: props.metadata.total_tokens,
		cache_read_input_tokens: props.metadata.total_cache_read_input_tokens,
		cache_creation_input_tokens: props.metadata.total_cache_creation_input_tokens,
	}),
);
const tokenLines = computed(() => [
	{ key: "input", label: t("Input"), value: tokens.value.input, share: tokens.value.inputShare, color: "#2563eb" },
	{ key: "output", label: t("Output"), value: tokens.value.output, share: tokens.value.outputShare, color: "#0891b2" },
	{ key: "cache", label: t("Cache read"), value: tokens.value.cacheRead, share: tokens.value.cacheReadShare, color: "#059669" },
]);
</script>
<template>
	<UiCard appearance="tremor" inset="none" class="usage-metrics"
		><header>
			<h2>{{ t("Usage Metrics") }}</h2>
			<p class="usage-metrics-range">{{ dateRangeLabel }}</p>
		</header>
		<div class="usage-metrics-body">
			<section class="usage-token-panel" :aria-label="t('Token usage')">
				<div class="usage-token-summary">
					<div class="usage-token-total">
						<label>{{ t("Total Tokens") }}</label>
						<strong>{{ number(metadata.total_tokens) }}</strong>
					</div>
					<div class="usage-token-rate">
						<UiTooltip
							:title="
								t(
									'Cache reads divided by all tokens (input + output), the same base as the shares below. Cache writes count as input, so they lower the rate instead of raising it.',
								)
							"
							><span class="usage-token-rate-value">{{ tokens.hitRate }}%</span></UiTooltip
						>
						<span class="usage-token-rate-label">{{ t("cache hit rate") }}</span>
						<span class="usage-token-rate-track" aria-hidden="true"
							><i :style="{ width: Math.min(Math.max(tokens.hitRate, 0), 100) + '%' }"
						/></span>
					</div>
				</div>
				<div class="usage-token-lines">
					<div v-for="line in tokenLines" :key="line.key" class="usage-token-line">
						<span class="usage-token-line-label"
							><i :style="{ backgroundColor: line.color }" aria-hidden="true" />{{ line.label }}</span
						>
						<b>{{ number(line.value) }}</b>
						<small>{{ percent(line.share) }}</small>
					</div>
				</div>
				<div class="usage-token-composition" aria-hidden="true">
					<i
						v-for="line in tokenLines"
						:key="line.key"
						:style="{ width: Math.max(line.share, 0) + '%', backgroundColor: line.color }"
					/>
				</div>
				<p v-if="tokens.cacheWrite > 0" class="usage-token-note">
					{{ t("Cache write") }} {{ number(tokens.cacheWrite) }} {{ t("tokens (counted in input, never as a hit).") }}
				</p>
			</section>
			<div class="usage-metrics-grid">
				<div v-for="tile in tiles" :key="tile.label" class="usage-metric">
					<label
						>{{ tile.label
						}}<UiTooltip v-if="tile.tooltip" :title="tile.tooltip"><UiIcon name="InfoCircleOutlined" :size="11" /></UiTooltip
					></label>
					<div :style="{ color: tile.color }" :title="tile.value">{{ tile.value }}</div>
					<small v-if="tile.hint" class="usage-metric-hint">{{ tile.hint }}</small>
				</div>
			</div>
		</div>
	</UiCard>
</template>
