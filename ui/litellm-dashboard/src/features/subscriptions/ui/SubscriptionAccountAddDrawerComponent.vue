<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { z } from "zod";
import { requestJson } from "../../platform/api/HttpApiClient";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiDrawer from "../../platform/ui/UiDrawer.vue";
import UiFormField from "../../platform/ui/UiFormField.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSectionCard from "../../platform/ui/UiSectionCard.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import ProviderLogoComponent from "../../providers/ui/ProviderLogoComponent.vue";
import CliProxyPasswordInput from "../../cliproxy/ui/CliProxyPasswordInputComponent.vue";
import type { CliProxyStore } from "../../cliproxy/stores/CliProxyStore";
import { subscriptionAccountAddKind, subscriptionOAuthLoginProviders } from "../../cliproxy/logic/AccountAddLogic";

interface SubscriptionAccountAddProvider {
	readonly value: string;
	readonly source: string;
	readonly label: string;
	readonly logo: string;
}

const props = defineProps<{ store: CliProxyStore; provider: SubscriptionAccountAddProvider | null }>();
const emit = defineEmits<{ close: [] }>();
const state = props.store.state;

const addKind = computed(() => subscriptionAccountAddKind(props.provider?.source ?? ""));
const oauthOptions = computed(() => subscriptionOAuthLoginProviders(props.provider?.source ?? ""));
const drawerLabel = computed(() => (props.provider ? t("Add account") + " · " + props.provider.label : t("Add account")));
const canAddCommandCode = computed(() => state.commandCodeKey.trim().length > 0 && state.busy === null);

const keyList = z.object({ data: z.array(z.object({ id: z.string(), label: z.string() })) });
const savedKeys = ref<{ id: string; label: string }[]>([]);
const selectedSavedKey = ref("");
const keyName = ref("");
const keySecret = ref("");
const keyError = ref("");
const keyLoading = ref(false);
const keySaving = ref(false);
let keyRequest: AbortController | undefined;

const keyOptions = computed(() => [
	{ value: "", label: t("New account") },
	...savedKeys.value.map((key) => ({ value: key.id, label: key.label })),
]);
const keySecretLabel = computed(() => (selectedSavedKey.value ? t("New API key (optional)") : t("API key")));
const canSaveKey = computed(
	() =>
		keyName.value.trim().length > 0 &&
		Boolean(selectedSavedKey.value || keySecret.value.trim()) &&
		!keyLoading.value &&
		!keySaving.value,
);
const keyActionLabel = computed(() => (selectedSavedKey.value ? t("Save account") : t("Add account")));

function close() {
	emit("close");
}

function startOAuth(provider: string) {
	if (state.busy === null) void props.store.startOAuth(provider);
}

function addCommandCode() {
	if (canAddCommandCode.value) void props.store.addCommandCodeAccount();
}

function selectSavedKey(id: string) {
	selectedSavedKey.value = id;
	keyName.value = savedKeys.value.find((key) => key.id === id)?.label ?? "";
	keySecret.value = "";
}

function resetKeyState() {
	keyRequest?.abort();
	keyRequest = undefined;
	savedKeys.value = [];
	selectedSavedKey.value = "";
	keyName.value = "";
	keySecret.value = "";
	keyError.value = "";
	keyLoading.value = false;
	keySaving.value = false;
}

async function loadSavedKeys(slug: string) {
	const current = new AbortController();
	keyRequest = current;
	keyLoading.value = true;
	try {
		const result = await requestJson("/subscriptions/" + slug + "/keys", { signal: current.signal }, (value) => keyList.parse(value));
		if (!current.signal.aborted) savedKeys.value = result.data;
	} catch (error) {
		if (!current.signal.aborted) keyError.value = error instanceof Error ? error.message : t("Could not load accounts");
	} finally {
		if (keyRequest === current) keyLoading.value = false;
	}
}

async function saveSavedKey() {
	const slug = props.provider?.value;
	if (!canSaveKey.value || !slug) return;
	keyRequest?.abort();
	const current = new AbortController();
	keyRequest = current;
	keySaving.value = true;
	keyError.value = "";
	try {
		const result = await requestJson(
			"/subscriptions/" + slug + "/keys" + (selectedSavedKey.value ? "/" + encodeURIComponent(selectedSavedKey.value) : ""),
			{
				method: selectedSavedKey.value ? "PATCH" : "POST",
				signal: current.signal,
				body: JSON.stringify({ label: keyName.value.trim(), api_key: keySecret.value.trim() || undefined }),
			},
			(value) => keyList.parse(value),
		);
		if (!current.signal.aborted) {
			savedKeys.value = result.data;
			selectSavedKey("");
			void props.store.refreshAccounts();
		}
	} catch (error) {
		if (!current.signal.aborted) keyError.value = error instanceof Error ? error.message : t("Could not save account");
	} finally {
		if (keyRequest === current) keySaving.value = false;
	}
}

watch(
	() => props.provider?.value,
	(slug) => {
		resetKeyState();
		state.commandCodeLabel = "";
		state.commandCodeKey = "";
		if (slug && addKind.value === "keys") void loadSavedKeys(slug);
	},
	{ immediate: true },
);

onBeforeUnmount(() => {
	keyRequest?.abort();
	keySecret.value = "";
	state.commandCodeKey = "";
});
</script>

<template>
	<UiDrawer :open="provider !== null" :aria-label="drawerLabel" width="560" class="cp-account-sheet-drawer" @close="close">
		<template #title>
			<span class="cp-account-sheet-title">
				<ProviderLogoComponent
					v-if="provider"
					:provider="provider.label"
					:logo="provider.logo"
					alt=""
					image-class="provider-identity-logo cp-account-sheet-title__logo"
					fallback-class="provider-identity-logo cp-account-sheet-title__logo"
				/>
				<span class="cp-account-sheet-title__text">
					<span class="cp-account-sheet-title__main">{{ t("Add account") }}</span>
					<span v-if="provider" class="cp-account-sheet-title__sub">{{ provider.label }}</span>
				</span>
			</span>
		</template>

		<div v-if="provider" class="cp-account-sheet">
			<template v-if="addKind === 'oauth'">
				<UiSectionCard :title="t('Sign-in method')" :description="t('Choose how to sign in to add this account.')">
					<div class="cp-account-sheet__signin-list">
						<button
							v-for="option in oauthOptions"
							:key="option.provider"
							type="button"
							class="cp-account-sheet__signin-option"
							:class="{ 'cp-account-sheet__signin-option--primary': option.primary }"
							:disabled="state.busy !== null"
							:aria-busy="state.busy === 'oauth-' + option.provider || undefined"
							@click="startOAuth(option.provider)"
						>
							<span class="cp-account-sheet__signin-icon" aria-hidden="true">
								<ProviderLogoComponent
									:provider="provider.label"
									:logo="provider.logo"
									alt=""
									image-class="provider-identity-logo cp-account-sheet__signin-logo"
									fallback-class="provider-identity-logo cp-account-sheet__signin-logo"
								/>
							</span>
							<span class="cp-account-sheet__signin-copy">
								<span class="cp-account-sheet__signin-name">{{ option.label }}</span>
								<span v-if="option.primary" class="cp-account-sheet__signin-note">{{ t("Recommended") }}</span>
							</span>
							<UiIcon name="ArrowRightOutlined" :size="16" class="cp-account-sheet__signin-arrow" />
						</button>
					</div>
				</UiSectionCard>
				<div class="cp-account-sheet__hint">
					<UiIcon name="InfoCircleOutlined" :size="16" />
					<p>
						{{
							t(
								"Device login is recommended for a remote deployment. Browser callback flows may require submitting a value requested in the session output.",
							)
						}}
					</p>
				</div>
			</template>

			<template v-else-if="addKind === 'commandcode'">
				<UiSectionCard :title="t('Credentials')" :description="t('Add a CommandCode API key to create an account.')">
					<form id="cp-commandcode-form" class="cp-account-sheet__fields" @submit.prevent="addCommandCode">
						<UiFormField for="cp-add-commandcode-label" :label="t('Label (optional)')">
							<UiInput
								id="cp-add-commandcode-label"
								v-model="state.commandCodeLabel"
								:placeholder="t('Label (optional)')"
								autocomplete="off"
							/>
						</UiFormField>
						<UiFormField for="cp-add-commandcode-key" :label="t('CommandCode API key')" required>
							<CliProxyPasswordInput
								id="cp-add-commandcode-key"
								v-model="state.commandCodeKey"
								:placeholder="t('CommandCode API key')"
								autocomplete="new-password"
							/>
						</UiFormField>
					</form>
				</UiSectionCard>
				<div class="cp-account-sheet__hint">
					<UiIcon name="InfoCircleOutlined" :size="16" />
					<p>
						{{ t("Stored in the LiteLLM config and synced to the subscription account table. Use Edit to rotate the key.") }}
					</p>
				</div>
			</template>

			<template v-else-if="addKind === 'keys'">
				<UiSectionCard
					:title="t('Subscription API key')"
					:description="t('Add a new account, or choose a saved one to update its name or API key.')"
				>
					<form id="cp-saved-key-form" class="cp-account-sheet__fields" @submit.prevent="saveSavedKey">
						<UiFormField for="cp-add-saved-key" :label="t('Saved subscription account')">
							<UiSelect
								id="cp-add-saved-key"
								:model-value="selectedSavedKey"
								:options="keyOptions"
								:loading="keyLoading"
								:disabled="keyLoading || keySaving"
								@update:model-value="selectSavedKey(String($event ?? ''))"
							/>
						</UiFormField>
						<UiFormField for="cp-add-key-name" :label="t('Account name')" required>
							<UiInput
								id="cp-add-key-name"
								v-model="keyName"
								aria-required="true"
								:placeholder="t('Account name')"
								:disabled="keyLoading || keySaving"
								autocomplete="off"
							/>
						</UiFormField>
						<UiFormField
							for="cp-add-key-secret"
							:label="keySecretLabel"
							:help="selectedSavedKey ? t('Leave blank to keep the current key.') : undefined"
							:required="!selectedSavedKey"
						>
							<UiInput
								id="cp-add-key-secret"
								v-model="keySecret"
								:aria-required="!selectedSavedKey"
								type="password"
								:placeholder="keySecretLabel"
								:disabled="keyLoading || keySaving"
								autocomplete="new-password"
							/>
						</UiFormField>
					</form>
					<UiAlert v-if="keyError" class="cp-account-sheet__alert" type="error" :title="keyError" />
				</UiSectionCard>
			</template>
		</div>

		<template #footer>
			<div v-if="provider" class="cp-account-sheet__footer">
				<div class="cp-account-sheet__footer-actions">
					<UiButton @click="close">{{ t("Cancel") }}</UiButton>
					<UiButton
						v-if="addKind === 'commandcode'"
						variant="primary"
						type="submit"
						form="cp-commandcode-form"
						:loading="state.busy === 'add commandcode account'"
						:disabled="!canAddCommandCode"
						>{{ t("Add account") }}</UiButton
					>
					<UiButton
						v-else-if="addKind === 'keys'"
						variant="primary"
						type="submit"
						form="cp-saved-key-form"
						:loading="keySaving"
						:disabled="!canSaveKey"
						>{{ keyActionLabel }}</UiButton
					>
				</div>
			</div>
		</template>
	</UiDrawer>
</template>
