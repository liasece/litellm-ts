<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref, watch } from "vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import ModelSettingsGrid from "./ModelSettingsGridComponent.vue";
import { MissingManualCredentialError, createModelEditDraft, prepareModelUpdate, mergeModelUpdate } from "../logic/ModelEditLogic";
import { modelsApi } from "../data/ModelsData";
import { normalizeModelDetails } from "../logic/ModelDataLogic";
import type { DisplayProxyModel, ModelCatalog } from "../support/ModelModels";
import notification from "../../notifications/logic/NotificationManager";
const open = defineModel<boolean>("open", { default: false });
const props = defineProps<{ model: DisplayProxyModel; catalog: ModelCatalog; modelNames: string[] }>();
const emit = defineEmits<{ updated: [model: DisplayProxyModel] }>();
const draft = ref(createModelEditDraft(props.model)),
	pending = ref(false);
watch(
	open,
	(value) => {
		if (value) draft.value = createModelEditDraft(props.model);
	},
	{ immediate: true },
);
async function save() {
	pending.value = true;
	try {
		const request = prepareModelUpdate(draft.value, props.model);
		if (!props.model.model_info.id) return;
		const response = await modelsApi.patchModel(props.model.model_info.id, { ...request });
		const updated = normalizeModelDetails(mergeModelUpdate(props.model, response, request));
		emit("updated", updated);
		notification.success(t("Model settings updated successfully"));
		open.value = false;
	} catch (error) {
		const message = error instanceof Error ? error.message : t("Failed to update model settings");
		if (error instanceof MissingManualCredentialError) notification.error(message);
		else notification.fromBackend(message);
	} finally {
		pending.value = false;
	}
}
</script>
<template>
	<UiDialog
		v-model:open="open"
		:title="t('Edit Model Settings')"
		width="min(960px, calc(100vw - 32px))"
		scroll-mode="overlay"
		:show-footer="false"
		class="model-edit-dialog"
		><form @submit.prevent="save">
			<ModelSettingsGrid v-model="draft" :model="model" :catalog="catalog" :model-names="modelNames" editing />
			<div class="model-edit-footer">
				<UiButton appearance="tremor" :disabled="pending" @click="open = false">{{ t("Cancel") }}</UiButton
				><UiButton appearance="tremor" variant="primary" :loading="pending" @click="save">{{ t("Save Changes") }}</UiButton>
			</div>
		</form></UiDialog
	>
</template>
