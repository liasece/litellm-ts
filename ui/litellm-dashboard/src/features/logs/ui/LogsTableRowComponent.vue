<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import UiPopover from "../../platform/ui/UiPopover.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import ProviderLogoComponent from "../../providers/ui/ProviderLogoComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import UpstreamModelFacts from "../../models/ui/UpstreamModelFactsComponent.vue";
import { getProviderLogoAndName } from "../../providers/logic/ProviderIdentityLogic";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { priceBackfill, priceSnapshot, priceSnapshotRows } from "../support/LogsPriceModels";
import {
	buildModelResolutionLines,
	formatTps,
	localLogTime,
	logStatus,
	logStatusView,
	modelIdentity,
	record,
	TOKEN_USAGE_SCALE,
	tokenCostBreakdown,
	tokenDataPending,
	tokenMetrics,
	tokenUsageTooltip,
	tpsMetrics,
	TPS_USAGE_SCALE,
	ttftMs,
} from "../logic/LogsPresentationLogic";
import { isInProgressLog, sessionGroupRef } from "../logic/LogsIdentityLogic";
import type { LogEntry, SessionGroupRef } from "../support/LogsModels";
import LogsMetricComponent from "./LogsMetricComponent.vue";
import LogsLiveDurationComponent from "./LogsLiveDurationComponent.vue";
import LogsTypeBadgeComponent from "./LogsTypeBadgeComponent.vue";
import LogsFeatureCellComponent from "./LogsFeatureCellComponent.vue";
import LogsPriceHint from "./LogsPriceHintComponent.vue";
import LogsPriceTierBadge from "./LogsPriceTierBadgeComponent.vue";
import type { LogsColumn } from "../support/LogsColumnModels";

// 虚拟滚动每次只复用留在窗口内的行。每行共享一组按需计算，避免为每列都创建整行的派生状态。
const props = defineProps<{ log: LogEntry; columns: readonly LogsColumn[]; live: boolean; selected?: boolean }>();
const emit = defineEmits<{ select: [log: LogEntry]; key: [hash: string]; session: [group: SessionGroupRef] }>();
const money = useMoneyFormatter();
const priceIdentity = computed(() => ({ model_id: props.log.model_id ?? undefined, model: props.log.model ?? undefined }));
const status = computed(() => logStatus(props.log));
const statusView = computed(() => logStatusView(props.log));
const group = computed(() => sessionGroupRef(props.log));
const costs = computed(() => tokenCostBreakdown(props.log));
const model = computed(() => modelIdentity(props.log));
const tokens = computed(() => tokenMetrics(props.log));
const pendingTokens = computed(() => tokenDataPending(props.log));
const ttft = computed(() => ttftMs(props.log));
const tps = computed(() => tpsMetrics(props.log));
// TPS 单元格的读数统一走 formatTps：整数四舍五入并带千分位，进度条仍用原始值。
const tpsText = computed(() => {
	const metrics = tps.value;
	return metrics ? { input: formatTps(metrics.input.value), output: metrics.output ? formatTps(metrics.output.value) : null } : null;
});
const route = computed(() =>
	buildModelResolutionLines(props.log.metadata?.fallback_models, props.log.metadata?.model_resolution_chain, model.value.executed),
);
const tags = computed(() => Object.entries(record(props.log.request_tags)));
function fallbackText(column: string) {
	return String((column === "team_name" ? props.log.metadata?.user_api_key_team_alias : props.log[column]) || "-");
}
const hash = computed(() => String(props.log.metadata?.user_api_key || ""));
const alias = computed(() => String(props.log.key_alias || props.log.metadata?.user_api_key_alias || "-"));
const tokenTooltip = computed(() => tokenUsageTooltip(tokens.value));
// 费用来源只看请求时冻结的单价快照；没有快照的历史行不显示任何来源标记。
const snapshot = computed(() => priceSnapshot(props.log));
const priceRows = computed(() => (snapshot.value === undefined ? [] : priceSnapshotRows(snapshot.value)));
const backfill = computed(() => priceBackfill(props.log));
const costFields = computed(() => [
	{ label: t("Cached input"), value: costs.value.cacheInputCost, icon: "Database" },
	{ label: t("Input"), value: costs.value.inputCost, icon: "ArrowDownToLine" },
	{ label: t("Output"), value: costs.value.outputCost, icon: "ArrowUpFromLine" },
]);
</script>
<template>
	<!--
		选中态自己挂在 <tr> 上：本表用 #row 插槽自定义整行，UiTable 内置的
		`ui-table__row--selected` 只作用于自动渲染分支，插槽行拿不到，所以这里补上同一个类名。
	-->
	<tr
		class="ui-table__row ui-table__row--clickable"
		tabindex="0"
		@keydown.enter.self="$emit('select', log)"
		@keydown.space.self.prevent="$emit('select', log)"
		:class="{ 'ui-table__row--selected': selected }"
		@click="$emit('select', log)"
	>
		<td
			v-for="column in columns"
			:key="column.id"
			:class="{ 'ui-table__cell--sticky-left': column.id === 'startTime' && columns[0]?.id === column.id }"
			:style="{ width: column.minWidth + 'px' }"
		>
			<span v-if="column.id === 'startTime'" class="logs-time-cell">{{ localLogTime(log.startTime) }}</span>
			<LogsTypeBadgeComponent
				v-else-if="column.id === 'call_type'"
				:call-type="log.call_type"
				:session-count="log.session_total_count"
				:branch-id="log.branch_id"
				:branch-count="log.branch_total_count"
			/>
			<span v-else-if="column.id === 'status'" class="logs-status" :class="'logs-status-' + status">{{ statusView.label }}</span>
			<template v-else-if="column.id === 'session_id'">
				<UiTooltip v-if="group" :content="group.id"
					><a
						class="logs-link logs-mono logs-truncate"
						style="max-width: 24ch; font-size: 12px; line-height: 16px"
						:href="'#session-' + encodeURIComponent(group.type + '\0' + group.id)"
						@click.prevent.stop="emit('session', group)"
						>{{ group.id }}</a
					></UiTooltip
				><span v-else>-</span>
			</template>
			<template v-else-if="column.id === 'request_id'"
				><UiTooltip :content="log.request_id || '-'"
					><span class="logs-truncate logs-mono" style="max-width: 22ch; font-size: 12px; line-height: 16px">{{
						log.request_id || "-"
					}}</span></UiTooltip
				></template
			>
			<div v-else-if="column.id === 'spend'" style="display: flex; flex-direction: column">
				<div class="logs-cost-line">
					<UiPopover placement="bottomLeft" popup-class="logs-cost-popover-shell">
						<span class="logs-cost-value logs-mono">{{ money(log.spend || null, 6, priceIdentity) }}</span>
						<template #content>
							<div class="logs-cost-popover-title">
								<span
									><UiLucideIcon name="CircleDollarSign" :size="16" style="color: #059669" />{{
										t("Cost breakdown")
									}}</span
								><span class="logs-mono" style="font-size: 12px; font-weight: 600; color: #475569">{{
									money(log.spend || null, 6, priceIdentity)
								}}</span>
							</div>
							<div class="logs-cost-popover" :aria-label="t('Cost breakdown')">
								<div v-for="field in costFields" :key="field.label" class="logs-cost-field">
									<div class="logs-field-label" style="display: flex; align-items: center; gap: 4px">
										<UiLucideIcon :name="field.icon" :size="14" />{{ field.label }}
									</div>
									<div class="logs-field-value">{{ money(field.value, 8, priceIdentity) }}</div>
								</div>
								<div v-if="priceRows.length > 0" class="logs-cost-prices">
									<div class="logs-cost-prices__header">
										<span>{{ t("Unit price this time") }}</span>
										<LogsPriceTierBadge :peak="snapshot?.peak" />
									</div>
									<dl class="logs-cost-prices__rows">
										<div v-for="row in priceRows" :key="row.field" class="logs-cost-prices__row">
											<dt>{{ row.label }}</dt>
											<dd>
												<span class="logs-cost-prices__value">{{ row.appliedPerMillion }}<small>/1M</small></span>
												<span
													v-if="
														snapshot?.peak &&
														snapshot.peak.multiplier > 1 &&
														row.perMillion !== row.appliedPerMillion
													"
													class="logs-cost-prices__base"
													>{{ t("Base price") }} {{ row.perMillion }} ×{{ snapshot.peak.multiplier }}</span
												>
											</dd>
										</div>
									</dl>
								</div>
							</div>
						</template>
					</UiPopover>
					<LogsPriceHint :snapshot="snapshot" :model="log.model ?? undefined" :backfill="backfill" />
				</div>
				<span v-if="(log.mcp_tool_call_count || 0) > 0 && (log.mcp_tool_call_spend || 0) > 0" class="logs-cost-extra"
					>{{ t("incl.") }} {{ money(log.mcp_tool_call_spend || null, 6, priceIdentity) }} {{ t("from") }}
					{{ log.mcp_tool_call_count }} MCP</span
				>
			</div>
			<template v-else-if="column.id === 'request_duration_ms'">
				<LogsLiveDurationComponent
					v-if="live && isInProgressLog(log)"
					:start-time="log.startTime"
					:server-duration="log.request_duration_ms"
				/>
				<LogsMetricComponent
					v-else-if="log.request_duration_ms != null"
					:value="log.request_duration_ms / 1000"
					:max-value="30"
					:display="(log.request_duration_ms / 1000).toFixed(2)"
					:tooltip="log.request_duration_ms + 'ms'"
					:label="t('Duration') + ' ' + (log.request_duration_ms / 1000).toFixed(2) + ' ' + t('seconds')"
					test-id="duration-progress"
				/><span v-else>-</span>
			</template>
			<template v-else-if="column.id === 'completionStartTime'"
				><LogsMetricComponent
					v-if="ttft != null"
					:value="ttft / 1000"
					:max-value="10"
					:display="(ttft / 1000).toFixed(2)"
					:tooltip="ttft + 'ms'"
					:label="'TTFT ' + (ttft / 1000).toFixed(2) + ' ' + t('seconds')"
					test-id="ttft-progress"
				/><span v-else>-</span></template
			>
			<template v-else-if="column.id === 'key_hash'"
				><UiTooltip :content="hash || '-'"
					><span
						class="logs-key-link logs-truncate logs-mono"
						style="font-size: 12px; line-height: 16px"
						@click="hash && emit('key', hash)"
						>{{ hash || "-" }}</span
					></UiTooltip
				></template
			>
			<template v-else-if="column.id === 'key_name'"
				><UiTooltip :content="alias"
					><span class="logs-key-link logs-truncate" @click="hash && emit('key', hash)">{{ alias }}</span></UiTooltip
				></template
			>
			<div v-else-if="column.id === 'model'" class="logs-model">
				<ProviderLogoComponent v-if="model.toolLogo" :provider="model.displayName" :logo="model.toolLogo" />
				<UiTag v-if="model.builtin" color="purple" style="flex-shrink: 0">{{ t("Built-in ·") }} {{ model.builtin }}</UiTag>
				<UiPopover placement="bottomLeft" popup-class="logs-model-popover-shell">
					<div class="logs-model-trigger">
						<ModelName
							badge="narrow"
							class="logs-model-name"
							:model="model.executed"
							:family="model.family"
							:provider="model.provider"
							:size="16"
							:show-icon="!model.toolLogo"
							><span class="logs-model-name__text">{{ model.displayName }}</span
							><span v-if="model.fallback > 0" class="logs-model-fallback">({{ model.fallback }})</span></ModelName
						>
					</div>
					<template #content>
						<div class="logs-model-popover-title">
							<span><UiLucideIcon name="GitBranch" :size="16" style="color: #2563eb" />{{ t("Routing information") }}</span>
						</div>
						<div class="logs-model-popover" :aria-label="t('Model information')">
							<div class="logs-model-summary">
								<div>
									<div class="logs-field-label">{{ t("Provider") }}</div>
									<div class="logs-field-value logs-field-value--icon">
										<ProviderLogoComponent
											v-if="model.provider"
											:provider="model.provider"
											:logo="getProviderLogoAndName(model.provider).logo"
											image-class="logs-route-logo"
											fallback-class="logs-route-logo"
										/><span>{{ model.provider || log.custom_llm_provider || "-" }}</span>
									</div>
								</div>
								<div>
									<div class="logs-field-label">{{ t("Model") }}</div>
									<div class="logs-field-value logs-field-value--icon">
										<ModelName
											:model="model.executed"
											:name="model.executed"
											:family="model.family"
											:provider="model.provider"
											:size="16"
										/>
									</div>
								</div>
							</div>
							<div class="logs-upstream-facts">
								<div class="logs-field-label">{{ t("Upstream model information") }}</div>
								<UpstreamModelFacts :model="model.executed" compact />
							</div>
							<div v-if="route.length" class="logs-route-lines">
								<div v-for="(line, index) in route" :key="index" class="logs-route-line">
									<span class="logs-field-label">{{ line.label }}</span>
									<div class="logs-route-model">
										<template v-for="(name, i) in line.path" :key="i"
											><span v-if="i" style="margin: 0 8px; color: #94a3b8">→</span>
											<ModelName
												:model="name"
												:family="line.kind === 'executed' ? model.family : undefined"
												:provider="line.kind === 'executed' ? model.provider : undefined"
												:size="16"
										/></template>
									</div>
								</div>
							</div>
						</div>
					</template>
				</UiPopover>
			</div>
			<LogsFeatureCellComponent v-else-if="column.id === 'features'" :log="log" />
			<template v-else-if="column.id === 'total_tokens'">
				<UiTooltip v-if="pendingTokens" :content="t('The request is still in progress; no token data yet')"
					><span class="logs-tokens logs-mono" data-testid="tokens-pending">-</span></UiTooltip
				>
				<UiTooltip v-else :content="tokenTooltip"
					><span
						class="logs-tokens logs-mono"
						:aria-label="
							t('Cache read') +
							' ' +
							tokens.cacheRead +
							t(', input') +
							' ' +
							tokens.input +
							t(', output') +
							' ' +
							tokens.output
						"
						data-testid="tokens-three-column"
					>
						<LogsMetricComponent
							:value="tokens.cacheRead"
							:max-value="TOKEN_USAGE_SCALE.cacheRead"
							color="green"
							:label="t('Cache read') + ' ' + tokens.cacheRead + ' tokens'"
							test-id="cache-tokens-progress"
							><UiLucideIcon name="Database" :size="12" />{{ tokens.cacheRead.toLocaleString("en-US") }}</LogsMetricComponent
						>
						<LogsMetricComponent
							:value="tokens.input"
							:max-value="TOKEN_USAGE_SCALE.input"
							color="green"
							:label="t('Input') + ' ' + tokens.input + ' tokens'"
							test-id="input-tokens-progress"
							><UiLucideIcon name="ArrowDownToLine" :size="12" />{{
								tokens.input.toLocaleString("en-US")
							}}</LogsMetricComponent
						>
						<LogsMetricComponent
							:value="tokens.output"
							:max-value="TOKEN_USAGE_SCALE.output"
							color="green"
							:label="t('Output') + ' ' + tokens.output + ' tokens'"
							test-id="output-tokens-progress"
							><UiLucideIcon name="ArrowUpFromLine" :size="12" />{{
								tokens.output.toLocaleString("en-US")
							}}</LogsMetricComponent
						>
					</span></UiTooltip
				>
			</template>
			<template v-else-if="column.id === 'tps'">
				<span
					v-if="tps && tpsText"
					class="logs-tokens logs-tps logs-mono"
					:aria-label="t('Input TPS') + ' ' + tpsText.input + t(', output TPS') + ' ' + (tpsText.output ?? 'unavailable')"
				>
					<LogsMetricComponent
						:value="tps.input.value"
						:max-value="TPS_USAGE_SCALE.input"
						color="blue"
						:label="t('Input TPS') + ' ' + tpsText.input"
						:display="tpsText.input"
						:tooltip="t('Input') + ' ' + tps.input.tokens + ' ' + t('tokens /') + ' ' + tps.input.seconds.toFixed(2) + 's'"
						test-id="input-tps-progress"
						><UiLucideIcon name="ArrowDownToLine" :size="12" />{{ tpsText.input }}</LogsMetricComponent
					>
					<LogsMetricComponent
						v-if="tps.output"
						:value="tps.output.value"
						:max-value="TPS_USAGE_SCALE.output"
						color="blue"
						:label="t('Output TPS') + ' ' + tpsText.output"
						:display="tpsText.output ?? ''"
						:tooltip="t('Output') + ' ' + tps.output.tokens + ' ' + t('tokens /') + ' ' + tps.output.seconds.toFixed(2) + 's'"
						test-id="output-tps-progress"
						><UiLucideIcon name="ArrowUpFromLine" :size="12" />{{ tpsText.output ?? "" }}</LogsMetricComponent
					>
					<span v-else class="logs-tps-empty" aria-hidden="true">-</span>
				</span>
			</template>
			<template v-else-if="column.id === 'request_tags'"
				><UiTooltip v-if="tags.length" :content="tags.map(([key, value]) => key + ': ' + String(value)).join('\n')"
					><span class="logs-tag-summary"
						>{{ tags[0][0] }}: {{ String(tags[0][1]) }}{{ tags.length > 1 ? " +" + (tags.length - 1) : "" }}</span
					></UiTooltip
				><span v-else>-</span></template
			>
			<UiTooltip v-else :content="fallbackText(column.id)"
				><span class="logs-truncate">{{ fallbackText(column.id) }}</span></UiTooltip
			>
		</td>
	</tr>
</template>

<style>
.logs-route-logo {
	display: inline-block !important;
	width: 14px !important;
	height: 14px !important;
	vertical-align: -2px;
	margin-right: 4px;
	font-size: 10px;
	line-height: 14px;
}
</style>
