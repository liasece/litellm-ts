<script setup lang="ts">
import { computed } from "vue";
import type { LogEntry } from "../../support/LogsModels";
import { guardrailEntries, guardrailLabel, hasMessages, hasResponse, maskedEntityCount } from "../../logic/LogDetailsDisplayLogic";
import { logStatusView } from "../../logic/LogsPresentationLogic";
import { sessionGroupRef } from "../../logic/LogsIdentityLogic";
import { appliedFeatures } from "../../logic/LogsAppliedFeaturesLogic";
import { upstreamErrorViews } from "../../logic/LogDetailsUpstreamErrorsLogic";
import { asRecord, safeJsonStringify } from "../../logic/PrettyMessagesBlocksLogic";
import ModelName from "../../../providers/ui/ModelNameComponent.vue";
import UpstreamModelFacts from "../../../models/ui/UpstreamModelFactsComponent.vue";
import ProviderLogo from "../../../providers/ui/ProviderLogoComponent.vue";
import { getProviderLogoAndName, modelSupplier } from "../../../providers/logic/ProviderIdentityLogic";
import UiAlert from "../../../platform/ui/UiAlert.vue";
import UiTag from "../../../platform/ui/UiTag.vue";
import UiSpinner from "../../../platform/ui/UiSpinner.vue";
import LogDetailsConfigInfoComponent from "./LogDetailsConfigInfoComponent.vue";
import LogDetailsCollapseComponent from "./LogDetailsCollapseComponent.vue";
import LogDetailsPrivacyComponent from "./LogDetailsPrivacyComponent.vue";
import LogDetailsCopyComponent from "./LogDetailsCopyComponent.vue";
import LogDetailsTruncatedComponent from "./LogDetailsTruncatedComponent.vue";
import LogDetailsUsageComponent from "./LogDetailsUsageComponent.vue";
import LogDetailsRoutingComponent from "./LogDetailsRoutingComponent.vue";
import LogDetailsUpstreamAccountComponent from "./LogDetailsUpstreamAccountComponent.vue";
import LogDetailsRequestResponseComponent from "./LogDetailsRequestResponseComponent.vue";
import LogDetailsUpstreamErrorsComponent from "./LogDetailsUpstreamErrorsComponent.vue";
import LogDetailsVectorStoreComponent from "./LogDetailsVectorStoreComponent.vue";
import LogDetailsGuardrailComponent from "./guardrails/LogDetailsGuardrailComponent.vue";
import LogsFeatureCellComponent from "../LogsFeatureCellComponent.vue";
import LogsTypeBadgeComponent from "../LogsTypeBadgeComponent.vue";
import PrivacyPlaceholderText from "../../../content/ui/PrivacyPlaceholderText.vue";
const props = defineProps<{ log: LogEntry; loading: boolean; inProgress: boolean; upstreamLogsEnabled?: boolean }>();
defineEmits<{ "open-settings": [] }>();
const metadata = computed(() => props.log.metadata ?? {}),
	error = computed(() => (metadata.value.status === "failure" ? asRecord(metadata.value.error_information) : null)),
	upstreamErrors = computed(() => upstreamErrorViews(props.log)),
	entries = computed(() => guardrailEntries(metadata.value.guardrail_information));
const tags = computed(() => asRecord(props.log.request_tags) ?? {});
const requestProvider = computed(() => modelSupplier(props.log.model ?? "", props.log.custom_llm_provider));
const requestProviderInfo = computed(() => (requestProvider.value ? getProviderLogoAndName(requestProvider.value) : null));
/**
 * 列表行的身份与归属字段在这里补齐：Request Details 是详情正文顶部的信息区，
 * 列表里能看到的请求 ID、会话、Key 与用户在这里都应找得到，不必回列表翻行。
 * 取值口径与 LogsTableCellComponent 完全一致（同一组 helper 与字段回退顺序）。
 */
const statusView = computed(() => logStatusView(props.log, props.inProgress));
const sessionGroup = computed(() => sessionGroupRef(props.log));
const sessionLabel = computed(() => (sessionGroup.value?.type === "claude_code_user_id" ? "Claude Code User ID" : "Session ID"));
const teamAlias = computed(() => String(metadata.value.user_api_key_team_alias || ""));
const keyHash = computed(() => String(metadata.value.user_api_key || ""));
const keyAlias = computed(() => String(props.log.key_alias || metadata.value.user_api_key_alias || ""));
const featureBadges = computed(() => appliedFeatures(props.log));
const missing = computed(
	() =>
		!hasMessages(props.log.messages) &&
		!hasResponse(props.log.response) &&
		metadata.value.status !== "failure" &&
		!props.inProgress &&
		!props.loading,
);
function jump() {
	document.getElementById("guardrail-section")?.scrollIntoView({ behavior: "smooth" });
}
</script>
<template>
	<div class="ld-content">
		<UiAlert v-if="error" type="error" title="Request Failed" class="ld-block-gap"
			><div v-if="error.error_code"><strong>Error Code:</strong> {{ error.error_code }}</div>
			<div v-if="error.error_message"><strong>Message:</strong> {{ error.error_message }}</div></UiAlert
		>
		<LogDetailsUpstreamErrorsComponent v-if="upstreamErrors.length" :errors="upstreamErrors" />
		<section v-if="Object.keys(tags).length" class="ld-tags ld-surface">
			<strong>Tags</strong>
			<div class="ld-inline ld-wrap">
				<UiTag v-for="(value, key) in tags" :key="key">{{ key }}: {{ String(value) }}</UiTag>
			</div>
		</section>
		<section class="ld-request-details ld-surface">
			<div class="ld-request-details__header">Request Details</div>
			<div class="ld-request-details__columns">
				<div class="ld-request-details__column">
					<h4>Request</h4>
					<div class="ld-descriptions">
						<div>
							<span>Model</span
							><ModelName class="ld-model-value" :model="log.model" :provider="requestProvider" :size="16" :truncate="true" />
						</div>
						<div>
							<span>Provider</span
							><span class="ld-model-value" :title="log.custom_llm_provider || undefined"
								><ProviderLogo
									v-if="requestProviderInfo"
									:provider="requestProviderInfo.displayName"
									:logo="requestProviderInfo.logo"
								/>{{ requestProviderInfo?.displayName || log.custom_llm_provider || "-" }}</span
							>
						</div>
						<template v-if="metadata.internal_call_type === 'builtin_capability'"
							><div>
								<span>Built-in Capability</span
								><UiTag color="purple">{{ String(metadata.builtin_capability || "unknown") }}</UiTag>
							</div>
							<div><span>Parent Request</span><LogDetailsTruncatedComponent :value="metadata.parent_request_id" /></div>
							></template
						>
						<div>
							<span>Status</span><UiTag :color="statusView.color">{{ statusView.label }}</UiTag>
						</div>
						<div><span>Type</span><LogsTypeBadgeComponent :call-type="log.call_type" :count="log.session_total_count" /></div>
						<div>
							<span>Call Type</span><span>{{ log.call_type }}</span>
						</div>
						<div><span>Model ID</span><LogDetailsTruncatedComponent :value="log.model_id" /></div>
						<div v-if="log.model"><span>Upstream</span><UpstreamModelFacts :model="log.model" compact /></div>
						<div v-if="log.upstream_account">
							<span>Upstream Account</span
							><LogDetailsUpstreamAccountComponent
								:account="log.upstream_account"
								:deployment-provider="log.custom_llm_provider"
							/>
						</div>
						<div><span>API Base</span><LogDetailsTruncatedComponent :value="log.api_base" :max-width="300" /></div>
						<div v-if="featureBadges.length"><span>Feature</span><LogsFeatureCellComponent :log="log" /></div>
						<div v-if="entries.length">
							<span>Guardrail</span
							><span class="ld-inline"
								><button class="ld-link" @click="jump">{{ guardrailLabel(entries) }}</button
								><UiTag v-if="maskedEntityCount(entries) > 0" color="blue"
									>{{ maskedEntityCount(entries) }} masked</UiTag
								></span
							>
						</div>
					</div>
				</div>
				<div class="ld-request-details__column">
					<h4>Caller</h4>
					<div class="ld-descriptions">
						<div><span>Request ID</span><LogDetailsTruncatedComponent :value="log.request_id" :max-width="300" /></div>
						<div v-if="sessionGroup">
							<span>{{ sessionLabel }}</span
							><LogDetailsTruncatedComponent :value="sessionGroup.id" :max-width="300" />
						</div>
						<div v-if="teamAlias">
							<span>Team Name</span><span>{{ teamAlias }}</span>
						</div>
						<div v-if="keyAlias">
							<span>Key Name</span><span>{{ keyAlias }}</span>
						</div>
						<div v-if="keyHash"><span>Key Hash</span><LogDetailsTruncatedComponent :value="keyHash" :max-width="300" /></div>
						<div v-if="log.user">
							<span>Internal User</span><span>{{ log.user }}</span>
						</div>
						<div v-if="log.end_user">
							<span>End User</span><span>{{ log.end_user }}</span>
						</div>
						<div v-if="log.requester_ip_address">
							<span>IP Address</span><span>{{ log.requester_ip_address }}</span>
						</div>
					</div>
				</div>
				<div class="ld-request-details__column">
					<h4>Usage &amp; Cost</h4>
					<LogDetailsUsageComponent :log="log" :in-progress="inProgress" />
				</div>
			</div>
		</section>
		<LogDetailsRoutingComponent :log="log" />
		<LogDetailsConfigInfoComponent v-if="missing" @open-settings="$emit('open-settings')" />
		<div v-if="loading" class="ld-loading ld-surface">
			<UiSpinner />
			<div>Loading request &amp; response data...</div>
		</div>
		<LogDetailsRequestResponseComponent
			v-else
			:log="log"
			:upstream-logs-enabled="upstreamLogsEnabled"
			@open-settings="$emit('open-settings')"
		/>
		<LogDetailsPrivacyComponent :log="log" />
		<div v-if="entries.length" id="guardrail-section"><LogDetailsGuardrailComponent :entries="entries" :log="log" /></div>
		<LogDetailsVectorStoreComponent :data="metadata.vector_store_request_metadata" />
		<LogDetailsCollapseComponent v-if="Object.keys(metadata).length" label="Metadata"
			><div class="ld-metadata-copy"><LogDetailsCopyComponent :text="safeJsonStringify(metadata, true)" label="Copy Metadata" /></div>
			<pre class="ld-metadata"><PrivacyPlaceholderText :text="safeJsonStringify(metadata, true)" /></pre>
		</LogDetailsCollapseComponent>
		<div style="height: 24px" />
	</div>
</template>
