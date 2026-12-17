<script setup lang="ts">
import { computed } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiInputNumber from "../../platform/ui/UiInputNumber.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import type { CliProxyStore } from "../stores/CliProxyStore";
import { canEditSubscriptionApiKey } from "../logic/AccountEditLogic";
import CliProxyPasswordInput from "./CliProxyPasswordInputComponent.vue";
import ProviderIdentityComponent from "../../providers/ui/ProviderIdentityComponent.vue";
const props = defineProps<{ store: CliProxyStore }>();
const state = props.store.state;
// 登录命令里的 {origin} 必须换成当前页面来源：生产与开发的前端基路径不同，后端
// 不知道用户是从哪个地址打开 Dashboard 的。
const oauthOutput = computed(() => (state.oauthSession?.output ?? []).join("\n").replaceAll("{origin}", window.location.origin));
const editsApiKey = computed(() => state.editingAccount !== null && canEditSubscriptionApiKey(state.editingAccount.provider));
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
		:open="state.editingAccount !== null"
		:title="t('Edit subscription account')"
		class="cp-account-dialog"
		scroll-mode="overlay"
		:width="560"
		@update:open="!$event && store.closeAccountEdit()"
	>
		<div v-if="state.editingAccount" class="cp-stack cp-gap-16">
			<label class="cp-field"
				><span class="cp-secondary">{{ t("Display name") }}</span
				><UiInput
					v-model="state.editingAccountName"
					:aria-label="t('Display name')"
					:placeholder="t('Leave blank to use the account email or label')" /></label
			><label class="cp-field"
				><span class="cp-secondary">{{ t("Account email") }}</span
				><UiInput
					v-model="state.editingAccountEmail"
					type="email"
					autocomplete="off"
					:aria-label="t('Account email')"
					:placeholder="t('Account email')" /></label
			><label v-if="editsApiKey" class="cp-field"
				><span class="cp-secondary">{{ t("New API key (leave blank to keep the current key)") }}</span
				><CliProxyPasswordInput v-model="state.editingAccountApiKey"
			/></label>
			<p v-else class="cp-secondary cp-no-margin-bottom">
				{{ t("OAuth accounts replace their credentials by signing in again.") }}
			</p>
			<div class="cp-inline cp-gap-16 cp-wrap">
				<label class="cp-field">
					<span class="cp-secondary">{{ t("Weight") }}</span>
					<UiInputNumber
						v-model="state.editingAccountWeight"
						:min="0"
						:max="1000000"
						:aria-label="t('Weight')"
						:placeholder="t('default')"
					/>
				</label>
				<label class="cp-field">
					<span class="cp-secondary">{{ t("Priority") }}</span>
					<UiInputNumber
						v-model="state.editingAccountPriority"
						:min="-1000000"
						:max="1000000"
						:aria-label="t('Priority')"
						:placeholder="t('default')"
					/>
				</label>
				<label class="cp-inline cp-gap-8 cp-field">
					<UiSwitch
						:model-value="state.editingAccountEnabled"
						:label="t('Enabled')"
						@update:model-value="state.editingAccountEnabled = $event"
					/>
					<span>{{ t("Enabled") }}</span>
				</label>
			</div>
		</div>
		<template #footer
			><UiButton @click="store.closeAccountEdit()">{{ t("Cancel") }}</UiButton
			><UiButton variant="primary" :loading="state.busy === 'edit subscription account'" @click="store.saveAccountEdit">{{
				t("Save")
			}}</UiButton></template
		></UiDialog
	>
</template>
