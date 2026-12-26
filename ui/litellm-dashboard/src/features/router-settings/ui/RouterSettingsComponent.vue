<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import RoutingForm from "./RoutingFormComponent.vue";
import RouterGeneral from "./RouterGeneralComponent.vue";
import { routerSettingsData } from "../data/RouterSettingsData";
import { routerRecord, routerString, routerSettingsOnly, type RouterValues } from "../support/RouterSettingsModels";
import { routerPayload, routingInputErrors } from "../logic/RouterPayloadLogic";
import notification from "../../notifications/logic/NotificationManager";
import "./RouterSettingsStyles.css";
const tab = ref("loadbalancing"),
	values = ref<RouterValues>({}),
	fields = ref<Record<string, unknown>[]>([]),
	descriptions = ref<RouterValues>({}),
	inputs = ref<Record<string, string>>({}),
	strategy = ref<string | null>(null),
	filtering = ref(false);
const loading = ref(false),
	failed = ref(false),
	saving = ref(false);
const savedStrategy = ref<string | null>(null),
	savedFiltering = ref(false);
const errors = computed(() => routingInputErrors(inputs.value, strategy.value));
const canSave = computed(() => dirty.value && Object.keys(errors.value).length === 0);
const dirty = computed(
	() => strategy.value !== savedStrategy.value || filtering.value !== savedFiltering.value || Object.keys(inputs.value).length > 0,
);
function reset() {
	inputs.value = {};
	strategy.value = savedStrategy.value;
	filtering.value = savedFiltering.value;
}
const lifetime = new AbortController();
onBeforeUnmount(() => lifetime.abort());
async function load() {
	if (loading.value) return;
	loading.value = true;
	failed.value = false;
	try {
		const [config, metadata] = await Promise.all([
			routerSettingsData.load(lifetime.signal),
			routerSettingsData.metadata(lifetime.signal),
		]);
		if (lifetime.signal.aborted) return;
		values.value = routerSettingsOnly(config);
		fields.value = Array.isArray(metadata.fields) ? metadata.fields.map(routerRecord) : [];
		descriptions.value = routerRecord(metadata.routing_strategy_descriptions);
		savedStrategy.value = routerString(values.value.routing_strategy) || null;
		const tag = fields.value.find((field) => field.field_name === "enable_tag_filtering");
		savedFiltering.value = Boolean(tag?.field_value ?? values.value.enable_tag_filtering);
		reset();
	} catch {
		// Partial settings would present defaults as saved values and could overwrite the other fields.
		failed.value = true;
	} finally {
		loading.value = false;
	}
}
onMounted(load);
async function save() {
	if (saving.value || loading.value || failed.value || !canSave.value) return;
	saving.value = true;
	try {
		const payload = routerPayload(values.value, inputs.value, strategy.value, filtering.value);
		await routerSettingsData.update(payload);
		values.value = { ...values.value, ...payload.router_settings };
		savedStrategy.value = strategy.value;
		savedFiltering.value = filtering.value;
		reset();
		notification.success(t("Router settings saved."));
	} catch (error) {
		notification.fromBackend(t("Failed to update router settings:") + " " + String(error));
	} finally {
		saving.value = false;
	}
}
</script>
<template>
	<div class="router-settings-page">
		<UiTabs
			v-model="tab"
			appearance="tremor"
			:items="[
				{ key: 'loadbalancing', label: t('Loadbalancing') },
				{ key: 'general', label: t('General') },
			]"
		>
			<div v-show="tab === 'loadbalancing'">
				<p v-if="loading" role="status">{{ t("Loading...") }}</p>
				<UiAlert v-else-if="failed" type="error" :title="t('Could not load routing settings.')">
					<template #action
						><UiButton @click="load">{{ t("Retry") }}</UiButton></template
					>
				</UiAlert>
				<div v-else :inert="saving || undefined">
					<RoutingForm
						v-model:inputs="inputs"
						v-model:strategy="strategy"
						v-model:filtering="filtering"
						:values="values"
						:errors="errors"
						:fields="fields"
						:descriptions="descriptions"
					/>
				</div>
				<footer v-if="!failed && !loading" class="routing-actions">
					<span v-if="dirty" class="ui-text-secondary">{{ t("Unsaved changes") }}</span>
					<UiButton appearance="tremor" size="small" :disabled="!dirty || saving" @click="reset">{{ t("Reset") }}</UiButton
					><UiButton appearance="tremor" size="small" variant="primary" :disabled="!canSave" :loading="saving" @click="save">{{
						t("Save Changes")
					}}</UiButton>
				</footer>
			</div>
			<KeepAlive><RouterGeneral v-if="tab === 'general'" /></KeepAlive>
		</UiTabs>
	</div>
</template>
