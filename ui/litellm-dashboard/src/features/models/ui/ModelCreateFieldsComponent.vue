<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref } from "vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiEmptyState from "../../platform/ui/UiEmptyState.vue";
import ModelMappingHelp from "./ModelMappingHelpComponent.vue";
import ModelField from "./ModelFormFieldComponent.vue";
import ModelProviderSelect from "./ModelProviderSelectComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { providerModels, providerCatalogSlug, getPlaceholder } from "../logic/ModelProviderLogic";
import { selectedModelMappings, type ModelCreateDraft } from "../logic/ModelCreateLogic";
import { isSubscriptionProviderSlug } from "../../subscriptions/logic/SubscriptionProviderLogic";
import { modelString, modelStrings, modelOptions, type ModelCatalog } from "../support/ModelModels";
import { TEST_MODES } from "../data/ModelModesData";
import { modelsApi } from "../data/ModelsData";
import notification from "../../notifications/logic/NotificationManager";
const values = defineModel<ModelCreateDraft>({ required: true });
const provider = defineModel<string>("provider", { required: true });
const props = defineProps<{ catalog: ModelCatalog; errors: Record<string, string>; prefix: string }>();
const available = ref<string[]>([]),
	loading = ref(false);
let generation = 0;
const selected = computed(() =>
	typeof values.value.model === "string" ? (values.value.model ? [values.value.model] : []) : (values.value.model ?? []),
);
const modelHelp = computed(() =>
	provider.value === "Azure"
		? t("Your deployment name will be saved as the public model name, and LiteLLM will use 'azure/deployment-name' internally")
		: t("The model name LiteLLM will send to the LLM API"),
);
const resolvedSlug = computed(() => providerCatalogSlug(props.catalog.providerFields, provider.value));
const subscriptionSlug = computed(() => (isSubscriptionProviderSlug(resolvedSlug.value) ? resolvedSlug.value : ""));
const textMode = computed(() => ["Azure", "OpenAI_Compatible", "Ollama"].includes(provider.value) || !available.value.length);
async function changeProvider(value: unknown) {
	const next = modelString(value);
	provider.value = next;
	// Keep the catalog label here so the select keeps its selected option; the
	// publish step resolves it to the canonical slug through the same catalog.
	values.value = {
		...values.value,
		custom_llm_provider: next,
		litellm_credential_name: undefined,
		model: [],
		model_name: undefined,
	};
	const current = ++generation;
	loading.value = true;
	if (isSubscriptionProviderSlug(providerCatalogSlug(props.catalog.providerFields, next)))
		try {
			const models = await modelsApi.fetchSubscriptionModels(providerCatalogSlug(props.catalog.providerFields, next));
			if (current === generation) available.value = models;
		} catch (error) {
			if (current === generation) {
				available.value = [];
				notification.fromBackend(
					t("Failed to load subscription models:") + " " + (error instanceof Error ? error.message : String(error)),
				);
			}
		}
	else available.value = providerModels(next, props.catalog.providersByModel);
	if (current === generation) loading.value = false;
}
function models(value: unknown) {
	const next = Array.isArray(value) ? modelStrings(value) : modelString(value);
	values.value = {
		...values.value,
		model: next,
		model_mappings: selectedModelMappings(next, resolvedSlug.value, modelString(values.value.custom_model_name)),
	};
	if ((typeof next === "string" ? [next] : next).includes("all-wildcard")) values.value.model_name = undefined;
}
function custom(value: unknown) {
	values.value = {
		...values.value,
		custom_model_name: modelString(value),
		model_mappings: selectedModelMappings(values.value.model, resolvedSlug.value, modelString(value)),
	};
}
function mapping(index: number, value: unknown) {
	const next = modelString(value);
	if (resolvedSlug.value === "anthropic" && next.endsWith("-1m") && !modelString(values.value.litellm_extra_params).trim()) {
		values.value.litellm_extra_params = JSON.stringify({ extra_headers: { "anthropic-beta": "context-1m-2025-08-07" } }, null, 2);
		values.value.model_mappings![index].public_name = next.slice(0, -3);
	} else values.value.model_mappings![index].public_name = next;
}
defineExpose({
	providerFields: computed(() => props.catalog.providerFields.find((item) => item.provider === provider.value)?.credential_fields ?? []),
});
</script>
<template>
	<ModelField
		class="model-field-slot"
		:label="t('Provider')"
		:id="prefix + '-provider'"
		required
		:tooltip="t('E.g. OpenAI, Azure OpenAI, Anthropic, Bedrock, etc.')"
		:error="errors.custom_llm_provider"
		><ModelProviderSelect
			:id="prefix + '-provider'"
			:model-value="values.custom_llm_provider"
			:catalog="catalog"
			@update:model-value="changeProvider"
	/></ModelField>
	<ModelField
		:label="t('LiteLLM Model Name(s)')"
		class="model-field-slot model-name-field"
		:id="prefix + '-models'"
		:tooltip="t('The model name LiteLLM will send to the LLM API')"
		:error="errors.model"
		><UiInput
			v-if="textMode"
			:id="prefix + '-models'"
			:model-value="typeof values.model === 'string' ? values.model : ''"
			appearance="tremor"
			:placeholder="getPlaceholder(provider)"
			@update:model-value="models"
		/><UiSelect
			v-else
			:id="prefix + '-models'"
			:model-value="modelStrings(values.model)"
			:options="[
				{ value: 'custom', label: t('Custom Model Name (Enter below)') },
				...(subscriptionSlug ? [] : [{ value: 'all-wildcard', label: t('All') + ' ' + provider + ' ' + t('Models (Wildcard)') }]),
				...modelOptions(available),
			]"
			multiple
			searchable
			clearable
			:loading="loading"
			:placeholder="t('Select models')"
			@update:model-value="models"
		/><UiInput
			v-if="selected.includes('custom')"
			:model-value="modelString(values.custom_model_name)"
			appearance="tremor"
			:placeholder="provider === 'Azure' ? t('Enter Azure deployment name') : t('Enter custom model name')"
			class="model-custom-name"
			@update:model-value="custom"
		/>
		<p v-if="errors.custom_model_name" class="model-error">{{ errors.custom_model_name }}</p></ModelField
	>
	<p class="model-name-help">{{ modelHelp }}</p>
	<ModelField
		class="model-field-slot"
		v-if="!selected.includes('all-wildcard')"
		:label="t('Model Mappings')"
		required
		:tooltip="t('Map public model names to LiteLLM model names for load balancing')"
		:error="errors.model_mappings"
		><div class="model-mapping-table">
			<table>
				<thead>
					<tr>
						<th>
							<span class="model-mapping-heading"> {{ t("Public Model Name") }} <ModelMappingHelp kind="public" /></span>
						</th>
						<th>
							<span class="model-mapping-heading"> {{ t("LiteLLM Model Name") }} <ModelMappingHelp kind="litellm" /></span>
						</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="(item, index) in values.model_mappings" :key="index">
						<td>
							<UiInput
								:model-value="item.public_name"
								:aria-label="t('Public Model Name') + ' ' + (index + 1)"
								appearance="tremor"
								@update:model-value="mapping(index, $event)"
							/>
						</td>
						<td>
							<ModelName
								v-if="item.litellm_model"
								class="model-deployment-target"
								:model="item.litellm_model"
								:provider="provider"
								:size="14"
							/><span v-else>-</span>
						</td>
					</tr>
					<tr v-if="!values.model_mappings?.length">
						<td colspan="2"><UiEmptyState :description="t('No data')" /></td>
					</tr>
				</tbody>
			</table></div
	></ModelField>
	<ModelField :label="t('Mode')" :id="prefix + '-mode'" class="model-field-slot model-mode-field"
		><UiSelect
			:id="prefix + '-mode'"
			:model-value="modelString(values.mode) || null"
			:options="TEST_MODES"
			placeholder=""
			@update:model-value="values.mode = $event"
	/></ModelField>
	<div class="model-mode-help-row">
		<p class="model-mode-help">
			<strong>{{ t("Optional") }}</strong> {{ t("- LiteLLM endpoint to use when health checking this model") }}
			<a href="https://docs.litellm.ai/docs/proxy/health#health" target="_blank" rel="noreferrer">{{ t("Learn more") }}</a>
		</p>
	</div>
</template>
