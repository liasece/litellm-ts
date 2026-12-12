<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import type { LogUpstreamAccount } from "../../support/LogsModels";
import { upstreamAccountBrand, upstreamAccountSettingsHref } from "../../logic/LogUpstreamAccountLogic";
import ProviderLogo from "../../../providers/ui/ProviderLogoComponent.vue";
import UiIcon from "../../../platform/ui/UiIcon.vue";
import UiTag from "../../../platform/ui/UiTag.vue";
const props = defineProps<{ account: LogUpstreamAccount; deploymentProvider?: string | null }>();
const brand = computed(() => upstreamAccountBrand(props.account));
const href = computed(() => upstreamAccountSettingsHref(props.account, props.deploymentProvider));
const identity = computed(() =>
	props.account.kind === "subscription" ? `Subscription account · ${props.account.id}` : `LLM credential · ${props.account.id}`,
);
</script>
<template>
	<span class="ld-upstream-account" :title="identity">
		<ProviderLogo :provider="brand.displayName" :logo="brand.logo" />
		<span class="ld-upstream-account__label">{{ account.label }}</span>
		<UiTag v-if="account.deleted" color="red">{{ t("Deleted") }}</UiTag>
		<UiTag v-else-if="account.trashed" color="orange">{{ t("Trashed") }}</UiTag>
		<a
			v-if="href"
			class="ld-upstream-account__link"
			:href="href"
			:title="t('Open') + ' ' + brand.displayName + ' ' + t('subscription accounts')"
			:aria-label="t('Open subscription accounts')"
		>
			<UiIcon name="LinkOutlined" :size="12" />
		</a>
	</span>
</template>
<style>
.ld-upstream-account {
	display: inline-flex;
	align-items: center;
	gap: 6px;
	min-width: 0;
	overflow-wrap: anywhere;
}
.ld-upstream-account__label {
	min-width: 0;
	overflow-wrap: anywhere;
}
.ld-upstream-account__link {
	display: inline-flex;
	align-items: center;
	color: inherit;
	opacity: 0.5;
}
.ld-upstream-account__link:hover {
	opacity: 1;
}
</style>
