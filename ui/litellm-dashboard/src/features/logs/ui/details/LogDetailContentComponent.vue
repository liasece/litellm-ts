<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import type { LogEntry } from "../../support/LogsModels";
import {
	copyDetail,
	downstreamView,
	guardrailEntries,
	guardrailLabel,
	hasMessages,
	hasResponse,
	maskedEntityCount,
} from "../../logic/LogDetailsDisplayLogic";
import { logStatusView } from "../../logic/LogsPresentationLogic";
import { requestFailureCopy } from "../../logic/LogFailureCopyLogic";
import { sessionGroupRef } from "../../logic/LogsIdentityLogic";
import { appliedFeatures } from "../../logic/LogsAppliedFeaturesLogic";
import { upstreamErrorBodies, upstreamErrorViews } from "../../logic/LogDetailsUpstreamErrorsLogic";
import { asRecord, safeJsonStringify } from "../../logic/PrettyMessagesBlocksLogic";
import ModelName from "../../../providers/ui/ModelNameComponent.vue";
import UpstreamModelFacts from "../../../models/ui/UpstreamModelFactsComponent.vue";
import ProviderLogo from "../../../providers/ui/ProviderLogoComponent.vue";
import { getProviderLogoAndName, modelSupplier } from "../../../providers/logic/ProviderIdentityLogic";
import UiAlert from "../../../platform/ui/UiAlert.vue";
import UiTag from "../../../platform/ui/UiTag.vue";
import UiSpinner from "../../../platform/ui/UiSpinner.vue";
import UiButton from "../../../platform/ui/UiButton.vue";
import LogDetailsConfigInfoComponent from "./LogDetailsConfigInfoComponent.vue";
import LogDetailsCollapseComponent from "./LogDetailsCollapseComponent.vue";
import LogDetailsPrivacyComponent from "./LogDetailsPrivacyComponent.vue";
import LogDetailsCopyComponent from "./LogDetailsCopyComponent.vue";
import LogDetailsTruncatedComponent from "./LogDetailsTruncatedComponent.vue";
import LogDetailsUsageComponent from "./LogDetailsUsageComponent.vue";
import LogDetailsFallbackTimingComponent from "./LogDetailsFallbackTimingComponent.vue";
import LogDetailsRoutingComponent from "./LogDetailsRoutingComponent.vue";
import LogDetailsUpstreamAccountComponent from "./LogDetailsUpstreamAccountComponent.vue";
import LogDetailsRequestResponseComponent from "./LogDetailsRequestResponseComponent.vue";
import LogDetailsUpstreamBodiesComponent from "./LogDetailsUpstreamBodiesComponent.vue";
import LogDetailsUpstreamErrorsComponent from "./LogDetailsUpstreamErrorsComponent.vue";
import LogDetailsVectorStoreComponent from "./LogDetailsVectorStoreComponent.vue";
import LogDetailsGuardrailComponent from "./guardrails/LogDetailsGuardrailComponent.vue";
import LogsFeatureCellComponent from "../LogsFeatureCellComponent.vue";
import LogsTypeBadgeComponent from "../LogsTypeBadgeComponent.vue";
import PrivacyPlaceholderText from "../../../content/ui/PrivacyPlaceholderText.vue";
const props = defineProps<{ log: LogEntry; loading: boolean; inProgress: boolean; upstreamLogsEnabled?: boolean }>();
defineEmits<{ "open-settings": [] }>();
const metadata = computed(() => props.log.metadata ?? {}),
	downstream = computed(() => downstreamView(props.log)),
	error = computed(() => (downstream.value.failed ? asRecord(metadata.value.error_information) : null)),
	upstreamBodies = computed(() => upstreamErrorBodies(props.log)),
	failureCopy = computed(() => requestFailureCopy(error.value?.error_message, props.log.spend)),
	upstreamErrors = computed(() => upstreamErrorViews(props.log)),
	entries = computed(() => guardrailEntries(metadata.value.guardrail_information));
const tags = computed(() => asRecord(props.log.request_tags) ?? {});
const requestProvider = computed(() => modelSupplier(props.log.model ?? "", props.log.custom_llm_provider));
const requestProviderInfo = computed(() => (requestProvider.value ? getProviderLogoAndName(requestProvider.value) : null));
/**
 * 列表行的身份与归属字段在这里补齐：Request Details 是详情正文顶部的信息区，
 * 列表里能看到的请求 ID、会话、Key 与用户在这里都应找得到，不必回列表翻行。
 * 取值口径与 LogsTableRowComponent 完全一致（同一组 helper 与字段回退顺序）。
 */
const statusView = computed(() => logStatusView(props.log, props.inProgress));
const sessionGroup = computed(() => sessionGroupRef(props.log));
const sessionLabel = computed(() => (sessionGroup.value?.type === "claude_code_user_id" ? t("Claude Code User ID") : t("Session ID")));
const teamAlias = computed(() => String(metadata.value.user_api_key_team_alias || ""));
const keyHash = computed(() => String(metadata.value.user_api_key || ""));
const keyAlias = computed(() => String(props.log.key_alias || metadata.value.user_api_key_alias || ""));
const featureBadges = computed(() => appliedFeatures(props.log));
const missing = computed(
	() =>
		!hasMessages(props.log.messages) &&
		!hasResponse(props.log.response) &&
		!downstream.value.failed &&
		!props.inProgress &&
		!props.loading,
);
function jump() {
	document.getElementById("guardrail-section")?.scrollIntoView({ behavior: "smooth" });
}
async function copyError(): Promise<void> {
	if (downstream.value.errorText) return copyDetail(downstream.value.errorText, t("Copied!"));
	const info = error.value;
	if (!info) return;
	const code = info.error_code === null || info.error_code === undefined ? "" : String(info.error_code);
	const message = info.error_message === null || info.error_message === undefined ? "" : String(info.error_message);
	await copyDetail([code, message].filter(Boolean).join("\n"), t("Copied!"));
}
</script>
<template>
	<div class="ld-content">
		<UiAlert v-if="downstream.failed" type="error" :title="failureCopy.title" class="ld-block-gap"
			><p class="ld-failure-message">{{ failureCopy.message }}</p>
			<p v-if="failureCopy.nextStep" class="ld-failure-next">{{ failureCopy.nextStep }}</p>
			<div v-if="downstream.errorText" class="ld-error-raw">
				<strong>{{ t("Downstream error") }}</strong>
				<pre>{{ downstream.errorText }}</pre>
			</div>
			<p v-else-if="!loading" class="ld-failure-next">{{ t("This log has no verified downstream error.") }}</p>
			<details v-if="downstream.unverifiedError" class="ld-error-raw">
				<summary>{{ t("Recorded error · downstream content unverified") }}</summary>
				<pre>{{ downstream.unverifiedError }}</pre>
			</details>
			<details v-if="error && (error.error_code || error.error_message)" class="ld-error-raw">
				<summary>{{ t("Gateway diagnostics") }}</summary>
				<div v-if="error.error_code">
					<strong>{{ t("Error Code:") }}</strong> {{ error.error_code }}
				</div>
				<div v-if="error.error_message" class="ld-error-raw__message">
					<strong>{{ t("Message:") }}</strong>
					<pre>{{ error.error_message }}</pre>
				</div>
			</details>
			<template #action>
				<UiButton v-if="downstream.errorText || error" size="small" @click="copyError">{{
					downstream.errorText ? t("Copy downstream error") : t("Copy gateway diagnostics")
				}}</UiButton>
			</template></UiAlert
		>
		<LogDetailsFallbackTimingComponent v-if="!inProgress" :log="log" :loading="loading" />
		<LogDetailsUpstreamErrorsComponent
			class="ld-surface-slot"
			v-if="upstreamErrors.length || upstreamBodies.length || (downstream.failed && !loading)"
			:errors="upstreamErrors"
		>
			<LogDetailsUpstreamBodiesComponent class="ld-error-raw-slot" v-if="upstreamBodies.length" :bodies="upstreamBodies" />
			<p v-else-if="!loading" class="ld-failure-message">{{ t("This log has no original upstream error body.") }}</p>
		</LogDetailsUpstreamErrorsComponent>
		<section v-if="Object.keys(tags).length" class="ld-tags ld-surface">
			<strong>{{ t("Tags") }}</strong>
			<div class="ld-inline ld-wrap">
				<UiTag v-for="(value, key) in tags" :key="key">{{ key }}: {{ String(value) }}</UiTag>
			</div>
		</section>
		<section class="ld-request-details ld-surface">
			<div class="ld-request-details__header">{{ t("Request Details") }}</div>
			<div class="ld-request-details__columns">
				<div class="ld-request-details__column">
					<h4>{{ t("Request") }}</h4>
					<div class="ld-descriptions">
						<div>
							<span>{{ t("Model") }}</span
							><ModelName class="ld-model-value" :model="log.model" :provider="requestProvider" :size="16" :truncate="true" />
						</div>
						<div>
							<span>{{ t("Provider") }}</span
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
								<span>{{ t("Built-in Capability") }}</span
								><UiTag color="purple">{{ String(metadata.builtin_capability || "unknown") }}</UiTag>
							</div>
							<div>
								<span>{{ t("Parent Request") }}</span
								><LogDetailsTruncatedComponent :value="metadata.parent_request_id" />
							</div>
							></template
						>
						<div>
							<span>{{ t("Status") }}</span
							><UiTag :color="statusView.color">{{ statusView.label }}</UiTag>
						</div>
						<div>
							<span>{{ t("Type") }}</span
							><LogsTypeBadgeComponent
								:call-type="log.call_type"
								:session-count="log.session_total_count"
								:branch-id="log.branch_id"
								:branch-count="log.branch_total_count"
							/>
						</div>
						<div>
							<span>{{ t("Call Type") }}</span
							><span>{{ log.call_type }}</span>
						</div>
						<div>
							<span>{{ t("Model ID") }}</span
							><LogDetailsTruncatedComponent :value="log.model_id" />
						</div>
						<div v-if="log.model">
							<span>{{ t("Upstream") }}</span
							><UpstreamModelFacts :model="log.model" compact />
						</div>
						<div v-if="log.upstream_account">
							<span>{{ t("Upstream Account") }}</span
							><LogDetailsUpstreamAccountComponent
								:account="log.upstream_account"
								:deployment-provider="log.custom_llm_provider"
							/>
						</div>
						<div>
							<span>{{ t("API Base") }}</span
							><LogDetailsTruncatedComponent :value="log.api_base" :max-width="300" />
						</div>
						<div v-if="featureBadges.length">
							<span>{{ t("Feature") }}</span
							><LogsFeatureCellComponent :log="log" />
						</div>
						<div v-if="entries.length">
							<span>{{ t("Guardrail") }}</span
							><span class="ld-inline"
								><button class="ld-link" @click="jump">{{ guardrailLabel(entries) }}</button
								><UiTag v-if="maskedEntityCount(entries) > 0" color="blue"
									>{{ maskedEntityCount(entries) }} {{ t("masked") }}</UiTag
								></span
							>
						</div>
					</div>
				</div>
				<div class="ld-request-details__column">
					<h4>{{ t("Caller") }}</h4>
					<div class="ld-descriptions">
						<div>
							<span>{{ t("Request ID") }}</span
							><LogDetailsTruncatedComponent :value="log.request_id" :max-width="300" />
						</div>
						<div v-if="sessionGroup">
							<span>{{ sessionLabel }}</span
							><LogDetailsTruncatedComponent :value="sessionGroup.id" :max-width="300" />
						</div>
						<div v-if="teamAlias">
							<span>{{ t("Team Name") }}</span
							><span>{{ teamAlias }}</span>
						</div>
						<div v-if="keyAlias">
							<span>{{ t("Key Name") }}</span
							><span>{{ keyAlias }}</span>
						</div>
						<div v-if="keyHash">
							<span>{{ t("Key Hash") }}</span
							><LogDetailsTruncatedComponent :value="keyHash" :max-width="300" />
						</div>
						<div v-if="log.user">
							<span>{{ t("Internal User") }}</span
							><span>{{ log.user }}</span>
						</div>
						<div v-if="log.end_user">
							<span>{{ t("End User") }}</span
							><span>{{ log.end_user }}</span>
						</div>
						<div v-if="log.requester_ip_address">
							<span>{{ t("IP Address") }}</span
							><span>{{ log.requester_ip_address }}</span>
						</div>
					</div>
				</div>
				<div class="ld-request-details__column">
					<h4>{{ t("Usage & Cost") }}</h4>
					<LogDetailsUsageComponent :log="log" :in-progress="inProgress" />
				</div>
			</div>
		</section>
		<LogDetailsRoutingComponent :log="log" />
		<LogDetailsConfigInfoComponent class="ld-config-info-slot" v-if="missing" @open-settings="$emit('open-settings')" />
		<div v-if="loading" class="ld-loading ld-surface">
			<UiSpinner />
			<div>{{ t("Loading request & response data...") }}</div>
		</div>
		<LogDetailsRequestResponseComponent
			v-else
			:log="log"
			:downstream="downstream"
			:upstream-bodies="upstreamBodies"
			:upstream-logs-enabled="upstreamLogsEnabled"
			@open-settings="$emit('open-settings')"
		/>
		<LogDetailsPrivacyComponent :log="log" />
		<div v-if="entries.length" id="guardrail-section">
			<LogDetailsGuardrailComponent class="ld-guardrail-slot" :entries="entries" :log="log" />
		</div>
		<LogDetailsVectorStoreComponent :data="metadata.vector_store_request_metadata" />
		<LogDetailsCollapseComponent class="ld-collapse-slot" v-if="Object.keys(metadata).length" :label="t('Metadata')"
			><div class="ld-metadata-copy">
				<LogDetailsCopyComponent :text="safeJsonStringify(metadata, true)" :label="t('Copy Metadata')" />
			</div>
			<pre class="ld-metadata"><PrivacyPlaceholderText :text="safeJsonStringify(metadata, true)" /></pre>
		</LogDetailsCollapseComponent>
		<div style="height: 24px" />
	</div>
</template>

<style scoped>
.ld-config-info-slot {
	margin-bottom: 24px;
}
</style>
