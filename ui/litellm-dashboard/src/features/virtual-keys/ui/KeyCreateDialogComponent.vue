<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import notificationManager from "../../notifications/logic/NotificationManager";
import { provideKeyFormIdentity } from "../support/KeyFormIdentity";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { virtualKeysApi } from "../data/VirtualKeysData";
import { loadKeyCatalog, teamModels } from "../data/KeyCatalogData";
import { applyKeyPrefill, createKeyDraft, validateKeyDraft } from "../logic/KeyDraftLogic";
import { buildKeyPayload } from "../logic/KeyPayloadLogic";
import { budgetFields, detailsFields } from "../render/KeyFormPresentation";
import { emptyKeyCatalog, markKeyField, type KeyCatalog, type VirtualKey } from "../support/VirtualKeyModels";
import KeyAccordion from "./KeyAccordionComponent.vue";
import KeyOwnershipFields from "./KeyOwnershipFieldsComponent.vue";
import KeyFormFields from "./KeyFormFieldsComponent.vue";
import KeyField from "./KeyFieldComponent.vue";
import KeyLoggingFields from "./KeyLoggingFieldsComponent.vue";
import KeyRouterFields from "./KeyRouterFieldsComponent.vue";
import KeyAliasesFields from "./KeyAliasesFieldsComponent.vue";
import KeyLifecycleFields from "./KeyLifecycleFieldsComponent.vue";
import KeyOwnerUserDialog from "./KeyOwnerUserDialogComponent.vue";
import KeySecretDisplay from "./KeySecretDisplayComponent.vue";
import "./styles/VirtualKeyForms.css";

const open = defineModel<boolean>("open", { required: true });
const props = defineProps<{
	directory?: KeyCatalog;
	teamId?: string;
	lockTeam?: boolean;
	rows?: readonly VirtualKey[];
	prefill?: URLSearchParams;
}>();
const emit = defineEmits<{ created: [response: Record<string, unknown>] }>();
const auth = useAuthenticationStore();
const formatMoney = useMoneyFormatter();
const catalog = ref<KeyCatalog>(emptyKeyCatalog());
const draft = ref(createKeyDraft());
const errors = ref<Record<string, string>>({});
const error = ref("");
const pending = ref(false);
const secret = ref("");
const optionalOpen = ref(false);
const userOpen = ref(false);
const premium = computed(() => auth.state.session?.premium_user ?? false);
const customDisabled = computed(() => Boolean(catalog.value.uiSettings.disable_custom_api_keys));
const selectedTeam = computed(() => catalog.value.teams.find((team) => team.team_id === draft.value.team_id));
const availableModels = ref<string[]>([]);
const models = computed(() => (availableModels.value.length ? availableModels.value : catalog.value.models));
const disabled = computed(() => models.value.includes("no-default-models") && !draft.value.team_id);
const budgets = computed(() => budgetFields(selectedTeam.value, true, formatMoney));
let generation = 0,
	opening = 0;
const catalogLoading = ref(false);
let modelRequest: AbortController | null = null;
watch(optionalOpen, (value) => {
	if (value) {
		markKeyField(draft.value, "tpm_limit_type");
		markKeyField(draft.value, "rpm_limit_type");
	}
});
watch(
	() => draft.value.team_id,
	async (teamId) => {
		modelRequest?.abort();
		const current = ++generation;
		if (!open.value) return;
		modelRequest = new AbortController();
		try {
			const value = await teamModels(teamId, modelRequest.signal);
			if (generation === current) availableModels.value = value;
		} catch {
			if (generation === current) availableModels.value = [];
		}
	},
);
watch(
	open,
	async (value, _, cleanup) => {
		opening++;
		pending.value = false;
		catalogLoading.value = false;
		secret.value = "";
		if (!value) {
			generation++;
			modelRequest?.abort();
			return;
		}
		draft.value = createKeyDraft();
		optionalOpen.value = false;
		secret.value = "";
		errors.value = {};
		error.value = "";
		availableModels.value = [];
		const controller = new AbortController();
		cleanup(() => controller.abort());
		catalogLoading.value = true;
		try {
			const next = await loadKeyCatalog(props.teamId, controller.signal, props.directory);
			if (controller.signal.aborted) return;
			catalog.value = next;
		} catch (reason) {
			if (!controller.signal.aborted) error.value = String(reason);
			return;
		} finally {
			if (!controller.signal.aborted) catalogLoading.value = false;
		}
		if (!open.value) return;
		draft.value.team_id = props.teamId || "";
		const team = catalog.value.teams.find((team) => team.team_id === props.teamId);
		draft.value.organization_id = team?.organization_id || "";
		if (props.prefill) applyKeyPrefill(draft.value, props.prefill, catalog.value.teams, auth.userRole.value, catalog.value.models);
	},
	{ immediate: true },
);
async function submit() {
	if (pending.value || catalogLoading.value) return;
	const current = opening;
	errors.value = validateKeyDraft(draft.value, {
		creating: true,
		team: selectedTeam.value,
		customKeysDisabled: customDisabled.value,
		rows: props.rows,
	});
	if (Object.keys(errors.value).length) {
		await nextTick();
		const field = document.querySelector<HTMLElement>(".vk-create-modal .ui-form-field--error :is(input,textarea,button)");
		field?.focus({ preventScroll: true });
		field?.scrollIntoView({ block: "center" });
		return;
	}
	pending.value = true;
	error.value = "";
	notificationManager.info(t("Making API Call"));
	try {
		const payload = buildKeyPayload(draft.value, {
			userId: auth.state.session?.user_id || "",
			customKeysDisabled: customDisabled.value,
		});
		const response = await virtualKeysApi.createKey(payload);
		if (current !== opening) return;
		notificationManager.success(t("Virtual Key Created"));
		secret.value = String(response.key || "");
		draft.value = createKeyDraft();
		if (optionalOpen.value) {
			markKeyField(draft.value, "tpm_limit_type");
			markKeyField(draft.value, "rpm_limit_type");
		}
		emit("created", response);
		if (!secret.value) open.value = false;
	} catch (reason: unknown) {
		if (current !== opening) return;
		error.value = reason instanceof Error ? reason.message : t("Error creating key");
		notificationManager.fromBackend(reason);
	} finally {
		if (current === opening) pending.value = false;
	}
}
function createdUser(id: string) {
	draft.value.user_id = id;
}
onBeforeUnmount(() => {
	opening++;
	generation++;
	modelRequest?.abort();
});
provideKeyFormIdentity("key-create");
</script>
<template>
	<UiDialog
		v-model:open="open"
		:width="1000"
		:show-footer="false"
		scroll-mode="overlay"
		:aria-label="t('Create New Key')"
		class="vk-create-modal"
	>
		<div v-if="catalogLoading" role="status">{{ t("Loading...") }}</div>
		<form v-else class="vk-create-form" @submit.prevent="submit">
			<h2 class="vk-create-title">{{ t("Create New Key") }}</h2>
			<UiAlert v-if="error" type="error" class="vk-form-error">{{ error }}</UiAlert>
			<KeyField
				:label="t('Enabled')"
				horizontal
				:tooltip="t('When disabled, this key cannot be used for API requests. Re-enable it to restore access.')"
				tooltip-icon="QuestionCircleOutlined"
				><UiSwitch :model-value="!draft.blocked" :label="t('Enabled')" @update:model-value="draft.blocked = !$event">{{
					draft.blocked ? t("Disabled") : t("Enabled")
				}}</UiSwitch></KeyField
			>
			<KeyOwnershipFields
				class="vk-form-section-slot"
				v-model="draft"
				:catalog="catalog"
				:role="auth.userRole.value"
				:errors="errors"
				:lock-team="lockTeam"
				@create-user="userOpen = true"
			/>
			<div v-if="disabled" class="vk-team-required">
				{{
					t(
						"Please select a team to continue configuring your Virtual Key. If you do not see any teams, please contact your Proxy Admin to either provide you with access to models or to add you to a team.",
					)
				}}
			</div>
			<template v-else>
				<section class="vk-form-section">
					<h2 class="vk-form-title">{{ t("Key Details") }}</h2>
					<KeyFormFields v-model="draft" :fields="detailsFields(draft, models, customDisabled)" :errors="errors" horizontal />
				</section>
				<section class="vk-form-section">
					<KeyAccordion class="vk-accordion-slot" v-model:open="optionalOpen" :title="t('Optional Settings')" large>
						<KeyFormFields v-model="draft" :fields="budgets" :errors="errors" horizontal />
						<div class="vk-create-logging-tooltip">
							<UiTooltip
								:title="
									premium
										? ''
										: t(
												'Key-level logging settings is an enterprise feature, get in touch - https://www.litellm.ai/enterprise',
											)
								"
								><div>
									<KeyAccordion class="vk-accordion-slot" :title="t('Logging Settings')" :disabled="!premium"
										><div class="vk-create-logging-content"><KeyLoggingFields v-model="draft" :catalog="catalog" /></div
									></KeyAccordion></div
							></UiTooltip>
						</div>
						<KeyAccordion class="vk-accordion-slot" :title="t('Router Settings')"
							><KeyRouterFields class="vk-key-router-slot" v-model="draft" :models="catalog.models"
						/></KeyAccordion>
						<KeyAccordion class="vk-accordion-slot" :title="t('Model Aliases')"
							><p class="vk-alias-intro">
								{{
									t(
										"Create custom aliases for models that can be used in API calls. This allows you to create shortcuts for specific models.",
									)
								}}
							</p>
							<KeyAliasesFields class="vk-alias-manager-slot" v-model="draft" :models="catalog.models"
						/></KeyAccordion>
						<KeyAccordion class="vk-accordion-slot" :title="t('Key Lifecycle')"
							><KeyLifecycleFields class="vk-lifecycle-slot" v-model="draft" creating :errors="errors"
						/></KeyAccordion>
					</KeyAccordion>
				</section>
			</template>
			<footer class="vk-form-submit ui-safe-actions">
				<UiButton type="submit" :loading="pending" :disabled="disabled">{{ t("Create Key") }}</UiButton>
			</footer>
		</form>
		<UiDialog
			:open="Boolean(secret) && open"
			:width="520"
			:show-footer="false"
			scroll-mode="overlay"
			:aria-label="t('Save your Key')"
			@update:open="open = false"
			><KeySecretDisplay :value="secret"
		/></UiDialog>
		<KeyOwnerUserDialog v-model:open="userOpen" :catalog="catalog" @created="createdUser" />
	</UiDialog>
</template>
