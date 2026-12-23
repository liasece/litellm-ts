<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import type { LogEntry } from "../../support/LogsModels";
import { cacheTokens, costView } from "../../logic/LogDetailsMetricsLogic";
import { priceBackfill, priceSnapshot, priceSnapshotRows } from "../../support/LogsPriceModels";
import {
	formatTps,
	localLogTime,
	tokenDataPending,
	tokenMetrics,
	tokenUsageTooltip,
	tpsMetrics,
	ttftMs,
	TOKEN_USAGE_SCALE,
	TPS_USAGE_SCALE,
} from "../../logic/LogsPresentationLogic";
import UiTag from "../../../platform/ui/UiTag.vue";
import UiTooltip from "../../../platform/ui/UiTooltip.vue";
import UiLucideIcon from "../../../platform/ui/UiLucideIcon.vue";
import LogsMetricComponent from "../LogsMetricComponent.vue";
import LogDetailsCostsComponent from "./LogDetailsCostsComponent.vue";
const props = defineProps<{ log: LogEntry; inProgress: boolean }>();
const now = ref(Date.now());
// Duration 在途时要跟着墙钟走，结算后才改用服务端记录的值。
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => (timer = setInterval(() => (now.value = Date.now()), 1000)));
onBeforeUnmount(() => {
	if (timer) clearInterval(timer);
});
const metadata = computed(() => props.log.metadata ?? {}),
	readCache = computed(() => cacheTokens(metadata.value, "read", props.log.cache_read_input_tokens)),
	writeCache = computed(() => cacheTokens(metadata.value, "creation", props.log.cache_creation_input_tokens));
const duration = computed(() =>
	props.inProgress
		? Math.max(0, now.value - new Date(props.log.startTime).getTime())
		: (props.log.request_duration_ms ??
			(props.log.endTime ? new Date(props.log.endTime).getTime() - new Date(props.log.startTime).getTime() : null)),
);
const ttft = computed(() => ttftMs(props.log));
// 三段 token 与 TPS 沿用列表行的 tokenMetrics / tpsMetrics：详情与列表是同一份事实，
// 不在详情侧再推一套口径，免得两处数字对不上。
const tokens = computed(() => tokenMetrics(props.log));
const tps = computed(() => tpsMetrics(props.log));
// 详情顶部与列表列共用同一个 TPS 展示格式：整数四舍五入并带千分位。
const tpsText = computed(() => {
	const metrics = tps.value;
	return metrics ? { input: formatTps(metrics.input.value), output: metrics.output ? formatTps(metrics.output.value) : null } : null;
});
const observed = computed(() => (props.log.prompt_tokens ?? 0) + (props.log.completion_tokens ?? 0) + (props.log.total_tokens ?? 0) > 0);
// 详情侧的在途判断多一层：抽屉可能在行还没结算时就打开，此时列表投影里的 token 字段还是
// 占位 0。列表只认行状态，详情还要看 inProgress，否则会把占位值画成三段真实用量。
const pendingTokens = computed(() => tokenDataPending(props.log) || (props.inProgress && !observed.value));
const tokenTooltip = computed(() => tokenUsageTooltip(tokens.value));
const tokenAriaLabel = computed(
	() =>
		t("Cache read") +
		" " +
		tokens.value.cacheRead +
		t(", input") +
		" " +
		tokens.value.input +
		t(", output") +
		" " +
		tokens.value.output,
);
const cacheValue = computed(() => String(props.log.cache_hit ?? "None"));
// 单价快照（含只剩结算列的 applied 单价与峰谷档位的历史行）也要进费用区：没有
// cost_breakdown 明细时不该把请求时冻结的单价藏起来，列表行里它一直可见。与费用组件内的
// showPrices 同一条件，避免快照存在却没有任何可展示内容时留一个空区块。
const showCosts = computed(() => {
	const view = costView(
		metadata.value.cost_breakdown,
		props.log.spend ?? 0,
		props.log.prompt_tokens,
		props.log.completion_tokens,
		props.log.cache_hit,
	);
	if (view.visible) return true;
	const snapshot = priceSnapshot(props.log);
	return (
		snapshot !== undefined &&
		(priceSnapshotRows(snapshot).length > 0 || snapshot.peak !== undefined || priceBackfill(props.log) !== undefined)
	);
});
</script>

<template>
	<div class="ld-usage-fields">
		<div>
			<span>Tokens</span>
			<span v-if="pendingTokens" class="ld-descriptions__usage">
				<UiTooltip :content="t('The request is still in progress; no token data yet')">
					<span class="logs-tokens logs-mono">-</span>
				</UiTooltip>
			</span>
			<span v-else class="ld-descriptions__usage">
				<UiTooltip :content="tokenTooltip">
					<span class="logs-tokens logs-mono" :aria-label="tokenAriaLabel">
						<LogsMetricComponent
							:value="tokens.cacheRead"
							:max-value="TOKEN_USAGE_SCALE.cacheRead"
							color="green"
							:label="t('Cache read') + ' ' + tokens.cacheRead + ' tokens'"
						>
							<UiLucideIcon name="Database" :size="12" />
							{{ tokens.cacheRead.toLocaleString("en-US") }}
						</LogsMetricComponent>
						<LogsMetricComponent
							:value="tokens.input"
							:max-value="TOKEN_USAGE_SCALE.input"
							color="green"
							:label="t('Input') + ' ' + tokens.input + ' tokens'"
						>
							<UiLucideIcon name="ArrowDownToLine" :size="12" />
							{{ tokens.input.toLocaleString("en-US") }}
						</LogsMetricComponent>
						<LogsMetricComponent
							:value="tokens.output"
							:max-value="TOKEN_USAGE_SCALE.output"
							color="green"
							:label="t('Output') + ' ' + tokens.output + ' tokens'"
						>
							<UiLucideIcon name="ArrowUpFromLine" :size="12" />
							{{ tokens.output.toLocaleString("en-US") }}
						</LogsMetricComponent>
					</span>
				</UiTooltip>
				<UiTag v-if="inProgress" color="processing">{{ t("partial") }}</UiTag>
			</span>
		</div>
		<div v-if="tps && tpsText">
			<span>TPS</span
			><span class="ld-descriptions__usage"
				><span
					class="logs-tokens logs-tps logs-mono"
					:aria-label="t('Input TPS') + ' ' + tpsText.input + t(', output TPS') + ' ' + (tpsText.output ?? 'unavailable')"
					><LogsMetricComponent
						:value="tps.input.value"
						:max-value="TPS_USAGE_SCALE.input"
						color="blue"
						:label="t('Input TPS') + ' ' + tpsText.input"
						:display="tpsText.input"
						:tooltip="t('Input') + ' ' + tps.input.tokens + ' ' + t('tokens /') + ' ' + tps.input.seconds.toFixed(2) + 's'"
						><UiLucideIcon name="ArrowDownToLine" :size="12" />{{ tpsText.input }}</LogsMetricComponent
					><LogsMetricComponent
						v-if="tps.output"
						:value="tps.output.value"
						:max-value="TPS_USAGE_SCALE.output"
						color="blue"
						:label="t('Output TPS') + ' ' + tpsText.output"
						:display="tpsText.output ?? ''"
						:tooltip="t('Output') + ' ' + tps.output.tokens + ' ' + t('tokens /') + ' ' + tps.output.seconds.toFixed(2) + 's'"
						><UiLucideIcon name="ArrowUpFromLine" :size="12" />{{ tpsText.output ?? "" }}</LogsMetricComponent
					><span v-else class="logs-tps-empty" aria-hidden="true">-</span></span
				></span
			>
		</div>
		<div>
			<span>{{ t("Duration") }}</span
			><span
				>{{ duration !== null ? (duration / 1000).toFixed(3) : "-" }} s<span v-if="inProgress" class="ld-pending">
					{{ t("(running)") }}</span
				></span
			>
		</div>
		<div v-if="ttft !== null && ttft > 0">
			<span>{{ t("Time to First Token") }}</span
			><span>{{ (ttft / 1000).toFixed(3) }} s</span>
		</div>
		<div>
			<span>{{ t("Start Time") }}</span
			><span class="ld-mono">{{ localLogTime(log.startTime, true) }}</span>
		</div>
		<div>
			<span>{{ t("End Time") }}</span
			><span class="ld-mono" :class="{ 'ld-pending': inProgress }">{{ inProgress ? "—" : localLogTime(log.endTime, true) }}</span>
		</div>
		<template v-if="log.cache_hit || readCache > 0 || writeCache > 0">
			<div>
				<span>{{ t("Cache Hit") }}</span
				><UiTag :color="cacheValue.toLowerCase() === 'true' ? 'green' : cacheValue.toLowerCase() === 'false' ? 'red' : 'default'">{{
					cacheValue
				}}</UiTag>
			</div>
			<div v-if="readCache > 0">
				<span>{{ t("Cache Read Tokens") }}</span
				><span>{{ readCache.toLocaleString() }}</span>
			</div>
			<div v-if="writeCache > 0">
				<span>{{ t("Cache Creation Tokens") }}</span
				><span>{{ writeCache.toLocaleString() }}</span>
			</div>
		</template>
		<div v-if="typeof metadata.litellm_overhead_time_ms === 'number'">
			<span>{{ t("LiteLLM Overhead") }}</span
			><span>{{ metadata.litellm_overhead_time_ms.toFixed(2) }} ms</span>
		</div>
		<div v-if="typeof metadata.litellm_body_received_ms === 'number'">
			<span>{{ t("Body Upload") }}</span
			><span>{{ metadata.litellm_body_received_ms.toFixed(2) }} ms</span>
		</div>
		<div>
			<span>{{ t("Retries") }}</span
			><span v-if="typeof metadata.attempted_retries === 'number' && metadata.attempted_retries > 0"
				>{{ metadata.attempted_retries
				}}{{ metadata.max_retries !== undefined && metadata.max_retries !== null ? " / " + metadata.max_retries : "" }}</span
			><UiTag v-else-if="metadata.attempted_retries !== undefined && metadata.attempted_retries !== null" color="green">{{
				t("None")
			}}</UiTag
			><span v-else>-</span>
		</div>
	</div>
	<div v-if="showCosts" class="ld-usage-fields__costs"><LogDetailsCostsComponent :log="log" /></div>
</template>
