<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, ref } from "vue";
import type { PlaygroundChatStore } from "../../stores/PlaygroundChatStore";
import type { EndpointType } from "../../support/PlaygroundModels";
import { endpointOptions, voiceOptions, modelOptions } from "../../data/PlaygroundEndpointData";
import type { UiValue } from "../../../platform/support/UiTypes";
import UiSelect from "../../../platform/ui/UiSelect.vue";
import UiInput from "../../../platform/ui/UiInput.vue";
import UiIcon from "../../../platform/ui/UiIcon.vue";
import UiButton from "../../../platform/ui/UiButton.vue";
import UiPopover from "../../../platform/ui/UiPopover.vue";
import UiTooltip from "../../../platform/ui/UiTooltip.vue";
import UiSwitch from "../../../platform/ui/UiSwitch.vue";
import PlaygroundAdvancedParametersComponent from "./PlaygroundAdvancedParametersComponent.vue";
import PlaygroundSessionManagementComponent from "./PlaygroundSessionManagementComponent.vue";
import { useApplicationStore } from "../../../application/stores/ApplicationStore";
const application = useApplicationStore();
const props = withDefaults(defineProps<{ store: PlaygroundChatStore; disabledPersonalKeyCreation?: boolean }>(), {
	disabledPersonalKeyCreation: false,
});
const settings = props.store.settings,
	config = settings.state,
	catalog = props.store.catalog,
	history = props.store.history;
const models = computed(() => [
	{ value: "custom", label: t("Enter custom model") },
	...modelOptions(catalog.state.models, config.endpoint),
]);
/** Phone layout collapses the panel; the toggle row keeps the current target visible. */
const expanded = ref(false);
const modelField = ref<InstanceType<typeof UiSelect>>();
defineExpose({
	async chooseModel() {
		expanded.value = true;
		await nextTick();
		modelField.value?.openOptions();
	},
});
const summary = computed(() => {
	const endpoint = endpointOptions.find((option) => option.value === config.endpoint);
	return [config.selectedModel || t("Select a model"), endpoint?.label].filter(Boolean).join(" · ");
});
const isChatModel = computed(() => {
	const model = catalog.state.models.find((model) => model.model_group === config.selectedModel);
	return Boolean(model && (!model.mode || model.mode === "chat"));
});
const openAiModel = computed(() => {
	const model = config.selectedModel.toLowerCase();
	return (
		model.startsWith("openai/") ||
		model.startsWith("gpt-") ||
		model.startsWith("o1") ||
		model.startsWith("o3") ||
		model.includes("openai")
	);
});
function array(value: UiValue | UiValue[] | null) {
	return value === null ? [] : (Array.isArray(value) ? value : [value]).map(String);
}
function endpoint(value: UiValue | UiValue[] | null) {
	if (typeof value === "string" && endpointOptions.some((option) => option.value === value))
		settings.selectEndpoint(value as EndpointType);
}
function source(value: UiValue | UiValue[] | null) {
	if (value === "session" || value === "custom") config.apiKeySource = value;
}
</script>
<template>
	<aside class="pg-configuration">
		<button type="button" class="pg-configuration__toggle" :aria-expanded="expanded" @click="expanded = !expanded">
			<span class="pg-configuration__toggle-title"><UiIcon name="SettingOutlined" /> {{ t("Configurations") }}</span
			><span class="pg-configuration__toggle-summary">{{ summary }}</span
			><UiIcon class="pg-configuration__toggle-chevron" :name="expanded ? 'UpOutlined' : 'DownOutlined'" />
		</button>
		<h2>{{ t("Configurations") }}</h2>
		<div class="pg-configuration__fields" :class="{ 'is-expanded': expanded }">
			<div>
				<label class="pg-field-label"><UiIcon name="KeyOutlined" /> {{ t("Virtual Key Source") }}</label
				><UiSelect
					:model-value="config.apiKeySource"
					:aria-label="t('Virtual Key Source')"
					:options="[
						{ value: 'session', label: t('Current UI Session') },
						{ value: 'custom', label: t('Virtual Key') },
					]"
					:disabled="disabledPersonalKeyCreation"
					@update:model-value="source"
				/><UiInput
					v-if="config.apiKeySource === 'custom'"
					v-model="config.apiKey"
					appearance="tremor"
					type="password"
					:placeholder="t('Enter custom Virtual Key')"
					class="pg-mt-8"
					><template #prefix><UiIcon name="KeyOutlined" /></template
				></UiInput>
			</div>
			<div>
				<div class="pg-between pg-mb-8">
					<label class="pg-field-label pg-field-label--inline"
						><UiIcon name="SettingOutlined" /> {{ t("Custom Proxy Base URL") }}</label
					><UiButton
						v-if="application.state.proxySettings.LITELLM_UI_API_DOC_BASE_URL && !config.customBaseUrl"
						variant="link"
						size="small"
						@click="config.customBaseUrl = String(application.state.proxySettings.LITELLM_UI_API_DOC_BASE_URL)"
						><template #icon><UiIcon name="LinkOutlined" /></template>{{ t("Fill") }}</UiButton
					><UiButton v-if="config.customBaseUrl" variant="link" size="small" @click="config.customBaseUrl = ''"
						><template #icon><UiIcon name="ClearOutlined" /></template>{{ t("Clear") }}</UiButton
					>
				</div>
				<UiInput
					v-model="config.customBaseUrl"
					appearance="tremor"
					:placeholder="t('Optional: Enter custom proxy URL (e.g., http://localhost:5000)')"
					><template #prefix><UiIcon name="ApiOutlined" /></template
				></UiInput>
				<p v-if="config.customBaseUrl" class="pg-hint">{{ t("API calls will be sent to:") }} {{ config.customBaseUrl }}</p>
			</div>
			<div>
				<label class="pg-field-label"><UiIcon name="ApiOutlined" /> {{ t("Endpoint Type") }}</label
				><UiSelect
					:model-value="config.endpoint"
					:aria-label="t('Endpoint Type')"
					:options="endpointOptions"
					searchable
					@update:model-value="endpoint"
				/>
				<div v-if="config.endpoint === 'speech'" class="pg-mt-16">
					<label class="pg-field-label"><UiIcon name="SoundOutlined" /> {{ t("Voice") }}</label
					><UiSelect
						:model-value="config.voice"
						:options="voiceOptions"
						@update:model-value="config.voice = String($event || 'alloy')"
					/>
				</div>
				<PlaygroundSessionManagementComponent class="pg-session-slot" v-if="config.endpoint === 'responses'" :history="history" />
			</div>
			<div>
				<div class="pg-between pg-mb-8">
					<label class="pg-field-label pg-field-label--inline"><UiIcon name="RobotOutlined" /> {{ t("Select Model") }}</label
					><UiPopover v-if="isChatModel" trigger="click" placement="right"
						><UiButton
							variant="text"
							size="small"
							:aria-label="t('Model Settings')"
							data-testid="model-settings-button"
							class="pg-config-gear"
							><template #icon><UiIcon name="SettingOutlined" /></template></UiButton
						><template #content
							><strong class="pg-popover-title">{{ t("Model Settings") }}</strong
							><PlaygroundAdvancedParametersComponent :settings="settings" /></template></UiPopover
					><UiTooltip v-else :title="t('Advanced parameters are only supported for chat models currently')"
						><UiButton variant="text" size="small" disabled
							><template #icon><UiIcon name="SettingOutlined" /></template></UiButton
					></UiTooltip>
				</div>
				<UiSelect
					ref="modelField"
					:model-value="config.selectedModel || null"
					:aria-label="t('Select Model')"
					:placeholder="t('Select a Model')"
					:options="models"
					searchable
					@update:model-value="settings.selectModel(String($event || ''))"
				/><UiInput
					v-if="config.customModel"
					:model-value="config.customModelName"
					appearance="tremor"
					:placeholder="t('Enter custom model name')"
					class="pg-mt-8"
					@update:model-value="settings.customModel(String($event || ''))"
				/>
			</div>
			<div class="pg-config-tags">
				<label class="pg-field-label"><UiIcon name="TagsOutlined" /> {{ t("Tags") }}</label
				><UiSelect
					:model-value="config.tags"
					max-tag-count="responsive"
					:aria-label="t('Tags')"
					:options="[]"
					multiple
					searchable
					creatable
					clearable
					:token-separators="[',']"
					:placeholder="t('Select or create tags')"
					@update:model-value="config.tags = array($event)"
				/>
			</div>
			<div v-if="config.endpoint === 'responses'" class="pg-code-tool">
				<div class="pg-between">
					<span class="pg-inline"
						><UiIcon name="CodeOutlined" /><strong>{{ t("Code Interpreter") }}</strong
						><UiTooltip
							:content="t('Run Python code to generate files, charts, and analyze data. Container is created automatically.')"
							><UiIcon name="InfoCircleOutlined" /></UiTooltip></span
					><UiSwitch
						:model-value="config.codeEnabled && openAiModel"
						:disabled="!openAiModel"
						size="small"
						@update:model-value="config.codeEnabled = $event"
					/>
				</div>
				<div v-if="!openAiModel" class="pg-code-tool__unavailable">
					<UiIcon name="ExclamationCircleOutlined" /><span
						>{{ t("Code Interpreter is currently only supported for OpenAI models.") }}
						<a
							href="https://github.com/BerriAI/litellm/issues/new?template=feature_request.yml"
							target="_blank"
							rel="noopener noreferrer"
							>{{ t("Request support for other providers") }}</a
						></span
					>
				</div>
			</div>
		</div>
	</aside>
</template>
