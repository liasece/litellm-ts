<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiButton from "../../platform/ui/UiButton.vue";
import UiDragHandle from "../../platform/ui/UiDragHandle.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiInputNumber from "../../platform/ui/UiInputNumber.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiSortableList from "../../platform/ui/UiSortableList.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { convertExecutor } from "../logic/ExecutorChainLogic";
import type { CapabilityExecutor, Choice, DeepSeekExecutor, ModelExecutor } from "../support/BuiltinCapabilitiesModels";
const props = defineProps<{
	modelValue?: CapabilityExecutor[];
	modelOptions: Choice[];
	credentialOptions: Choice[];
	allowDeepSeekTools: boolean;
	emptyHint: string;
}>();
const emit = defineEmits<{ "update:modelValue": [value: CapabilityExecutor[]] }>();
const options = [
	{
		get label() {
			return t("LiteLLM model");
		},
		value: "model",
	},
	{
		get label() {
			return t("DeepSeek Search & Fetch (direct)");
		},
		value: "deepseek_tools",
	},
];
function replace(index: number, value: CapabilityExecutor) {
	emit(
		"update:modelValue",
		(props.modelValue ?? []).map((row, i) => (i === index ? value : row)),
	);
}
function patch(index: number, values: Partial<DeepSeekExecutor> | Partial<ModelExecutor>) {
	const current = props.modelValue?.[index];
	if (current) replace(index, { ...current, ...values } as CapabilityExecutor);
}
function remove(index: number) {
	emit(
		"update:modelValue",
		(props.modelValue ?? []).filter((_, i) => i !== index),
	);
}
function add(type: "model" | "deepseek_tools") {
	emit("update:modelValue", [...(props.modelValue ?? []), convertExecutor(type)]);
}
function last(value: string | number | (string | number)[] | null) {
	return Array.isArray(value) ? String(value[value.length - 1] ?? "") : String(value ?? "");
}
</script>
<template>
	<div class="builtin-chain">
		<span v-if="!modelValue?.length" class="builtin-secondary">{{ emptyHint }}</span>
		<UiSortableList
			:items="modelValue ?? []"
			:item-key="(_executor, index) => 'executor-' + index"
			:label="(index, total) => t('executor') + ' ' + (index + 1) + ' of ' + total"
			@update:items="$emit('update:modelValue', $event)"
		>
			<template #item="{ item: executor, index, itemProps, itemClass, handleProps }">
				<div class="builtin-executor" :class="itemClass" v-bind="itemProps">
					<div class="builtin-executor-header">
						<UiDragHandle v-bind="handleProps" />
						<div class="builtin-executor-kind">
							<span class="builtin-secondary builtin-xs">#{{ index + 1 }}</span
							><UiSelect
								:model-value="executor.type"
								:options="options.filter((row) => allowDeepSeekTools || row.value !== 'deepseek_tools')"
								:aria-label="t('Executor type') + ' ' + (index + 1)"
								class="builtin-executor-type"
								@update:model-value="
									replace(index, convertExecutor($event === 'deepseek_tools' ? 'deepseek_tools' : 'model', executor))
								"
							/>
						</div>
						<div class="builtin-executor-actions">
							<UiTooltip :title="t('Remove')"
								><UiButton size="small" :aria-label="t('Remove executor') + ' ' + (index + 1)" @click="remove(index)"
									><template #icon><UiIcon name="DeleteOutlined" /></template></UiButton
							></UiTooltip>
						</div>
					</div>
					<div v-if="executor.type === 'model'" class="builtin-executor-grid">
						<div>
							<span class="builtin-small-label">{{ t("Model") }}</span
							><UiSelect
								:model-value="executor.model || null"
								:options="modelOptions"
								searchable
								clearable
								:placeholder="t('Select a routable model')"
								:aria-label="t('Model for executor') + ' ' + (index + 1)"
								@update:model-value="patch(index, { model: last($event) })"
							/>
						</div>
						<div>
							<span class="builtin-small-label">{{ t("Output token limit (optional)") }}</span
							><UiInputNumber
								:model-value="executor.max_output_tokens"
								:min="128"
								:step="128"
								:placeholder="t('Uses the capability default')"
								:aria-label="t('Output token limit for executor') + ' ' + (index + 1)"
								@update:model-value="$event !== null && patch(index, { max_output_tokens: $event })"
							/>
						</div>
					</div>
					<div v-else class="builtin-executor-grid">
						<div>
							<span class="builtin-small-label">{{ t("Credential") }}</span
							><UiSelect
								:model-value="executor.credential_name || null"
								:options="credentialOptions"
								searchable
								clearable
								:placeholder="t('Select a stored DeepSeek credential')"
								:aria-label="t('Credential for executor') + ' ' + (index + 1)"
								@update:model-value="patch(index, { credential_name: last($event) })"
							/>
						</div>
						<div>
							<span class="builtin-small-label">{{ t("API base") }}</span
							><UiSelect
								:model-value="[executor.api_base]"
								:options="[{ value: 'https://api.deepseek.com', label: 'https://api.deepseek.com' }]"
								multiple
								creatable
								searchable
								:aria-label="t('API base for executor') + ' ' + (index + 1)"
								@update:model-value="patch(index, { api_base: last($event) })"
							/>
						</div>
						<div>
							<span class="builtin-small-label">{{ t("Results per search") }}</span
							><UiInputNumber
								:model-value="executor.search_count"
								:min="1"
								:max="50"
								:aria-label="t('Search result count for executor') + ' ' + (index + 1)"
								@update:model-value="patch(index, { search_count: $event ?? 10 })"
							/>
						</div>
						<div>
							<span class="builtin-small-label">{{ t("Request timeout (ms)") }}</span
							><UiInputNumber
								:model-value="executor.timeout_ms"
								:min="1000"
								:max="120000"
								:step="1000"
								:aria-label="t('Timeout for executor') + ' ' + (index + 1)"
								@update:model-value="patch(index, { timeout_ms: $event ?? 15000 })"
							/>
						</div>
						<div class="builtin-executor-include">
							<span class="builtin-small-label">{{ t("Include full page content in results") }}</span
							><UiSwitch
								:model-value="executor.search_need_content"
								:aria-label="t('Include content for executor') + ' ' + (index + 1)"
								@update:model-value="patch(index, { search_need_content: $event })"
							/>
						</div>
						<div>
							<span class="builtin-small-label">{{ t("Localization (optional)") }}</span
							><UiSelect
								:model-value="executor.localization ? [executor.localization] : []"
								:options="[]"
								multiple
								creatable
								searchable
								placeholder="e.g. CN"
								:aria-label="t('Localization for executor') + ' ' + (index + 1)"
								@update:model-value="patch(index, { localization: Array.isArray($event) ? String($event[0] ?? '') : '' })"
							/>
						</div>
					</div>
				</div>
			</template>
		</UiSortableList>
		<div class="builtin-add-executor">
			<UiButton size="small" @click="add('model')"
				><template #icon><UiIcon name="PlusOutlined" /></template>{{ t("Add model executor") }}</UiButton
			><UiButton v-if="allowDeepSeekTools" size="small" @click="add('deepseek_tools')"
				><template #icon><UiIcon name="PlusOutlined" /></template>{{ t("Add DeepSeek Search & Fetch") }}</UiButton
			>
		</div>
	</div>
</template>
