<script setup lang="ts">
import { computed } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiDrawer from "../../platform/ui/UiDrawer.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiFormField from "../../platform/ui/UiFormField.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiInputNumber from "../../platform/ui/UiInputNumber.vue";
import UiSectionCard from "../../platform/ui/UiSectionCard.vue";
import UiSwitchRow from "../../platform/ui/UiSwitchRow.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import type { CliProxyStore } from "../stores/CliProxyStore";
import { canEditSubscriptionApiKey } from "../logic/AccountEditLogic";
import { accountIdentity } from "../logic/AccountIdentityLogic";
import CliProxyPasswordInput from "./CliProxyPasswordInputComponent.vue";
import ProviderIdentityComponent from "../../providers/ui/ProviderIdentityComponent.vue";
import ProviderLogoComponent from "../../providers/ui/ProviderLogoComponent.vue";
import { getProviderLogoAndName } from "../../providers/logic/ProviderIdentityLogic";
import { subscriptionProviderSlugForSource } from "../../subscriptions/logic/SubscriptionProviderLogic";

const props = defineProps<{ store: CliProxyStore }>();
const state = props.store.state;
// 登录命令里的 {origin} 必须换成当前页面来源：生产与开发的前端基路径不同，后端
// 不知道用户是从哪个地址打开 Dashboard 的。
const oauthOutput = computed(() => (state.oauthSession?.output ?? []).join("\n").replaceAll("{origin}", window.location.origin));
const editsApiKey = computed(() => state.editingAccount !== null && canEditSubscriptionApiKey(state.editingAccount.provider));
const editProvider = computed(() => {
	const account = state.editingAccount;
	if (!account) return null;
	const provider = getProviderLogoAndName(subscriptionProviderSlugForSource(account.provider) || account.provider);
	const name = provider.displayName;
	return {
		logo: provider.logo,
		label: name.endsWith(" Subscription") ? t("{provider} Subscription", { provider: name.slice(0, -" Subscription".length) }) : name,
	};
});
const editIdentity = computed(() => {
	const account = state.editingAccount;
	if (!account) return "";
	return accountIdentity(account, state.quotaStates[account.auth_index]?.data?.email) ?? "";
});
const editDialogLabel = computed(() =>
	[t("Edit subscription account"), editProvider.value?.label, editIdentity.value].filter(Boolean).join(" · "),
);
</script>
<template>
	<UiDialog
		:open="state.oauthSession !== null"
		:title="t('OAuth login:') + ' ' + (state.oauthSession?.provider ?? '')"
		class="cp-oauth-dialog"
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
		<div class="cp-oauth-dialog__body">
			<div class="cp-oauth-dialog__status">
				<span class="cp-oauth-dialog__status-label">{{ t("Status") }}</span>
				<UiTag
					:color="state.oauthSession?.state === 'succeeded' ? 'green' : state.oauthSession?.state === 'running' ? 'blue' : 'red'"
					>{{ state.oauthSession?.state }}</UiTag
				>
			</div>
			<p class="cp-oauth-dialog__hint">{{ t("Follow the sign-in instructions in the output below.") }}</p>
			<pre class="cp-terminal cp-oauth-output" aria-live="polite">{{ oauthOutput || t("Waiting for login output...") }}</pre>
			<div v-if="state.oauthSession?.state === 'running'" class="cp-oauth-input">
				<UiInput v-model="state.oauthInput" :placeholder="t('Input requested by the login flow (if any)')" /><UiButton
					variant="primary"
					@click="store.sendOAuthInput"
					>{{ t("Send") }}</UiButton
				>
			</div>
		</div>
		<template #footer
			><UiButton @click="state.oauthSession = null">{{ t("Close") }}</UiButton></template
		></UiDialog
	>
	<UiDrawer
		:open="state.editingAccount !== null"
		:aria-label="editDialogLabel"
		class="cp-account-sheet-drawer"
		width="560"
		@close="store.closeAccountEdit()"
	>
		<template #title>
			<span class="cp-account-sheet-title">
				<ProviderLogoComponent
					v-if="editProvider"
					:provider="editProvider.label"
					:logo="editProvider.logo"
					alt=""
					image-class="provider-identity-logo cp-account-sheet-title__logo"
					fallback-class="provider-identity-logo cp-account-sheet-title__logo"
				/>
				<span class="cp-account-sheet-title__text">
					<span class="cp-account-sheet-title__main">{{ t("Edit subscription account") }}</span>
					<span v-if="editProvider" class="cp-account-sheet-title__sub">
						{{ editProvider.label }}<template v-if="editIdentity"> · {{ editIdentity }}</template>
					</span>
				</span>
			</span>
		</template>
		<div v-if="state.editingAccount" class="cp-account-sheet">
			<UiSectionCard :title="t('Account information')" :description="t('Name and email for this account.')">
				<div class="cp-account-sheet__fields">
					<UiFormField
						for="cp-edit-display-name"
						:label="t('Display name')"
						:help="t('Leave blank to use the account email or label')"
					>
						<UiInput
							id="cp-edit-display-name"
							v-model="state.editingAccountName"
							:placeholder="t('Leave blank to use the account email or label')"
						/>
					</UiFormField>
					<UiFormField for="cp-edit-account-email" :label="t('Account email')">
						<UiInput
							id="cp-edit-account-email"
							v-model="state.editingAccountEmail"
							type="email"
							autocomplete="off"
							:placeholder="t('Account email')"
						/>
					</UiFormField>
				</div>
			</UiSectionCard>
			<UiSectionCard :title="t('Credentials')">
				<div v-if="editsApiKey" class="cp-account-sheet__fields">
					<UiFormField for="cp-edit-api-key" :label="t('New API key')" :help="t('Leave blank to keep the current key.')">
						<CliProxyPasswordInput
							id="cp-edit-api-key"
							v-model="state.editingAccountApiKey"
							:placeholder="t('New API key')"
							autocomplete="new-password"
							aria-required="true"
						/>
					</UiFormField>
				</div>
				<div v-else class="cp-account-sheet__oauth-note">
					<UiIcon name="InfoCircleOutlined" :size="16" />
					<p>{{ t("OAuth accounts replace their credentials by signing in again.") }}</p>
				</div>
			</UiSectionCard>
			<UiSectionCard :title="t('Scheduling')">
				<UiSwitchRow
					:model-value="state.editingAccountEnabled"
					:label="t('Enabled')"
					:description="t('Allow this account to be selected for new requests.')"
					@update:model-value="state.editingAccountEnabled = $event"
				/>
				<div class="cp-account-sheet__field-grid">
					<UiFormField
						for="cp-edit-weight"
						:label="t('Weight')"
						:help="t('Weight 0 pauses routing. Leave blank to use the default.')"
					>
						<UiInputNumber
							id="cp-edit-weight"
							v-model="state.editingAccountWeight"
							:min="0"
							:max="1000000"
							:placeholder="t('default')"
						/>
					</UiFormField>
					<UiFormField for="cp-edit-priority" :label="t('Priority')" :help="t('Lower values are tried first.')">
						<UiInputNumber
							id="cp-edit-priority"
							v-model="state.editingAccountPriority"
							:min="-1000000"
							:max="1000000"
							:placeholder="t('default')"
						/>
					</UiFormField>
				</div>
			</UiSectionCard>
		</div>
		<template #footer>
			<div class="cp-account-sheet__footer">
				<span class="cp-account-sheet__footer-note">{{ t("Only changed fields are saved.") }}</span>
				<div class="cp-account-sheet__footer-actions">
					<UiButton @click="store.closeAccountEdit()">{{ t("Cancel") }}</UiButton>
					<UiButton variant="primary" :loading="state.busy === 'edit subscription account'" @click="store.saveAccountEdit">{{
						t("Save changes")
					}}</UiButton>
				</div>
			</div>
		</template>
	</UiDrawer>
</template>
