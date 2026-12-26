<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import ModelField from "./ModelFormFieldComponent.vue";
import ModelCreateFields from "./ModelCreateFieldsComponent.vue";
import ModelProviderFields from "./ModelProviderFieldsComponent.vue";
import ModelAdvancedFields from "./ModelAdvancedFieldsComponent.vue";
import { nextUiIdentity } from "../../platform/support/UiIdentity";
import { prepareModelCreate, validateModelCreate, type ModelCreateDraft } from "../logic/ModelCreateLogic";
import { modelString, modelStrings, modelOptions, type ModelCatalog } from "../support/ModelModels";
import { modelsApi } from "../data/ModelsData";
import notification from "../../notifications/logic/NotificationManager";
import { providerSlug } from "../logic/ModelCreateLogic";
import { providerCatalogSlug } from "../logic/ModelProviderLogic";
import { isSubscriptionProviderSlug, subscriptionAccountsHref } from "../../subscriptions/logic/SubscriptionProviderLogic";
import { getServerRootPath } from "../../platform/support/ApiEnvironmentSupport";
const props = defineProps<{ catalog: ModelCatalog; admin: boolean; teamAdmin: boolean; premium: boolean; userId: string }>();
const emit = defineEmits<{ created: []; cancel: [] }>();
const values = ref<ModelCreateDraft>({ litellm_credential_name: null }),
	provider = ref("Anthropic"),
	teamOnly = ref(false),
	errors = ref<Record<string, string>>({}),
	pending = ref(false);
const prefix = nextUiIdentity("model-create");
const teamRequired = computed(() => props.teamAdmin && !props.admin),
	subscriptionSlug = computed(() => {
		const slug = providerSlug(provider.value);
		return isSubscriptionProviderSlug(slug) ? slug : "";
	}),
	accountHref = computed(() => {
		const root = getServerRootPath().replace(/\/+$/, "");
		return subscriptionAccountsHref((root === "/" ? "" : root) + "/ui", subscriptionSlug.value);
	});
const fields = computed(() => props.catalog.providerFields.find((item) => item.provider === provider.value)?.credential_fields ?? []);
const teams = computed(() => props.catalog.teams.map((team) => ({ value: team.team_id, label: team.team_alias || team.team_id })));
function teamOnlyChange(enabled: boolean) {
	teamOnly.value = enabled;
	if (!enabled) delete values.value.team_id;
}
async function submit() {
	errors.value = validateModelCreate(values.value, fields.value, teamRequired.value);
	if (Object.keys(errors.value).length) return;
	pending.value = true;
	try {
		const requests = prepareModelCreate(values.value, (value) => providerCatalogSlug(props.catalog.providerFields, value));
		if (!requests.length) return;
		for (const request of requests) {
			await modelsApi.createModel(request);
			notification.success("Model " + request.model_name + " created successfully");
		}
		values.value = { litellm_credential_name: null };
		emit("created");
	} catch (error) {
		notification.fromBackend(t("Failed to add model:") + " " + (error instanceof Error ? error.message : String(error)));
	} finally {
		pending.value = false;
	}
}
</script>
<template>
	<div class="model-add">
		<h2 class="model-ant-title">{{ t("Add Model") }}</h2>
		<UiCard appearance="antd" class="model-add-card"
			><form @submit.prevent="submit">
				<template v-if="teamRequired"
					><ModelField
						class="model-field-slot"
						:label="t('Select Team')"
						:id="prefix + '-team-required'"
						required
						:tooltip="t('Select the team for which you want to add this model')"
						:error="errors.team_id"
						><UiSelect
							:id="prefix + '-team-required'"
							:model-value="modelString(values.team_id) || null"
							:options="teams"
							@update:model-value="values.team_id = $event" /></ModelField
					><UiAlert v-if="!values.team_id" type="info" :title="t('Team Selection Required')">{{
						t("As a team admin, you need to select your team first before adding models.")
					}}</UiAlert></template
				>
				<template v-if="admin || (teamRequired && values.team_id)">
					<ModelCreateFields v-model="values" v-model:provider="provider" :catalog="catalog" :errors="errors" :prefix="prefix" />
					<UiAlert v-if="subscriptionSlug" type="info" :title="t('Credentials are managed by the subscription accounts page')"
						>{{
							t(
								"Select an upstream model and keep the public model name you want to expose. The managed runtime supplies the internal endpoint and account authentication; no provider key is stored on this deployment.",
							)
						}}
						<a :href="accountHref">{{ t("Manage subscription accounts") }}</a></UiAlert
					>
					<template v-else
						><p class="model-credential-hint">
							{{ t("Either select existing credentials OR enter new provider credentials below") }}
						</p>
						<ModelField class="model-field-slot" :label="t('Existing Credentials')" :id="prefix + '-credential'"
							><UiSelect
								:id="prefix + '-credential'"
								:model-value="modelString(values.litellm_credential_name) || '__none__'"
								:options="[
									{ value: '__none__', label: t('None') },
									...catalog.credentials.map((credential) => ({
										value: credential.credential_name,
										label: credential.credential_name,
									})),
								]"
								searchable
								clearable
								:placeholder="t('Select or search for existing credentials')"
								@update:model-value="values.litellm_credential_name = $event === '__none__' ? null : $event" /></ModelField
						><template v-if="!values.litellm_credential_name"
							><div class="model-divider">
								<span>{{ t("OR") }}</span>
							</div>
							<ModelProviderFields
								v-model="values"
								:provider="provider"
								:catalog="catalog"
								:id-prefix="prefix"
								:errors="errors" /></template
					></template>
					<div class="model-divider">
						<span>{{ t("Additional Model Info Settings") }}</span>
					</div>
					<ModelField
						v-if="admin || !teamAdmin"
						:label="t('Team-BYOK Model')"
						:tooltip="
							t(
								'Only use this model + credential combination for this team. Useful when teams want to onboard their own OpenAI keys.',
							)
						"
						class="model-field-slot model-field--mb16 model-switch-field"
						><UiTooltip
							:title="
								!premium
									? t(
											'This is an enterprise-only feature. Upgrade to premium to restrict model+credential combinations to a specific team.',
										)
									: undefined
							"
							><UiSwitch
								:model-value="teamOnly"
								appearance="tremor"
								:disabled="!premium"
								@update:model-value="teamOnlyChange" /></UiTooltip
					></ModelField>
					<ModelField
						class="model-field-slot"
						v-if="teamOnly && (admin || !teamAdmin)"
						:label="t('Select Team')"
						:id="prefix + '-team'"
						:tooltip="t('Only keys for this team will be able to call this model.')"
						><UiSelect
							:id="prefix + '-team'"
							:model-value="modelString(values.team_id) || null"
							:options="teams"
							:disabled="!premium"
							@update:model-value="values.team_id = $event"
					/></ModelField>
					<ModelField
						v-if="admin"
						:label="t('Model Access Group')"
						:id="prefix + '-access-group'"
						:tooltip="
							t('Use model access groups to give users access to select models, and add new ones to the group over time.')
						"
						class="model-field-slot model-field--mb16"
						><UiSelect
							:id="prefix + '-access-group'"
							:model-value="modelStrings(values.model_access_group)"
							max-tag-count="responsive"
							:options="modelOptions(catalog.accessGroups)"
							multiple
							searchable
							creatable
							:token-separators="[',']"
							clearable
							:placeholder="t('Select existing groups or type to create new ones')"
							@update:model-value="values.model_access_group = $event"
					/></ModelField>
					<ModelAdvancedFields
						class="model-advanced-slot"
						v-model="values"
						:catalog="catalog"
						:errors="errors"
						:prefix="prefix"
					/>
				</template>
				<div class="model-form-footer model-add-footer">
					<UiTooltip :title="t('Get help on our github')"
						><a href="https://github.com/BerriAI/litellm/issues" target="_blank" rel="noreferrer">{{
							t("Need Help?")
						}}</a></UiTooltip
					>
					<div>
						<UiButton @click="emit('cancel')">{{ t("Cancel") }}</UiButton>
						<UiButton type="submit" :loading="pending">{{ t("Add Model") }}</UiButton>
					</div>
				</div>
			</form></UiCard
		>
	</div>
</template>
