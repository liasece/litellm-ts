<script setup lang="ts">
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTableFilterPanel from "../../platform/ui/UiTableFilterPanel.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import ProviderLogo from "../../providers/ui/ProviderLogoComponent.vue";
import { getProviderLogoAndName } from "../../providers/logic/ProviderIdentityLogic";
import type { UiTableActiveFilter, UiTableFilterChoice, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import type { UiTableColumn, UiTableSort } from "../../platform/support/UiTypes";
import { privacyKindLabel } from "../../content/logic/PrivacyPlaceholderLogic";
import {
	PRIVACY_ACTION_OPTIONS,
	PRIVACY_FEATURE_GROUPS,
	PRIVACY_KIND_ACTIONS,
	PRIVACY_RANGE_OPTIONS,
	PRIVACY_RULE_MODES,
	PRIVACY_RETENTION_OPTIONS,
	PRIVACY_SCOPE_CONSTRAINTS,
	PRIVACY_TABS,
	PRIVACY_WORD_LENGTHS,
	PRIVACY_WORD_LIMIT,
	privacyBlockedFeatureCount,
	privacyClientLabel,
	privacyCount,
	privacyDisabledFeatureCount,
	privacyKindAction,
	privacyProviderLabel,
	privacyRequestTableRow,
	privacyRuleFrom,
	privacyRuleLabel,
	privacyRuleSignature,
	privacyScopeSummary,
	privacyScopeWithAdded,
	privacyValueTableRow,
	privacyWordValues,
} from "../logic/PrivacyLogic";
import { createPrivacyStore } from "../stores/PrivacyStore";
import type { PrivacyRuleRow } from "../support/PrivacyModels";
import PrivacyBreakdownComponent from "./PrivacyBreakdownComponent.vue";
import { useCompactViewport } from "../../platform/logic/CompactViewport";
import "./PrivacyStyles.css";
defineOptions({ name: "PrivacyPageComponent" });
const store = createPrivacyStore(),
	state = store.state,
	compact = useCompactViewport();
const summary = computed(() => state.overview?.summary ?? { occurrences: 0, distinctValues: 0, requests: 0, unresolved: 0 });
const rows = computed(() =>
	state.tab === "requests" ? state.requests.map(privacyRequestTableRow) : state.values.map(privacyValueTableRow),
);
/** 从概览分布生成筛选候选值。 */
function filterChoices(rows: ReadonlyArray<{ readonly name: string }>, label: (value: string) => string): UiTableFilterChoice[] {
	return rows.filter((row) => row.name.trim().length > 0).map((row) => ({ value: row.name, label: label(row.name) }));
}
const clientFilterOptions = computed(() => filterChoices(state.overview?.byClient ?? [], privacyClientLabel));
const providerFilterOptions = computed(() => filterChoices(state.overview?.byProvider ?? [], privacyProviderLabel));
const kindFilterOptions = computed(() => filterChoices(state.overview?.byKind ?? [], privacyKindLabel));
const actionFilterOptions: readonly UiTableFilterChoice[] = [
	{
		value: "mask",
		get label() {
			return t("Redacted");
		},
	},
	{
		value: "block",
		get label() {
			return t("Block request");
		},
	},
	{
		value: "warn",
		get label() {
			return t("Logged only");
		},
	},
];
const requestColumns = computed<readonly UiTableColumn[]>(() => [
	{ key: "created", label: t("Time"), width: 168, sortable: true, initialSortOrder: "desc" },
	{
		key: "client",
		label: t("Client"),
		width: 120,
		sortable: true,
		filters: [{ key: "client", label: t("Client"), control: { kind: "select", options: clientFilterOptions.value, searchable: true } }],
	},
	{
		key: "provider",
		label: t("Provider"),
		width: 132,
		sortable: true,
		filters: [
			{ key: "provider", label: t("Provider"), control: { kind: "select", options: providerFilterOptions.value, searchable: true } },
		],
	},
	{
		key: "model",
		label: t("Model"),
		width: 180,
		ellipsis: true,
		sortable: true,
		filters: [{ key: "model", label: t("Model"), control: { kind: "text", placeholder: t("Contains…") } }],
	},
	{
		key: "kinds",
		label: t("Type"),
		width: 220,
		filters: [{ key: "kind", label: t("Type"), control: { kind: "select", options: kindFilterOptions.value, searchable: true } }],
	},
	{ key: "occurrences", label: t("Occurrences"), width: 88, align: "right", sortable: true, initialSortOrder: "desc" },
	{ key: "values", label: t("Values"), width: 88, align: "right", sortable: true, initialSortOrder: "desc" },
	{
		key: "action",
		label: t("Action"),
		width: 96,
		sortable: true,
		filters: [{ key: "action", label: t("Action"), control: { kind: "select", options: actionFilterOptions } }],
	},
]);
const valueColumns = computed<readonly UiTableColumn[]>(() => [
	{
		key: "kind",
		label: t("Type"),
		width: 132,
		sortable: true,
		filters: [{ key: "kind", label: t("Type"), control: { kind: "select", options: kindFilterOptions.value, searchable: true } }],
	},
	{ key: "hint", label: t("Hint"), width: 200, sortable: true },
	{ key: "occurrences", label: t("Occurrences"), width: 108, align: "right", sortable: true, initialSortOrder: "desc" },
	{ key: "requests", label: t("Requests"), width: 96, align: "right", sortable: true, initialSortOrder: "desc" },
	{
		key: "clients",
		label: t("Client"),
		width: 168,
		sortable: true,
		filters: [{ key: "client", label: t("Client"), control: { kind: "select", options: clientFilterOptions.value, searchable: true } }],
	},
	{ key: "lastSeen", label: t("Last seen"), width: 168, sortable: true, initialSortOrder: "desc" },
]);
const columns = computed(() => (state.tab === "requests" ? requestColumns.value : valueColumns.value));
const activeFilters = computed<readonly UiTableActiveFilter[]>(() =>
	state.tab === "requests" ? state.requestFilters : state.valueFilters,
);
const sort = computed(() => (state.tab === "requests" ? state.requestSort : state.valueSort));
const empty = computed(() =>
	state.tab === "requests" ? t("No requests were redacted in this range") : t("No redacted values in this range"),
);
const exhausted = computed(() => (state.tab === "requests" ? state.requestsExhausted : state.valuesExhausted));
const maskingOff = computed(() => state.settings !== null && !state.settings.enabled);
/** 手机版把表头排序/筛选收进工具条，面板与筛选状态同桌面一致。 */
const filterOpen = ref(false);
const mobileFilterFields = computed<readonly UiTableFilterField[]>(() => {
	const seen = new Set<string>();
	return columns.value.flatMap((column) => column.filters ?? []).filter((field) => !seen.has(field.key) && Boolean(seen.add(field.key)));
});
const mobileSortColumns = computed(() => columns.value.filter((column) => column.sortable));
function changeMobileSort(event: Event): void {
	const key = (event.target as HTMLSelectElement).value;
	store.setSort({ key, order: sort.value.order } satisfies UiTableSort);
}
function toggleMobileSortOrder(): void {
	store.setSort({ key: sort.value.key, order: sort.value.order === "desc" ? "asc" : "desc" } satisfies UiTableSort);
}
function applyMobileFilters(entries: readonly UiTableActiveFilter[]): void {
	store.applyFilters(entries);
	filterOpen.value = false;
}
/** 展示用的占位符样例（模板里不能直接写双花括号字面量）。 */
const samplePlaceholder = "{{EMAIL_abcd2fgh}}";
/** 设置对话框是否打开 */
const settingsOpen = ref(false);
const customWordDraft = ref("");
const neverMaskDraft = ref("");
const ruleKindDraft = ref("");
const ruleModeDraft = ref("prefix");
const ruleExpressionDraft = ref("");
const customWords = computed(() => privacyWordValues(state.settings?.customWords ?? []));
const neverMask = computed(() => [...(state.settings?.neverMask ?? [])]);
const rules = computed(() => [...(state.settings?.rules ?? [])]);
const providerDraft = ref("");
const modelDraft = ref("");
const scopeProviders = computed(() => state.settings?.providers ?? []);
const scopeModels = computed(() => state.settings?.models ?? []);
const canAddProvider = computed(
	() =>
		state.settings !== null &&
		!state.saving &&
		privacyScopeWithAdded(scopeProviders.value, providerDraft.value) !== scopeProviders.value,
);
const canAddModel = computed(
	() => state.settings !== null && !state.saving && privacyScopeWithAdded(scopeModels.value, modelDraft.value) !== scopeModels.value,
);

/**
 * 提交一个生效提供方。
 */
async function submitProvider(): Promise<void> {
	if (!canAddProvider.value) return;
	const value = providerDraft.value;
	providerDraft.value = "";
	await store.addProvider(value);
}

/**
 * 提交一个生效模型。
 */
async function submitModel(): Promise<void> {
	if (!canAddModel.value) return;
	const value = modelDraft.value;
	modelDraft.value = "";
	await store.addModel(value);
}

const canAddCustomWord = computed(
	() =>
		state.settings !== null &&
		!state.saving &&
		customWords.value.length < PRIVACY_WORD_LIMIT &&
		customWordDraft.value.trim().length >= PRIVACY_WORD_LENGTHS.custom,
);
const canAddRule = computed(
	() =>
		state.settings !== null &&
		!state.saving &&
		privacyRuleFrom(ruleKindDraft.value, ruleModeDraft.value === "regex" ? "regex" : "prefix", ruleExpressionDraft.value) !== null,
);
const canAddNeverMask = computed(
	() =>
		state.settings !== null &&
		!state.saving &&
		neverMask.value.length < PRIVACY_WORD_LIMIT &&
		neverMaskDraft.value.trim().length >= PRIVACY_WORD_LENGTHS.allowlist,
);

/**
 * 提交自定义词条输入框。
 */
async function submitCustomWord(): Promise<void> {
	if (!canAddCustomWord.value) return;
	const value = customWordDraft.value;
	customWordDraft.value = "";
	await store.addCustomWord(value);
}

/**
 * 提交白名单输入框。
 */
async function submitRule(): Promise<void> {
	if (!canAddRule.value) return;
	const kind = ruleKindDraft.value;
	const mode = ruleModeDraft.value === "regex" ? "regex" : "prefix";
	const expression = ruleExpressionDraft.value;
	ruleExpressionDraft.value = "";
	await store.addRule(kind, mode, expression);
}

async function removeRule(rule: PrivacyRuleRow): Promise<void> {
	await store.removeRule(rule);
}

async function submitNeverMask(): Promise<void> {
	if (!canAddNeverMask.value) return;
	const value = neverMaskDraft.value;
	neverMaskDraft.value = "";
	await store.addNeverMask(value);
}
onMounted(store.initialize);
onBeforeUnmount(store.dispose);
</script>
<template>
	<div class="ui-page-stack">
		<UiPageHeader :title="t('Redaction')">
			<template #description>
				{{
					t(
						"Before forwarding requests, the gateway replaces keys, passwords, email addresses, phone numbers, IDs and card numbers with stable placeholders such as",
					)
				}}
				<span class="privacy-token" :title="t('This placeholder represents redacted data.')">{{ samplePlaceholder }}</span>
				{{
					t(
						"and restores the original values in client responses. Dashed highlights in logs, conversations and JSON mark placeholders. This page stores counts, an eight-character fingerprint, length and up to three leading characters. It provides no access to the original values.",
					)
				}}
			</template>
			<template #actions>
				<div class="privacy-header__controls">
					<UiButton
						:disabled="!state.settings"
						size="small"
						:aria-label="t('Open redaction settings')"
						@click="settingsOpen = true"
					>
						<template #icon><UiIcon name="SettingOutlined" :size="14" /></template> {{ t("Settings") }}
					</UiButton>
					<label v-if="state.settings" class="privacy-switch">
						<UiSwitch
							:model-value="state.settings.enabled"
							:loading="state.saving"
							:label="t('Redaction protection')"
							@update:model-value="store.setEnabled"
						/>
						<span>{{ state.settings?.enabled === false ? t("Redaction is off") : t("Redaction is on") }}</span>
					</label>
					<span v-else class="privacy-switch"
						>{{ t("Redaction protection") }} · {{ state.loading ? t("Loading...") : t("Unknown") }}</span
					>
					<UiSelect
						:model-value="state.rangeDays"
						:options="PRIVACY_RANGE_OPTIONS"
						:aria-label="t('Date range')"
						@update:model-value="store.setRange(Number($event))"
					/>
				</div>
			</template>
		</UiPageHeader>

		<UiAlert v-if="maskingOff" type="warning" :title="t('Redaction is off')">
			{{
				t(
					"Requests currently go upstream unchanged. Logs and conversations may contain keys, email addresses and phone numbers. Enabling redaction takes effect with the next request.",
				)
			}}
		</UiAlert>
		<UiAlert v-if="summary.unresolved > 0" type="warning" :title="t('Some placeholders could not be restored')">
			{{ t("In the selected range,") }} {{ privacyCount(summary.unresolved) }}
			{{
				t(
					"placeholders had no matching original, usually after a client disconnected or a provider altered the placeholder. The client received the placeholder unchanged.",
				)
			}}
		</UiAlert>
		<UiAlert v-if="state.error" type="error" :title="t('Could not load redaction data')"
			>{{ state.error.message || t("Please try again later") }}
			<UiButton size="small" :disabled="state.loading" @click="store.load">{{ t("Retry") }}</UiButton></UiAlert
		>

		<div v-if="state.overview" class="privacy-kpis">
			<UiCard class="privacy-kpi">
				<div class="privacy-kpi__label">{{ t("Sensitive matches") }}</div>
				<div class="privacy-kpi__value">{{ privacyCount(summary.occurrences) }}</div>
				<div class="privacy-kpi__hint">{{ t("sensitive matches in this range") }}</div>
			</UiCard>
			<UiCard class="privacy-kpi">
				<div class="privacy-kpi__label">{{ t("Distinct values") }}</div>
				<div class="privacy-kpi__value">{{ privacyCount(summary.distinctValues) }}</div>
				<div class="privacy-kpi__hint">{{ t("Grouped by type and fingerprint") }}</div>
			</UiCard>
			<UiCard class="privacy-kpi">
				<div class="privacy-kpi__label">{{ t("Affected requests") }}</div>
				<div class="privacy-kpi__value">{{ privacyCount(summary.requests) }}</div>
				<div class="privacy-kpi__hint">{{ t("Only requests containing sensitive matches count.") }}</div>
			</UiCard>
			<UiCard class="privacy-kpi" :class="{ 'privacy-kpi--warn': summary.unresolved > 0 }">
				<div class="privacy-kpi__label">{{ t("Unrestored placeholders") }}</div>
				<div class="privacy-kpi__value">{{ privacyCount(summary.unresolved) }}</div>
				<div class="privacy-kpi__hint">{{ t("Normally zero") }}</div>
			</UiCard>
		</div>

		<div v-if="state.loading && state.overview === null" class="privacy-loading">
			<UiSpinner />
			<p>{{ t("Loading redaction statistics…") }}</p>
		</div>

		<template v-else-if="state.overview">
			<div class="privacy-breakdowns">
				<UiCard :title="t('By client')">
					<PrivacyBreakdownComponent
						dimension="client"
						:rows="state.overview.byClient"
						:empty-text="t('No redacted requests linked to a client in this range')"
					/>
				</UiCard>
				<UiCard :title="t('By provider')">
					<PrivacyBreakdownComponent
						dimension="provider"
						:rows="state.overview.byProvider"
						:empty-text="t('No redacted requests in this range')"
					/>
				</UiCard>
				<UiCard :title="t('By type')">
					<PrivacyBreakdownComponent
						dimension="kind"
						:rows="state.overview.byKind"
						:empty-text="t('No sensitive values detected in this range')"
					/>
				</UiCard>
			</div>

			<UiCard class="privacy-details">
				<div class="privacy-details__head">
					<UiTabs
						:model-value="state.tab"
						:items="PRIVACY_TABS"
						:aria-label="t('Detail view')"
						@update:model-value="store.setTab"
					/>
					<span class="privacy-details__count">{{ t("Loaded") }} {{ privacyCount(rows.length) }} {{ t("records") }}</span>
				</div>
				<div v-if="compact" class="privacy-mobile-controls">
					<label class="privacy-mobile-control"
						><span class="privacy-mobile-control__label">{{ t("Sort") }}</span
						><select class="privacy-native-select" :value="sort.key" :aria-label="t('Sort by')" @change="changeMobileSort">
							<option v-for="column in mobileSortColumns" :key="column.key" :value="column.key">{{ column.label }}</option>
						</select></label
					>
					<button type="button" class="privacy-native-button" @click="toggleMobileSortOrder">
						{{ sort.order === "desc" ? t("Descending ↓") : t("Ascending ↑") }}
					</button>
					<button type="button" class="privacy-native-button" @click="filterOpen = true">
						{{ t("Filters") }}<span v-if="activeFilters.length" class="privacy-filter-count">{{ activeFilters.length }}</span>
					</button>
				</div>
				<UiTable
					:columns="columns"
					:rows="rows"
					row-key="id"
					:loading="state.loading"
					:empty-text="empty"
					:min-width="compact ? undefined : state.tab === 'requests' ? 1080 : 880"
					:body-max-height="compact ? undefined : 520"
					:sort-by="sort.key"
					:sort-order="sort.order"
					:active-filters="activeFilters"
					:mobile-cards="compact"
					manual-sort
					:fixed-layout="!compact"
					:sticky-header="!compact"
					@sort="store.setSort"
					@filter-change="store.applyFilters"
					@remove-filter="store.removeFilter"
					@clear-filters="store.clearFilters"
				/>
				<UiDialog
					v-if="compact"
					v-model:open="filterOpen"
					class="privacy-filter-dialog"
					:title="t('Filter details')"
					:show-footer="false"
				>
					<UiTableFilterPanel
						v-if="filterOpen"
						class="privacy-filter-panel"
						:label="t('Details')"
						:fields="mobileFilterFields"
						:active="activeFilters"
						@commit="applyMobileFilters"
						@cancel="filterOpen = false"
					/>
				</UiDialog>
				<div v-if="!exhausted && rows.length > 0" class="privacy-more">
					<UiButton :loading="state.loadingMore" @click="store.loadMore">{{ t("Load more") }}</UiButton>
				</div>
			</UiCard>

			<p class="privacy-footnote">
				{{ t("Only derived information is retained. The default retention period is") }} {{ state.settings?.retentionDays ?? 30 }}
				{{ t("days. Values are grouped by") }} <strong>{{ t("type and eight-character fingerprint") }}</strong>
				{{
					t(
						"using a fingerprint derived from a local key. To view a key, use its management page. Original values are unavailable here.",
					)
				}}
			</p>
		</template>
		<UiDialog
			v-model:open="settingsOpen"
			class="privacy-settings-dialog"
			:title="t('Redaction settings')"
			:width="880"
			:aria-label="t('Redaction settings')"
		>
			<div class="privacy-dialog">
				<section class="privacy-dialog__section">
					<div class="privacy-features__head">
						<div>
							<h2>{{ t("Scope") }}</h2>
							<p>
								{{
									t(
										"The gateway checks the actual provider and model after routing, retries and fallback. Leave a list empty to allow all. Entries use substring matching (e.g.",
									)
								}}
								<code>opencode</code> {{ t("matches") }} <code>opencode-go</code>）。
							</p>
						</div>
						<span class="privacy-features__summary">{{
							privacyScopeSummary(state.settings?.providers ?? [], state.settings?.models ?? [])
						}}</span>
					</div>
					<div class="privacy-setting-row privacy-setting-row--stack">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Provider") }}</span>
							<span class="privacy-feature-row__desc">
								{{ t("Match provider IDs or upstream model prefixes such as opencode, cliproxy and deepseek. Limit") }}
								{{ PRIVACY_SCOPE_CONSTRAINTS.maxCount }} {{ t("records") }}
							</span>
						</div>
						<div class="privacy-words">
							<div class="privacy-words__add">
								<UiInput
									v-model="providerDraft"
									size="small"
									:placeholder="t('Enter a provider and press Enter')"
									:disabled="state.settings === null || state.saving"
									@keydown.enter.prevent="submitProvider"
								/>
								<UiButton size="small" :disabled="!canAddProvider" @click="submitProvider">{{ t("Add") }}</UiButton>
							</div>
							<div v-if="scopeProviders.length" class="privacy-words__list">
								<UiTag v-for="provider in scopeProviders" :key="provider" closable @close="store.removeProvider(provider)"
									><span class="privacy-tag"
										><ProviderLogo :provider="provider" :logo="getProviderLogoAndName(provider).logo" />{{
											provider
										}}</span
									></UiTag
								>
							</div>
							<p v-else class="privacy-words__empty">{{ t("All providers") }}</p>
						</div>
					</div>
					<div class="privacy-setting-row privacy-setting-row--stack">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Model") }}</span>
							<span class="privacy-feature-row__desc">
								{{
									t(
										"Match model groups or upstream identifiers such as opencode-go/deepseek-v4.1-flash. If both lists contain entries, both must match.",
									)
								}}
							</span>
						</div>
						<div class="privacy-words">
							<div class="privacy-words__add">
								<UiInput
									v-model="modelDraft"
									size="small"
									:placeholder="t('Enter a model and press Enter')"
									:disabled="state.settings === null || state.saving"
									@keydown.enter.prevent="submitModel"
								/>
								<UiButton size="small" :disabled="!canAddModel" @click="submitModel">{{ t("Add") }}</UiButton>
							</div>
							<div v-if="scopeModels.length" class="privacy-words__list">
								<UiTag v-for="model in scopeModels" :key="model" closable @close="store.removeModel(model)"
									><ModelName class="privacy-tag" :model="model" :size="12" :truncate="true"
								/></UiTag>
							</div>
							<p v-else class="privacy-words__empty">{{ t("All models") }}</p>
						</div>
					</div>
				</section>
				<section class="privacy-dialog__section">
					<div class="privacy-features__head">
						<div>
							<h2>{{ t("Detection rules") }}</h2>
							<p>
								{{
									t(
										"Choose the action for each type. Count only tracks matches without replacing values. Off skips detection and counting.",
									)
								}}
							</p>
						</div>
						<span class="privacy-features__summary">
							{{ privacyDisabledFeatureCount(state.settings?.kinds ?? {}, state.settings?.action ?? "mask") }}
							{{ t("rules without replacement")
							}}<template v-if="privacyBlockedFeatureCount(state.settings?.kinds ?? {}) > 0"
								>，{{ privacyBlockedFeatureCount(state.settings?.kinds ?? {}) }} {{ t("rules block requests") }}</template
							>
						</span>
					</div>
					<div v-for="group in PRIVACY_FEATURE_GROUPS" :key="group.title" class="privacy-feature-group">
						<div class="privacy-feature-group__title">
							{{ group.title }}
							<span class="privacy-feature-group__note">{{ group.note }}</span>
						</div>
						<div v-for="feature in group.features" :key="feature.kind" class="privacy-feature-row">
							<div class="privacy-feature-row__label">
								<span class="privacy-feature-row__name">{{ privacyKindLabel(feature.kind) }}</span>
								<span class="privacy-feature-row__desc">{{ feature.description }}</span>
							</div>
							<UiSelect
								:model-value="
									state.settings ? privacyKindAction(state.settings.kinds, feature.kind, state.settings.action) : 'mask'
								"
								:options="PRIVACY_KIND_ACTIONS"
								:disabled="state.settings === null || state.saving"
								size="small"
								:aria-label="privacyKindLabel(feature.kind) + ' ' + t('action')"
								@update:model-value="store.setKindAction(feature.kind, String($event))"
							/>
						</div>
					</div>
					<div class="privacy-feature-row privacy-feature-row--switch">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Gateway credentials") }}</span>
							<span class="privacy-feature-row__desc">{{
								t("Replace exact matches for provider keys and other credentials configured on this gateway.")
							}}</span>
						</div>
						<UiSwitch
							:model-value="state.settings?.maskConfiguredSecrets ?? true"
							:disabled="state.settings === null || state.saving"
							:label="t('Redact gateway credentials')"
							@update:model-value="store.setMaskConfiguredSecrets"
						/>
					</div>
				</section>
				<section class="privacy-dialog__section">
					<div class="privacy-features__head">
						<div>
							<h2>{{ t("Policies and retention") }}</h2>
							<p>
								{{
									t(
										"Unspecified types use the default action. Allowlisted values are never replaced. Statistics contain only the type, fingerprint, length and up to three leading characters.",
									)
								}}
							</p>
						</div>
					</div>
					<div class="privacy-setting-row">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Default action") }}</span>
							<span class="privacy-feature-row__desc">{{ t("Applies when a type has no specific action.") }}</span>
						</div>
						<UiSelect
							:model-value="state.settings?.action ?? 'mask'"
							:options="PRIVACY_ACTION_OPTIONS"
							:disabled="state.settings === null || state.saving"
							size="small"
							:aria-label="t('Default action')"
							@update:model-value="store.setAction(String($event))"
						/>
					</div>
					<div class="privacy-setting-row privacy-setting-row--stack">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Custom entries") }}</span>
							<span class="privacy-feature-row__desc">
								{{ t("Administrator-defined sensitive words use the custom type. Matching ignores case. Limit") }}
								{{ PRIVACY_WORD_LIMIT }} {{ t("entries of 2 to 256 characters each") }}
							</span>
						</div>
						<div class="privacy-words">
							<div class="privacy-words__add">
								<UiInput
									v-model="customWordDraft"
									size="small"
									:placeholder="t('Type a term and press Enter')"
									:disabled="state.settings === null || state.saving"
									@keydown.enter.prevent="submitCustomWord"
								/>
								<UiButton size="small" :disabled="!canAddCustomWord" @click="submitCustomWord">{{ t("Add") }}</UiButton>
							</div>
							<div v-if="customWords.length" class="privacy-words__list">
								<UiTag v-for="word in customWords" :key="word" closable @close="store.removeCustomWord(word)">{{
									word
								}}</UiTag>
							</div>
							<p v-else class="privacy-words__empty">{{ t("No custom terms yet") }}</p>
						</div>
					</div>
					<div class="privacy-setting-row privacy-setting-row--stack">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Allowlist") }}</span>
							<span class="privacy-feature-row__desc">
								{{
									t(
										"These values are never replaced. Examples include company domains and internal hostnames. Matching ignores case. Limit",
									)
								}}
								{{ PRIVACY_WORD_LIMIT }} {{ t("records") }}
							</span>
						</div>
						<div class="privacy-words">
							<div class="privacy-words__add">
								<UiInput
									v-model="neverMaskDraft"
									size="small"
									:placeholder="t('Type a value to exclude and press Enter')"
									:disabled="state.settings === null || state.saving"
									@keydown.enter.prevent="submitNeverMask"
								/>
								<UiButton size="small" :disabled="!canAddNeverMask" @click="submitNeverMask">{{ t("Add") }}</UiButton>
							</div>
							<div v-if="neverMask.length" class="privacy-words__list">
								<UiTag v-for="word in neverMask" :key="word" closable @close="store.removeNeverMask(word)">{{
									word
								}}</UiTag>
							</div>
							<p v-else class="privacy-words__empty">{{ t("The allowlist is empty") }}</p>
						</div>
					</div>
					<div class="privacy-setting-row privacy-setting-row--stack">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("User rules") }}</span>
							<span class="privacy-feature-row__desc">
								{{
									t(
										"Match custom formats by prefix or regular expression and replace them with the specified type, such as ticket IDs starting with ACME-. You can add up to 50 rules.",
									)
								}}
							</span>
						</div>
						<div class="privacy-words">
							<div class="privacy-words__add privacy-words__add--rule">
								<UiInput
									v-model="ruleKindDraft"
									size="small"
									:placeholder="t('Type, e.g. TICKET')"
									:disabled="state.settings === null || state.saving"
									@keydown.enter.prevent="submitRule"
								/>
								<UiSelect
									:model-value="ruleModeDraft"
									:options="PRIVACY_RULE_MODES"
									:disabled="state.settings === null || state.saving"
									size="small"
									:aria-label="t('Rule matching mode')"
									@update:model-value="ruleModeDraft = String($event)"
								/>
								<UiInput
									v-model="ruleExpressionDraft"
									size="small"
									:placeholder="
										ruleModeDraft === 'regex' ? t('Regular expression, e.g. org_[a-z0-9]{12}') : t('Prefix, e.g. ACME-')
									"
									:disabled="state.settings === null || state.saving"
									@keydown.enter.prevent="submitRule"
								/>
								<UiButton size="small" :disabled="!canAddRule" @click="submitRule">{{ t("Add") }}</UiButton>
							</div>
							<div v-if="rules.length" class="privacy-words__list">
								<UiTag v-for="rule in rules" :key="privacyRuleSignature(rule)" closable @close="removeRule(rule)">{{
									privacyRuleLabel(rule)
								}}</UiTag>
							</div>
							<p v-else class="privacy-words__empty">{{ t("No custom rules yet") }}</p>
						</div>
					</div>
					<div class="privacy-setting-row">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Preserve credential format") }}</span>
							<span class="privacy-feature-row__desc">
								{{
									t(
										"Replace keys and tokens with synthetic values of the same length and character classes to pass upstream format checks.",
									)
								}}
							</span>
						</div>
						<UiSwitch
							:model-value="state.settings?.shape ?? false"
							:disabled="state.settings === null || state.saving"
							:label="t('Preserve credential format')"
							@update:model-value="store.setShape"
						/>
					</div>
					<div class="privacy-setting-row">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Block requests if redaction fails") }}</span>
							<span class="privacy-feature-row__desc">
								{{
									t(
										"When enabled, detection or replacement errors block the request. Otherwise, the gateway forwards the original request and logs a failure.",
									)
								}}
							</span>
						</div>
						<UiSwitch
							:model-value="state.settings?.failClosed ?? true"
							:disabled="state.settings === null || state.saving"
							:label="t('Block requests if redaction fails')"
							@update:model-value="store.setFailClosed"
						/>
					</div>
					<div class="privacy-setting-row">
						<div class="privacy-feature-row__label">
							<span class="privacy-feature-row__name">{{ t("Statistics retention") }}</span>
							<span class="privacy-feature-row__desc">{{
								t("Expired records are removed automatically. The overview aggregates the selected range on demand.")
							}}</span>
						</div>
						<UiSelect
							:model-value="String(state.settings?.retentionDays ?? 30)"
							:options="PRIVACY_RETENTION_OPTIONS"
							:disabled="state.settings === null || state.saving"
							size="small"
							:aria-label="t('Retention in days')"
							@update:model-value="store.setRetentionDays(Number($event))"
						/>
					</div>
				</section>
			</div>
			<template #footer
				><UiButton @click="settingsOpen = false">{{ t("Close") }}</UiButton></template
			>
		</UiDialog>
	</div>
</template>
