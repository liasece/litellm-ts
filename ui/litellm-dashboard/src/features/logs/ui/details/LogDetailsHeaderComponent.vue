<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import type { LogEntry } from "../../support/LogsModels";
import ModelName from "../../../providers/ui/ModelNameComponent.vue";
import ProviderLogo from "../../../providers/ui/ProviderLogoComponent.vue";
import { getProviderLogoAndName } from "../../../providers/logic/ProviderIdentityLogic";
import { logStatusView, modelIdentity, record } from "../../logic/LogsPresentationLogic";
import UiButton from "../../../platform/ui/UiButton.vue";
import UiIcon from "../../../platform/ui/UiIcon.vue";
import UiTag from "../../../platform/ui/UiTag.vue";
import LogDetailsCopyComponent from "./LogDetailsCopyComponent.vue";
import { requestLogHref, currentUiBase } from "../../logic/LogNavigationLogic";
import { copyDetail, detailDate, downstreamView, relativeDetailDate } from "../../logic/LogDetailsDisplayLogic";
const props = defineProps<{
	log: LogEntry;
	inProgress: boolean;
	/** 当前请求在本次筛选结果中的序号；跨页时由列表页按页码换算。 */
	position?: { index: number; total: number } | null;
}>();
defineEmits<{ close: []; next: []; previous: []; refresh: [] }>();
const model = computed(() => modelIdentity(props.log));
const provider = computed(() => {
	const source = model.value.provider || props.log.custom_llm_provider;
	return source ? getProviderLogoAndName(source) : null;
});
const providerName = computed(() => provider.value?.displayName || "");
// 状态与列表行、Request Details 共用同一映射：被中止的请求在标题栏也显示 Aborted，而不是 Success。
const statusView = computed(() => logStatusView(props.log, props.inProgress));
/** 可分享的深链；复制完整地址，便于把同一条请求交给别人或另开标签对照。 */
const logLink = computed(() => {
	const href = requestLogHref(props.log.request_id, currentUiBase());
	return typeof window === "undefined" ? href : new URL(href, window.location.origin).toString();
});
async function copyLink(): Promise<void> {
	await copyDetail(logLink.value, t("Copied!"));
}
/** 失败请求把错误码提到标题栏：对照连续几条失败时不必先滚到正文顶部的告警。 */
const downstreamCode = computed(() => downstreamView(props.log).code);
const errorCode = computed(() => {
	if (downstreamCode.value) return downstreamCode.value;
	if (props.log.metadata?.status !== "failure") return "";
	const info = record(props.log.metadata?.error_information);
	const code = info?.error_code;
	return typeof code === "string" || typeof code === "number" ? String(code) : "";
});
</script>
<template>
	<header class="ld-header">
		<div class="ld-header__model">
			<ProviderLogo v-if="model.toolLogo" :provider="model.displayName" :logo="model.toolLogo" />
			<ModelName
				:model="model.executed"
				:name="log.model"
				:family="model.family"
				:provider="model.provider"
				:size="28"
				:show-icon="!model.toolLogo"
				:truncate="true"
				:title="log.model || model.executed"
				variant="strong"
			/><span v-if="providerName" class="ld-secondary"
				><ProviderLogo v-if="provider?.logo" :provider="providerName" :logo="provider.logo" />{{ providerName }}</span
			>
		</div>
		<div class="ld-header__request">
			<span class="ld-header__request-id" :title="log.request_id"
				><span>{{ log.request_id }}</span
				><LogDetailsCopyComponent :text="log.request_id" :label="t('Copy Request ID')"
			/></span>
			<div class="ld-header__navigation">
				<span v-if="position" class="ld-header__position" :aria-label="t('Position in filtered results')"
					>{{ position.index }}<span aria-hidden="true"> / </span>{{ position.total }}</span
				>
				<span class="ld-header__divider" /><UiButton
					variant="text"
					size="small"
					:title="t('Copy log link')"
					:aria-label="t('Copy log link')"
					@click="copyLink"
					><UiIcon name="LinkOutlined" /></UiButton
				><span class="ld-header__divider" />
				<UiButton
					variant="text"
					size="small"
					:title="t('Refresh log details')"
					:aria-label="t('Refresh log details')"
					@click="$emit('refresh')"
					><UiIcon name="ReloadOutlined" /></UiButton
				><span class="ld-header__divider" /><UiButton
					variant="text"
					size="small"
					:aria-label="t('Previous log')"
					@click="$emit('previous')"
					><UiIcon name="UpOutlined" /><kbd>K</kbd></UiButton
				><span class="ld-header__divider" /><UiButton variant="text" size="small" :aria-label="t('Next log')" @click="$emit('next')"
					><UiIcon name="DownOutlined" /><kbd>J</kbd></UiButton
				><span class="ld-header__divider" /><UiButton
					variant="text"
					:title="t('ESC to close')"
					:aria-label="t('Close log details')"
					@click="$emit('close')"
					><UiIcon name="CloseOutlined"
				/></UiButton>
			</div>
		</div>
		<div class="ld-header__status">
			<UiTag :color="statusView.color">{{ statusView.label }}</UiTag
			><UiTag v-if="errorCode" color="red" :title="downstreamCode ? t('Downstream error') : t('Gateway diagnostics')">{{
				errorCode
			}}</UiTag
			><UiTag>{{ t("Env:") }} {{ log.metadata?.user_api_key_team_alias || "default" }}</UiTag
			><span class="ld-header__time"
				>{{ detailDate(log.startTime) }}<span>({{ relativeDetailDate(log.startTime) }})</span></span
			>
		</div>
	</header>
</template>
