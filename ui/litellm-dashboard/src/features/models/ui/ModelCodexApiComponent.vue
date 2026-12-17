<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onMounted, ref } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import { getApiBaseUrl } from "../../platform/api/HttpApiClient";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import type { UiSelectOption } from "../../platform/ui/UiTypes";
import notification from "../../notifications/logic/NotificationManager";
import { fetchCodexApiConfig, saveCodexApiConfig, type CodexApiConfigView, type CodexApiModel } from "../api/CodexApi";
import type { ModelCatalog } from "../support/ModelModels";

const props = defineProps<{ catalog: ModelCatalog; modelGroups: readonly string[] }>();

const models = ref<readonly CodexApiModel[]>([]);
const defaultTarget = ref("");
const aliases = ref<Record<string, string>>({});
const codexVersion = ref("");
const loading = ref(false);
const saving = ref(false);
const error = ref("");
const loadedSnapshot = ref("");

function modelNames(): string[] {
	const names = [...props.catalog.models, ...props.modelGroups].filter((name) => name.trim().length > 0);
	return [...new Set(names)].sort((left, right) => left.localeCompare(right));
}

const modelOptions = computed<UiSelectOption[]>(() => modelNames().map((name) => ({ value: name, label: name })));

function payload(): { default_model?: string; aliases: Record<string, string> } {
	const normalizedAliases = Object.fromEntries(Object.entries(aliases.value).filter(([, target]) => target.trim().length > 0));
	return {
		...(defaultTarget.value ? { default_model: defaultTarget.value } : {}),
		aliases: normalizedAliases,
	};
}

const dirty = computed(() => JSON.stringify(payload()) !== loadedSnapshot.value);

function apply(view: CodexApiConfigView): void {
	models.value = [...view.models].sort((left, right) => left.priority - right.priority);
	defaultTarget.value = view.config.default_model;
	aliases.value = { ...view.config.aliases };
	codexVersion.value = view.codex_version;
	loadedSnapshot.value = JSON.stringify({
		...(view.config.default_model ? { default_model: view.config.default_model } : {}),
		aliases: Object.fromEntries(Object.entries(view.config.aliases).filter(([, target]) => target.trim().length > 0)),
	});
}

async function load(): Promise<void> {
	loading.value = true;
	error.value = "";
	try {
		apply(await fetchCodexApiConfig());
	} catch (cause) {
		error.value = cause instanceof Error ? cause.message : t("Failed to load Codex API configuration");
	} finally {
		loading.value = false;
	}
}

function setDefaultTarget(value: unknown): void {
	defaultTarget.value = typeof value === "string" ? value : "";
}

function setAlias(slug: string, value: unknown): void {
	const next = { ...aliases.value };
	const target = typeof value === "string" ? value : "";
	if (target) next[slug] = target;
	else delete next[slug];
	aliases.value = next;
}

function effectiveTarget(model: CodexApiModel): string | null {
	const explicit = aliases.value[model.slug];
	if (explicit) return explicit;
	if (defaultTarget.value) return defaultTarget.value;
	return modelNames().includes(model.slug) ? model.slug : null;
}

const codexBaseUrl = computed(() => `${getApiBaseUrl().replace(/\/+$/, "")}/codex-api/v1`);
const codexModelsUrl = computed(() => `${codexBaseUrl.value}/models`);
const configSnippet = computed(
	() =>
		`model = "gpt-6.3-astra"\nmodel_provider = "litellm-codex-api"\n\n[model_providers.litellm-codex-api]\nname = "LiteLLM Codex API"\nbase_url = "${codexBaseUrl.value}"\nmodel_catalog_url = "${codexModelsUrl.value}"\nwire_api = "responses"\nenv_key = "LITELLM_API_KEY"\n`,
);

async function copy(value: string): Promise<void> {
	try {
		await copyText(value);
		notification.success(t("Copied"));
	} catch {
		// copyText 已提示失败原因；不再弹第二条重复消息。
	}
}

async function save(): Promise<void> {
	saving.value = true;
	try {
		apply(await saveCodexApiConfig(payload()));
		notification.success(t("Codex API configuration saved"));
	} catch (cause) {
		notification.error(cause instanceof Error ? cause.message : t("Failed to save Codex API configuration"));
	} finally {
		saving.value = false;
	}
}

onMounted(() => {
	void load();
});
</script>

<template>
	<div class="codex-api-page" :aria-busy="loading || saving">
		<p v-if="error" class="codex-api-error">{{ error }}</p>
		<p v-else-if="loading && models.length === 0" class="codex-api-loading">{{ t("Loading...") }}</p>
		<template v-else>
			<UiCard class="codex-api-card">
				<template #title>{{ t("Codex API") }}</template>
				<template #extra>
					<UiTag color="blue">Codex {{ codexVersion }}</UiTag>
				</template>
				<p class="codex-api-lead">
					{{
						t(
							"Expose every Codex default model name as a stable alias and map it to a model group in this gateway. Old Codex sessions keep their model slug while requests use normal routing and billing.",
						)
					}}
				</p>
				<div class="codex-api-endpoint-list">
					<div class="codex-api-endpoint">
						<span class="codex-api-label">{{ t("Codex API base URL") }}</span>
						<code>{{ codexBaseUrl }}</code>
						<UiButton variant="text" size="small" @click="copy(codexBaseUrl)">{{ t("Copy") }}</UiButton>
					</div>
					<div class="codex-api-endpoint">
						<span class="codex-api-label">{{ t("Model catalog URL") }}</span>
						<code>{{ codexModelsUrl }}</code>
						<UiButton variant="text" size="small" @click="copy(codexModelsUrl)">{{ t("Copy") }}</UiButton>
					</div>
				</div>
				<div class="codex-api-target">
					<label class="codex-api-label" for="codex-api-default-target">{{ t("Default target model") }}</label>
					<UiSelect
						id="codex-api-default-target"
						:model-value="defaultTarget || null"
						:options="modelOptions"
						:placeholder="t('Choose a model group')"
						clearable
						searchable
						@update:model-value="setDefaultTarget"
					/>
					<p class="codex-api-hint">
						{{ t("Default target model used when a Codex model has no per-slug override.") }}
					</p>
				</div>
				<div class="codex-api-actions">
					<UiButton variant="primary" size="small" :loading="saving" :disabled="!dirty || saving" @click="save">
						{{ t("Save Codex API mapping") }}
					</UiButton>
				</div>
			</UiCard>

			<UiCard class="codex-api-card">
				<template #title>{{ t("Codex default models") }}</template>
				<p class="codex-api-hint">
					{{
						t(
							"Configured aliases override the default target; unconfigured slugs use the default target or a same-named model group when present.",
						)
					}}
				</p>
				<div class="codex-api-table-wrap">
					<table class="codex-api-table">
						<thead>
							<tr>
								<th>{{ t("Codex default model") }}</th>
								<th>{{ t("Target model") }}</th>
								<th>{{ t("Resolved target") }}</th>
							</tr>
						</thead>
						<tbody>
							<tr v-for="model in models" :key="model.slug">
								<td>
									<div class="codex-api-source">
										<code>{{ model.slug }}</code>
										<UiTag v-if="model.visibility === 'hide'" color="default">
											{{ t("Hidden from picker") }}
										</UiTag>
									</div>
									<div class="codex-api-display">{{ model.display_name }}</div>
									<div class="codex-api-description">{{ model.description }}</div>
								</td>
								<td>
									<UiSelect
										:model-value="aliases[model.slug] ?? null"
										:options="modelOptions"
										:placeholder="t('Inherit default target')"
										clearable
										searchable
										size="small"
										@update:model-value="setAlias(model.slug, $event)"
									/>
								</td>
								<td>
									<code v-if="effectiveTarget(model)">{{ effectiveTarget(model) }}</code>
									<span v-else class="codex-api-unserved">{{ t("Not served") }}</span>
								</td>
							</tr>
						</tbody>
					</table>
				</div>
			</UiCard>

			<UiCard class="codex-api-card">
				<template #title>{{ t("Codex configuration example") }}</template>
				<p class="codex-api-hint">
					{{ t("Add this provider to ~/.codex/config.toml, then select any Codex default model slug.") }}
				</p>
				<div class="codex-api-snippet">
					<pre>{{ configSnippet }}</pre>
					<UiButton variant="text" size="small" @click="copy(configSnippet)">{{ t("Copy") }}</UiButton>
				</div>
			</UiCard>
		</template>
	</div>
</template>

<style scoped>
.codex-api-page {
	display: grid;
	gap: 16px;
}
.codex-api-card {
	width: 100%;
}
.codex-api-lead,
.codex-api-hint {
	margin: 0;
	color: var(--muted-foreground, #6b7280);
	font-size: 13px;
	line-height: 1.5;
}
.codex-api-hint {
	margin-top: 6px;
}
.codex-api-endpoint-list {
	display: grid;
	gap: 8px;
	margin: 16px 0;
}
.codex-api-endpoint {
	display: flex;
	align-items: center;
	flex-wrap: wrap;
	gap: 10px;
	min-height: 30px;
}
.codex-api-endpoint code,
.codex-api-table code {
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 12px;
	overflow-wrap: anywhere;
}
.codex-api-label {
	min-width: 180px;
	color: var(--foreground, #111827);
	font-size: 13px;
	font-weight: 600;
}
.codex-api-target {
	display: grid;
	gap: 6px;
	max-width: 620px;
	margin-top: 18px;
}
.codex-api-actions {
	display: flex;
	justify-content: flex-end;
	margin-top: 16px;
}
.codex-api-table-wrap {
	overflow-x: auto;
}
.codex-api-table {
	width: 100%;
	margin-top: 12px;
	border-collapse: collapse;
	font-size: 13px;
}
.codex-api-table th {
	padding: 8px 10px;
	border-bottom: 1px solid var(--border, #e5e7eb);
	color: var(--muted-foreground, #6b7280);
	font-size: 12px;
	font-weight: 600;
	text-align: left;
	white-space: nowrap;
}
.codex-api-table td {
	padding: 10px;
	border-bottom: 1px solid var(--border, #f1f2f4);
	vertical-align: top;
}
.codex-api-table td:nth-child(2) {
	min-width: 220px;
}
.codex-api-table td:nth-child(3) {
	min-width: 160px;
}
.codex-api-table tbody tr:last-child td {
	border-bottom: none;
}
.codex-api-source {
	display: flex;
	align-items: center;
	gap: 8px;
}
.codex-api-display {
	margin-top: 4px;
	font-weight: 500;
}
.codex-api-description {
	margin-top: 3px;
	color: var(--muted-foreground, #6b7280);
	font-size: 12px;
	line-height: 1.4;
}
.codex-api-unserved {
	color: var(--muted-foreground, #6b7280);
	font-size: 12px;
}
.codex-api-snippet {
	position: relative;
	margin-top: 12px;
	overflow-x: auto;
	border: 1px solid var(--border, #e5e7eb);
	border-radius: 8px;
	background: var(--surface-subtle, #f9fafb);
}
.codex-api-snippet pre {
	margin: 0;
	padding: 14px 64px 14px 14px;
	font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
	font-size: 12px;
	line-height: 1.55;
	white-space: pre-wrap;
	overflow-wrap: anywhere;
}
.codex-api-snippet .ui-button {
	position: absolute;
	top: 6px;
	right: 8px;
}
.codex-api-error {
	padding: 12px 14px;
	border: 1px solid #f1b8b8;
	border-radius: 8px;
	background: #fff5f5;
	color: #9b1c1c;
	font-size: 13px;
}
.codex-api-loading {
	color: var(--muted-foreground, #6b7280);
	font-size: 13px;
}
</style>
