<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiDrawer from "../../platform/ui/UiDrawer.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiHeroIcon from "../../platform/ui/UiHeroIcon.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import ModelSettingsGrid from "./ModelSettingsGridComponent.vue";
import ModelEditDialog from "./ModelEditDialogComponent.vue";
import ModelResourceDelete from "./ModelResourceDeleteDialogComponent.vue";
import ModelOverview from "./ModelOverviewComponent.vue";
import ModelAutoRouterEditDialog from "./ModelAutoRouterEditDialogComponent.vue";
import ModelField from "./ModelFormFieldComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { modelsApi } from "../data/ModelsData";
import { normalizeModelDetails, modelDisplayName, deploymentIconProps } from "../logic/ModelDataLogic";
import { createModelEditDraft } from "../logic/ModelEditLogic";
import { type ModelCatalog, type DisplayProxyModel, type ModelCredential, type ProxyModel } from "../support/ModelModels";
import notification from "../../notifications/logic/NotificationManager";
const props = defineProps<{ modelId: string; catalog: ModelCatalog; role: string; userId: string; editorReady: boolean }>();
const emit = defineEmits<{ close: []; requestCatalog: [section: "details" | "editor"]; updated: [model: DisplayProxyModel | null] }>();
const model = ref<DisplayProxyModel | null>(null),
	raw = ref<unknown>(null),
	loading = ref(false),
	editOpen = ref(false),
	deleteOpen = ref(false),
	reuseOpen = ref(false),
	autoOpen = ref(false),
	tab = ref("overview"),
	pending = ref(false),
	copied = ref(false),
	credential = ref<ModelCredential | null>(null),
	credentialName = ref(""),
	credentialError = ref(""),
	readDraft = ref<Record<string, unknown>>({});
let generation = 0,
	disposed = false,
	copyTimer: ReturnType<typeof setTimeout> | undefined;
const canEdit = computed(
	() => !!model.value?.model_info.db_model && (props.role === "Admin" || model.value.model_info.created_by === props.userId),
);
function prepareEditor(auto: boolean) {
	autoOpen.value = auto;
	editOpen.value = !auto;
	if (!props.editorReady) emit("requestCatalog", "editor");
}
const usingCredential = computed(() => !!model.value?.litellm_params.litellm_credential_name);
async function load() {
	const current = ++generation,
		id = props.modelId;
	model.value = null;
	credentialName.value = "";
	credentialError.value = "";
	pending.value = deleteOpen.value = reuseOpen.value = autoOpen.value = false;
	loading.value = true;
	raw.value = null;
	try {
		const result = await modelsApi.listModels({ page: 1, size: 50, modelId: props.modelId });
		if (disposed || current !== generation) return;
		let source: ProxyModel | undefined = result.data[0];
		if (!source) source = await modelsApi.fetchModelInfo(id);
		if (disposed || current !== generation) return;
		model.value = source ? normalizeModelDetails(source) : null;
		readDraft.value = source ? createModelEditDraft(source) : {};
		if (source?.litellm_params.litellm_credential_name) emit("requestCatalog", "details");
	} catch (error) {
		if (!disposed && current === generation) notification.fromBackend(error instanceof Error ? error.message : t("Model not found"));
	} finally {
		if (!disposed && current === generation) loading.value = false;
	}
}
watch(
	() => props.modelId,
	() => {
		editOpen.value = false;
		tab.value = "overview";
		credential.value = null;
		void load();
	},
	{ immediate: true },
);
// The overview needs neither raw JSON nor a credential extraction attempt. Load each only
// for its own view, and never apply a response to a different model or a reopened dialog.
watch([tab, model], async ([active, row], _, cleanup) => {
	if (active !== "raw" || !row || raw.value !== null) return;
	const request = new AbortController();
	cleanup(() => request.abort());
	try {
		const value = await modelsApi.fetchRawModel(props.modelId, request.signal);
		if (!request.signal.aborted) raw.value = value;
	} catch {
		// Older deployments may not provide the raw view. Keep the displayed model as fallback.
	}
});
watch([reuseOpen, model], async ([open, row], _, cleanup) => {
	if (!open || !row || usingCredential.value || props.role !== "Admin") return;
	const request = new AbortController();
	cleanup(() => request.abort());
	credential.value = null;
	try {
		const value = await modelsApi.fetchCredential(null, props.modelId, request.signal);
		if (request.signal.aborted) return;
		credential.value = value;
		if (!credentialName.value) credentialName.value = value.credential_name;
	} catch {
		// A deployment without reusable fields has no credential to offer.
	}
});
async function copy() {
	try {
		await copyText(props.modelId);
		copied.value = true;
		if (copyTimer) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => (copied.value = false), 2000);
	} catch {
		/* Preserve native clipboard failure without exposing data. */
	}
}
function updated(value: DisplayProxyModel) {
	model.value = value;
	readDraft.value = createModelEditDraft(value);
	raw.value = value;
	emit("updated", value);
}
async function remove() {
	if (disposed || pending.value) return;
	const current = generation;
	pending.value = true;
	try {
		await modelsApi.deleteModel(props.modelId);
		if (disposed || current !== generation) return;
		notification.success(t("Model deleted successfully"));
		emit("updated", null);
		emit("close");
	} catch {
		if (!disposed && current === generation) notification.fromBackend(t("Failed to delete model"));
	} finally {
		if (current === generation) {
			pending.value = false;
			deleteOpen.value = false;
		}
	}
}
async function reuse() {
	if (disposed || pending.value || !model.value || !credential.value || usingCredential.value) return;
	const current = generation;
	const name = credentialName.value.trim();
	if (!name) {
		credentialError.value = t("Enter a credential name");
		return;
	}
	pending.value = true;
	try {
		await modelsApi.saveCredential({
			credential_name: name,
			model_id: props.modelId,
			attach_to_model: true,
			credential_info: { custom_llm_provider: model.value.litellm_params.custom_llm_provider },
		});
		if (disposed || current !== generation) return;
		notification.info(t("Storing credential.."));
		const result = await modelsApi.listModels({ page: 1, size: 50, modelId: props.modelId });
		if (disposed || current !== generation) return;
		if (result.data[0]) updated(normalizeModelDetails(result.data[0]));
		notification.success(t("Stored credential successfully"));
		if (credentialName.value.trim() === name) reuseOpen.value = false;
	} catch (error) {
		if (disposed || current !== generation) return;
		notification.fromBackend(error instanceof Error ? error.message : t("Failed to store credential"));
	} finally {
		if (current === generation) pending.value = false;
	}
}
onBeforeUnmount(() => {
	disposed = true;
	generation++;
	if (copyTimer) clearTimeout(copyTimer);
});
</script>
<template>
	<UiDrawer
		:open="true"
		:title="model ? t('Model:') + ' ' + modelDisplayName(model) : t('Model')"
		width="clamp(50vw, 1200px, 80vw)"
		class="model-details-drawer"
		@update:open="!$event && emit('close')"
		><template #title>
			<span class="model-drawer-heading"
				><span class="model-drawer-title"
					><span class="model-drawer-title-line"
						><ModelName v-if="model" v-bind="deploymentIconProps(model)" :size="24">{{
							t("Model:") + " " + modelDisplayName(model)
						}}</ModelName
						><span v-else>{{ t("Model") }}</span></span
					><small>{{ modelId }}</small></span
				><span v-if="canEdit" class="model-drawer-actions"
					><UiButton variant="primary" :loading="editOpen && !editorReady" @click="prepareEditor(false)">{{
						t("Edit")
					}}</UiButton></span
				></span
			>
		</template>
		<div v-if="loading" class="model-text">{{ t("Loading...") }}</div>
		<div v-else-if="!model" class="model-text">{{ t("Model not found") }}</div>
		<div v-else class="model-details-content">
			<header class="model-details-heading">
				<div>
					<h3 class="model-title model-title--with-icon">
						<ModelName v-bind="deploymentIconProps(model)" :size="20"
							>{{ t("Public Model Name:") }} {{ modelDisplayName(model) }}</ModelName
						>
					</h3>
					<div class="model-inline model-details-id">
						<span>{{ modelId }}</span
						><UiButton
							variant="text"
							size="small"
							:aria-label="t('Copy model ID')"
							:class="{ 'model-copied': copied }"
							@click="copy"
							><template #icon><UiLucideIcon :name="copied ? 'Check' : 'Copy'" :size="12" /></template
						></UiButton>
					</div>
				</div>
				<div class="model-details-actions">
					<UiButton
						appearance="tremor"
						data-testid="reuse-credentials-button"
						:disabled="role !== 'Admin'"
						@click="
							reuseOpen = true;
							credentialError = '';
						"
						><template #icon><UiHeroIcon name="KeyIcon" /></template>{{ t("Re-use Credentials") }}</UiButton
					><UiButton
						appearance="tremor"
						data-testid="delete-model-button"
						class="model-detail-delete"
						:disabled="!canEdit"
						@click="deleteOpen = true"
						><template #icon><UiHeroIcon name="TrashIcon" /></template>{{ t("Delete Model") }}</UiButton
					>
				</div>
			</header>
			<UiTabs
				v-model="tab"
				appearance="tremor"
				:items="[
					{ key: 'overview', label: t('Overview') },
					{ key: 'raw', label: t('Raw JSON') },
				]"
				><template v-if="tab === 'overview'"
					><ModelOverview class="model-overview-slot" :model="model" /><UiCard inset="dense" class="model-settings-card"
						><div class="model-inline model-between model-settings-heading">
							<h3 class="model-title">{{ t("Model Settings") }}</h3>
							<UiButton
								v-if="model.litellm_params.auto_router_config != null && canEdit"
								appearance="tremor"
								variant="primary"
								:loading="autoOpen && !editorReady"
								@click="prepareEditor(true)"
								>{{ t("Edit Auto Router") }}</UiButton
							>
						</div>
						<ModelSettingsGrid
							v-model="readDraft"
							:model="model"
							:catalog="catalog"
							:model-names="catalog.models"
							:editing="false" /></UiCard></template
				><UiCard v-else inset="dense"
					><details class="model-complete-json">
						<summary>{{ t("Expand complete model JSON") }}</summary>
						<pre>{{ JSON.stringify(raw ?? model, null, 2) }}</pre>
					</details></UiCard
				></UiTabs
			>
			<ModelEditDialog
				v-if="editOpen && editorReady"
				v-model:open="editOpen"
				:model="model"
				:catalog="catalog"
				:model-names="catalog.models"
				@updated="updated"
			/><ModelAutoRouterEditDialog
				v-if="autoOpen && editorReady"
				v-model:open="autoOpen"
				:model="model"
				:catalog="catalog"
				:admin="role === 'Admin'"
				@updated="updated"
			/>
			<ModelResourceDelete
				v-model:open="deleteOpen"
				:title="t('Delete Model')"
				:alert-message="t('This action cannot be undone.')"
				:message="t('Are you sure you want to delete this model?')"
				:information-title="t('Model Information')"
				:information="[
					{
						label: 'Model Name',
						value: model.model_name || 'Not Set',
						model: model.model_name ?? undefined,
						provider: model.provider ?? undefined,
					},
					{
						label: 'LiteLLM Model Name',
						value: model.litellm_model_name || 'Not Set',
						model: model.litellm_model_name ?? undefined,
						provider: model.provider,
					},
					{ label: 'Provider', value: model.provider || 'Not Set', provider: model.provider ?? undefined },
					{ label: 'Created By', value: model.model_info.created_by || 'Not Set' },
				]"
				:pending="pending"
				@confirm="remove"
			/>
			<UiDialog
				v-model:open="reuseOpen"
				:title="usingCredential ? t('Using Existing Credential') : t('Reuse Credentials')"
				:width="usingCredential ? 520 : 600"
				scroll-mode="overlay"
				:show-footer="usingCredential"
				><p v-if="usingCredential">{{ model.litellm_params.litellm_credential_name }}</p>
				<form v-else class="model-reuse-credential" @submit.prevent="reuse">
					<ModelField class="model-field-slot" :label="t('New Credential Name')" vertical required :error="credentialError"
						><UiInput v-model="credentialName" autocomplete="off"
					/></ModelField>
					<p>{{ t("A new credential with this name will be created and bound to the model.") }}</p>
					<dl>
						<dt>{{ t("Credential Name") }}</dt>
						<dd>{{ credential?.credential_name ?? t("Not available") }}</dd>
						<dt>{{ t("Provider") }}</dt>
						<dd>{{ credential?.credential_info.custom_llm_provider ?? t("Not set") }}</dd>
						<dt>{{ t("Configured Fields") }}</dt>
						<dd>
							<ul v-if="Object.keys(credential?.credential_values ?? {}).length">
								<li v-for="key in Object.keys(credential?.credential_values ?? {})" :key="key">{{ key }}</li>
							</ul>
							<span v-else>{{ t("None") }}</span>
						</dd>
					</dl>
					<div class="model-form-footer">
						<a href="https://github.com/BerriAI/litellm/issues" target="_blank" rel="noreferrer">{{ t("Need Help?") }}</a>
						<div>
							<UiButton @click="reuseOpen = false">{{ t("Cancel") }}</UiButton
							><UiButton type="submit" :disabled="!credential" :loading="pending">{{ t("Reuse Credentials") }}</UiButton>
						</div>
					</div>
				</form></UiDialog
			>
		</div></UiDrawer
	>
</template>
