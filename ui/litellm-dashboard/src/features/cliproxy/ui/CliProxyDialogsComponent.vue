<script setup lang="ts">
import { computed } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import type { CliProxyStore } from "../stores/CliProxyStore";
import CliProxyPasswordInput from "./CliProxyPasswordInputComponent.vue";
import ProviderIdentityComponent from "../../providers/ui/ProviderIdentityComponent.vue";
const props = defineProps<{ store: CliProxyStore }>();
const state = props.store.state;
// 登录命令里的 {origin} 必须换成当前页面来源：生产与开发的前端基路径不同，后端
// 不知道用户是从哪个地址打开 Dashboard 的。
const oauthOutput = computed(() => (state.oauthSession?.output ?? []).join("\n").replaceAll("{origin}", window.location.origin));
</script>
<template>
	<UiDialog
		:open="state.oauthSession !== null"
		:title="t('OAuth login:') + ' ' + (state.oauthSession?.provider ?? '')"
		scroll-mode="overlay"
		:width="760"
		@update:open="!$event && (state.oauthSession = null)"
	>
		<template #title>
			<span class="cp-dialog-provider-title">
				<ProviderIdentityComponent v-if="state.oauthSession" :provider="state.oauthSession.provider" :tag="false" />
				<span>{{ t("OAuth login") }}</span>
			</span>
		</template>
		<UiTag :color="state.oauthSession?.state === 'succeeded' ? 'green' : state.oauthSession?.state === 'running' ? 'blue' : 'red'">{{
			state.oauthSession?.state
		}}</UiTag>
		<pre class="cp-terminal cp-oauth-output">{{ oauthOutput || "Waiting for login output..." }}</pre>
		<div v-if="state.oauthSession?.state === 'running'" class="cp-oauth-input">
			<UiInput v-model="state.oauthInput" :placeholder="t('Input requested by the login flow (if any)')" /><UiButton
				@click="store.sendOAuthInput"
				>{{ t("Send") }}</UiButton
			>
		</div>
		<template #footer
			><UiButton @click="state.oauthSession = null">{{ t("Close") }}</UiButton></template
		></UiDialog
	>
	<UiDialog
		:open="state.editingCommandCode !== null"
		:title="t('Edit CommandCode account')"
		class="cp-account-dialog"
		scroll-mode="overlay"
		@update:open="!$event && (state.editingCommandCode = null)"
		><div class="cp-stack cp-gap-16">
			<label class="cp-field"
				><span class="cp-secondary">{{ t("Label") }}</span
				><UiInput v-model="state.editingCommandCodeLabel" /></label
			><label class="cp-field"
				><span class="cp-secondary">{{ t("New API key (leave blank to keep the current key)") }}</span
				><CliProxyPasswordInput v-model="state.editingCommandCodeKey"
			/></label>
		</div>
		<template #footer
			><UiButton @click="state.editingCommandCode = null">{{ t("Cancel") }}</UiButton
			><UiButton variant="primary" :loading="state.busy === 'edit commandcode account'" @click="store.saveCommandCodeAccount">{{
				t("Save")
			}}</UiButton></template
		></UiDialog
	>
</template>
