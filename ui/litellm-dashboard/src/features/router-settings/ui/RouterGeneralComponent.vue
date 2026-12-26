<script setup lang="ts">
import { configFieldDescription, configFieldLabel } from "../logic/RouterSettingsLabels";
import { t } from "@/features/platform/i18n/Locale";
import { onBeforeUnmount, onMounted, reactive, ref } from "vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiInputNumber from "../../platform/ui/UiInputNumber.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiHeroIcon from "../../platform/ui/UiHeroIcon.vue";
import { routerSettingsData } from "../data/RouterSettingsData";
import { routerString } from "../support/RouterSettingsModels";
import type { ProxyConfigField } from "../../proxy-config/data/ProxyConfigData";
import notification from "../../notifications/logic/NotificationManager";
const fields = ref<ProxyConfigField[]>([]),
	candidates = ref<{ value: string; label: string }[]>([]);
const loading = ref(false),
	failed = ref(false);
let request: AbortController | undefined;
onBeforeUnmount(() => request?.abort());
async function load() {
	if (loading.value) return;
	request?.abort();
	const current = new AbortController();
	request = current;
	loading.value = true;
	failed.value = false;
	// 只有搜索目标选择器需要模型目录。目录的失败和延迟都不应挡住其他配置项。
	void routerSettingsData
		.candidates(current.signal)
		.then((models) => {
			if (current.signal.aborted) return;
			candidates.value = models.map((value) => ({
				value: value.model_name,
				label: (value.type === "alias" ? "Alias" : t("Model")) + ": " + value.model_name,
			}));
		})
		.catch(() => undefined);
	try {
		const result = await routerSettingsData.general(current.signal);
		if (!current.signal.aborted) fields.value = result;
	} catch {
		if (!current.signal.aborted) failed.value = true;
		current.abort();
	} finally {
		loading.value = false;
	}
}
onMounted(load);
const pending = reactive(new Set<string>());
async function update(field: ProxyConfigField) {
	if (field.field_value == null || pending.has(field.field_name)) return;
	pending.add(field.field_name);
	try {
		await routerSettingsData.updateField(field.field_name, field.field_value);
		field.stored_in_db = true;
		notification.success(t("Successfully updated value!"));
	} catch (error) {
		notification.fromBackend(error);
	} finally {
		pending.delete(field.field_name);
	}
}
async function reset(field: ProxyConfigField) {
	if (pending.has(field.field_name)) return;
	pending.add(field.field_name);
	try {
		await routerSettingsData.resetField(field.field_name);
		field.field_value = null;
		field.stored_in_db = null;
		notification.success(t("Field reset on proxy"));
	} catch (error) {
		notification.fromBackend(error);
	} finally {
		pending.delete(field.field_name);
	}
}
</script>
<template>
	<p v-if="loading" role="status">{{ t("Loading...") }}</p>
	<UiAlert v-else-if="failed" type="error" :title="t('Could not load routing settings.')">
		<template #action
			><UiButton @click="load">{{ t("Retry") }}</UiButton></template
		>
	</UiAlert>
	<p v-else-if="!fields.length" role="status">{{ t("No data") }}</p>
	<UiCard v-else appearance="tremor" class="router-general-card"
		><div class="routing-table-scroll">
			<table class="routing-table">
				<thead>
					<tr>
						<th>{{ t("Setting") }}</th>
						<th>{{ t("Value") }}</th>
						<th>{{ t("Status") }}</th>
						<th>{{ t("Action") }}</th>
					</tr>
				</thead>
				<tbody>
					<tr v-for="field in fields.filter((field) => field.field_type !== 'TypedDictionary')" :key="field.field_name">
						<td :data-label="t('Setting')">
							<p>{{ configFieldLabel(field.field_name, field.field_name) }}</p>
							<small>{{ configFieldDescription(field.field_name, field.field_description ?? "") }}</small>
						</td>
						<td :data-label="t('Value')" :inert="pending.has(field.field_name) || undefined">
							<UiInputNumber
								v-if="field.field_type === 'Integer'"
								:model-value="typeof field.field_value === 'number' ? field.field_value : null"
								:step="1"
								@update:model-value="field.field_value = $event"
							/><UiSwitch
								v-else-if="field.field_type === 'Boolean'"
								appearance="tremor"
								:model-value="field.field_value === true || field.field_value === 'true'"
								:label="configFieldLabel(field.field_name, field.field_name)"
								@update:model-value="field.field_value = $event"
							/><UiSelect
								v-else-if="field.field_type === 'String' && field.field_name === 'websearch_override_target_model'"
								:model-value="field.field_value == null ? null : routerString(field.field_value)"
								:options="candidates"
								:disabled="!candidates.length"
								searchable
								@update:model-value="field.field_value = $event"
							/><UiInput
								v-else-if="field.field_type === 'String'"
								:model-value="routerString(field.field_value)"
								@update:model-value="field.field_value = $event"
							/>
						</td>
						<td :data-label="t('Status')">
							<span class="routing-status" :class="{ 'routing-status--db': field.stored_in_db === true }"
								><UiHeroIcon v-if="field.stored_in_db === true" name="CheckCircleIcon" :size="16" />{{
									field.stored_in_db === true ? t("In DB") : field.stored_in_db === false ? t("In Config") : t("Not Set")
								}}</span
							>
						</td>
						<td :data-label="t('Action')">
							<div class="routing-field-actions">
								<UiButton
									appearance="tremor"
									variant="primary"
									:disabled="field.field_value == null || pending.has(field.field_name)"
									@click="update(field)"
									>{{ t("Update") }}</UiButton
								><button
									type="button"
									:disabled="pending.has(field.field_name)"
									:aria-label="t('Reset') + ' ' + field.field_name"
									@click="reset(field)"
								>
									<UiHeroIcon name="TrashIcon" :size="20" />
								</button>
							</div>
						</td>
					</tr>
				</tbody>
			</table></div
	></UiCard>
</template>
