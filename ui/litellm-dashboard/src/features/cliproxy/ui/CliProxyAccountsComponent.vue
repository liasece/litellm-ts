<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, ref } from "vue";
import UiTable from "../../platform/ui/UiTable.vue";
import { filterRowsByFields } from "../../platform/ui/UiTableFilterLogic";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/ui/UiTableFilterModels";
import type { UiTableColumn, UiTableRow, UiTableSort } from "../../platform/ui/UiTypes";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import UiInputNumber from "../../platform/ui/UiInputNumber.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import ProviderLogoComponent from "../../providers/ui/ProviderLogoComponent.vue";
import type { Account } from "../support/CliProxyModels";
import type { CliProxyStore } from "../stores/CliProxyStore";
import { getProviderBrand } from "../../providers/logic/ProviderBrands";
import CliProxyConfirm from "./CliProxyConfirmComponent.vue";
import CliProxyPasswordInput from "./CliProxyPasswordInputComponent.vue";
import ProviderIdentityComponent from "../../providers/ui/ProviderIdentityComponent.vue";
import { accountIdentity } from "../logic/AccountIdentityLogic";
import { accountHealthBadge } from "../logic/AccountHealthLogic";
import { useRelativeTimeClock } from "../../platform/stores/RelativeTimeClock";
const props = withDefaults(
	defineProps<{
		store: CliProxyStore;
		sources?: readonly string[];
		showCommandKeyForm?: boolean;
		/** 单 Provider 板块内账号表已限定来源，隐藏重复的 Provider 列与筛选。 */
		showProviderColumn?: boolean;
		/** 没有账号时不渲染空表：订阅页按 Provider 分板块，空板块只保留添加入口。 */
		hideTableWhenEmpty?: boolean;
		/** 添加账号的表单：订阅页把它放进侧边窗口，这里允许只渲染账号表。 */
		showAddForms?: boolean;
		/** 账号表：订阅页默认折叠，展开时才挂载表格。 */
		showTable?: boolean;
	}>(),
	{
		sources: undefined,
		showCommandKeyForm: undefined,
		showProviderColumn: true,
		hideTableWhenEmpty: false,
		showAddForms: true,
		showTable: true,
	},
);
const state = props.store.state;
const now = useRelativeTimeClock();
const identity = (account: Account) => accountIdentity(account, state.quotaStates[account.auth_index]?.data?.email);
/** 账号当前状态与卡片共用一套判断，表格与卡片不会给出两种说法。 */
const healthBadge = (account: Account) => accountHealthBadge(account, now.value);
/**
 * 上游不返回账号身份的来源。
 *
 * OpenCode Go 只按 API key 识别订阅，`/usage` 没有邮箱字段；账号表允许登记展示邮箱，
 * 其余来源的邮箱由登录流程或额度响应提供，不在这里改写。
 */
const MANUAL_IDENTITY_SOURCES = new Set(["opencode-go"]);
const editingEmail = ref<string | null>(null);
const emailDraft = ref("");
let emailInput: HTMLInputElement | null = null;
/** UiInput 的根节点是包装层，焦点要落到里面的原生输入框。 */
function bindEmailInput(element: unknown) {
	const root = element instanceof HTMLElement ? element : (element as { $el?: unknown } | null)?.$el;
	emailInput = root instanceof HTMLInputElement ? root : root instanceof HTMLElement ? root.querySelector("input") : null;
}
const canEditEmail = (account: Account) => MANUAL_IDENTITY_SOURCES.has(account.provider.trim().toLowerCase()) && !isTrashed(account);
function beginEmailEdit(account: Account) {
	editingEmail.value = account.auth_index;
	emailDraft.value = account.email?.trim() ?? "";
	void nextTick(() => emailInput?.focus());
}
function cancelEmailEdit() {
	editingEmail.value = null;
	emailDraft.value = "";
}
function submitEmail(account: Account) {
	if (editingEmail.value !== account.auth_index) return;
	editingEmail.value = null;
	const next = emailDraft.value.trim();
	emailDraft.value = "";
	if (next === (account.email?.trim() ?? "")) return;
	void props.store.updateAccount(account, { email: next || null });
}
const allOauthProviders = [
	{
		provider: "codex-device",
		get label() {
			return t("Codex device login");
		},
		primary: true,
		source: "codex",
	},
	{
		provider: "codex",
		get label() {
			return t("Codex browser login");
		},
		source: "codex",
	},
	{
		provider: "claude",
		get label() {
			return t("Claude login");
		},
		source: "claude",
	},
	{
		provider: "antigravity",
		get label() {
			return t("Antigravity login");
		},
		source: "antigravity",
	},
	{
		provider: "kimi",
		get label() {
			return t("Kimi login");
		},
		source: "kimi",
	},
	{
		provider: "xai",
		get label() {
			return t("xAI login");
		},
		source: "xai",
	},
	{
		provider: "deveco",
		get label() {
			return t("DevEco Code login");
		},
		source: "deveco",
	},
];
const oauthProviders = computed(() =>
	props.sources ? allOauthProviders.filter((provider) => props.sources!.includes(provider.source)) : allOauthProviders,
);
const showsCommandCode = computed(() => !props.sources || props.sources.includes("commandcode"));
const visibleAccounts = computed(() =>
	props.sources ? state.accounts.filter((account) => props.sources!.includes(account.provider.trim().toLowerCase())) : state.accounts,
);
const brandFor = (provider: string) => getProviderBrand(provider);
const managedAccount = (account: Account) => state.commandCodeAccounts.find((item) => item.key === account.key);
const isTrashed = (account: Account) => account.trashed === true;
const rateLimitTitle = (account: Account): string => {
	const snapshot = account.rate_limit;
	if (!snapshot) return "";
	return Object.entries(snapshot.headers)
		.map(([key, value]) => key + ": " + value)
		.join("\n");
};
const activeFilters = ref<UiTableActiveFilter[]>([]);
const sort = ref<{ key: string; order: "asc" | "desc" | null }>({ key: "", order: null });
const providerFilter = computed<readonly UiTableFilterField[]>(() => [
	{
		key: "provider",
		label: t("Provider"),
		control: {
			kind: "select",
			searchable: true,
			options: [...new Set(visibleAccounts.value.map((account) => account.provider))].filter(Boolean).map((provider) => ({
				value: provider,
				label: provider,
			})),
		},
	},
]);
const accountFilter: readonly UiTableFilterField[] = [
	{
		key: "account",
		get label() {
			return t("Account");
		},
		control: {
			kind: "text",
			get placeholder() {
				return t("Filter by account email or label");
			},
		},
	},
];
const enabledFilter: readonly UiTableFilterField[] = [
	{
		key: "enabled",
		get label() {
			return t("Enabled");
		},
		control: {
			kind: "select",
			options: [
				{
					value: "Enabled",
					get label() {
						return t("Enabled");
					},
				},
				{
					value: "Disabled",
					get label() {
						return t("Disabled");
					},
				},
			],
		},
	},
];
const columns = computed<readonly UiTableColumn[]>(() => {
	const providerColumn: UiTableColumn[] = props.showProviderColumn
		? [{ key: "provider", label: t("Provider"), width: 160, sortable: true, filters: providerFilter.value }]
		: [];
	return [
		...providerColumn,
		{ key: "account", label: t("Account"), width: 320, sortable: true, filters: accountFilter },
		{ key: "enabled", label: t("Enabled"), width: 100, filters: enabledFilter },
		{ key: "status", label: t("Status"), width: 180, sortable: true },
		{ key: "weight", label: t("Weight"), width: 110, sortable: true, initialSortOrder: "desc" },
		{ key: "actions", label: t("Action"), width: 220, sticky: "right" },
	];
});
function accountValue(account: Account, key: string): string | number {
	if (key === "account") return identity(account) ?? "";
	if (key === "enabled") return account.disabled ? "Disabled" : "Enabled";
	if (key === "weight") return account.weight ?? 0;
	if (key === "status") {
		const badge = healthBadge(account);
		if (badge) return `${badge.label} ${badge.detail}`;
		return account.rate_limit?.limited ? "Rate limited" : "";
	}
	if (key === "rate_limit") return account.rate_limit?.limited ? "Rate limited" : "";
	return account.provider ?? "";
}
const filteredAccounts = computed(() =>
	filterRowsByFields(visibleAccounts.value, activeFilters.value, (row, key) => accountValue(row as Account, key)),
);
const sortedAccounts = computed(() => {
	if (!sort.value.order) return filteredAccounts.value;
	const direction = sort.value.order === "asc" ? 1 : -1;
	return [...filteredAccounts.value].sort((a, b) => {
		const left = accountValue(a as Account, sort.value.key);
		const right = accountValue(b as Account, sort.value.key);
		if (typeof left === "number" && typeof right === "number") return (left - right) * direction;
		return String(left).localeCompare(String(right), undefined, { numeric: true }) * direction;
	});
});
const emptyText = computed(() => (activeFilters.value.length ? t("No accounts match the current filters") : t("No data")));
const tableVisible = computed(() => !props.hideTableWhenEmpty || visibleAccounts.value.length > 0);
function changeSort(next: UiTableSort): void {
	sort.value = { key: next.order ? next.key : "", order: next.order };
}
function accountRow(row: UiTableRow): Account {
	return row as unknown as Account;
}
function applyAccountFilters(entries: readonly UiTableActiveFilter[]): void {
	const next = activeFilters.value.filter((filter) => !entries.some((entry) => entry.key === filter.key));
	for (const entry of entries) {
		if (entry.value.trim()) next.push({ ...entry, value: entry.value.trim(), text: entry.text || entry.value.trim() });
	}
	activeFilters.value = next;
}
function removeAccountFilter(key: string): void {
	activeFilters.value = activeFilters.value.filter((filter) => filter.key !== key);
}
function clearAccountFilters(): void {
	activeFilters.value = [];
}
function saveWeight(account: Account, event: FocusEvent) {
	const raw = (event.target as HTMLInputElement).value;
	void props.store.updateAccount(account, { weight: raw === "" ? null : Number(raw) });
}
/** auth 文件里的 status 是自由文本（active / expired / ...），按含义着色，未知值用提示色。 */
function edit(account: Account) {
	const managed = managedAccount(account);
	if (managed) props.store.editCommandCodeAccount(managed);
}
</script>
<template>
	<div class="cp-stack cp-gap-8 cp-account-content">
		<UiCard
			v-if="showAddForms && oauthProviders.length"
			appearance="antd"
			size="small"
			:title="t('Add OAuth account')"
			class="cp-card cp-card-small"
			><div class="cp-inline cp-wrap cp-gap-8">
				<UiButton
					v-for="provider in oauthProviders"
					:key="provider.provider"
					:variant="provider.primary ? 'primary' : 'default'"
					@click="store.startOAuth(provider.provider)"
				>
					<template #icon>
						<ProviderLogoComponent
							:provider="brandFor(provider.provider).label"
							:logo="brandFor(provider.provider).logo"
							alt=""
							image-class="provider-identity-logo"
							fallback-class="provider-identity-logo"
						/>
					</template>
					{{ provider.label }}
				</UiButton>
			</div>
			<p class="cp-secondary cp-mt-12 cp-no-margin-bottom">
				{{
					t(
						"Device login is recommended for a remote deployment. Browser callback flows may require submitting a value requested in the session output.",
					)
				}}
			</p></UiCard
		>
		<UiCard
			v-if="showAddForms && showsCommandCode && showCommandKeyForm !== false"
			appearance="antd"
			size="small"
			class="cp-card cp-card-small"
		>
			<template #title>
				<span class="cp-card-title-with-logo">
					<ProviderLogoComponent
						:provider="brandFor('commandcode').label"
						:logo="brandFor('commandcode').logo"
						alt=""
						image-class="provider-identity-logo"
						fallback-class="provider-identity-logo"
					/>
					{{ t("Add CommandCode account") }}
				</span>
			</template>
			<div class="cp-inline cp-wrap cp-gap-8">
				<UiInput
					v-model="state.commandCodeLabel"
					:placeholder="t('Label (optional)')"
					class="cp-commandcode-label"
				/><CliProxyPasswordInput
					v-model="state.commandCodeKey"
					:placeholder="t('CommandCode API key')"
					class="cp-commandcode-key"
				/><UiButton
					variant="primary"
					:loading="state.busy === 'add commandcode account'"
					:disabled="state.commandCodeKey.trim().length === 0 || state.busy !== null"
					@click="store.addCommandCodeAccount"
					>{{ t("Add") }}</UiButton
				>
			</div>
			<p class="cp-secondary cp-mt-12 cp-no-margin-bottom">
				{{ t("Stored in the LiteLLM config and synced to the subscription account table. Use Edit to rotate the key.") }}
			</p></UiCard
		>
		<UiTable
			v-if="showTable && tableVisible"
			:columns="columns"
			:rows="sortedAccounts"
			row-key="auth_index"
			:loading="state.loading"
			:loading-text="t('🚅 Loading accounts...')"
			fixed-layout
			mobile-cards
			manual-sort
			:sort-by="sort.order ? sort.key : undefined"
			:sort-order="sort.order ?? 'asc'"
			:active-filters="activeFilters"
			:empty-text="emptyText"
			@sort="changeSort"
			@filter-change="applyAccountFilters"
			@remove-filter="removeAccountFilter"
			@clear-filters="clearAccountFilters"
		>
			<template #row="{ row }">
				<tr v-for="account in [accountRow(row)]" :key="account.auth_index" class="ui-table__row">
					<td v-if="showProviderColumn" :data-label="t('Provider')">
						<ProviderIdentityComponent :provider="account.provider" />
					</td>
					<td
						:data-label="t('Account')"
						:title="identity(account) ?? undefined"
						:class="{ 'ui-table__cell--empty': !identity(account) && editingEmail !== account.auth_index }"
					>
						<UiInput
							v-if="editingEmail === account.auth_index"
							:ref="bindEmailInput"
							v-model="emailDraft"
							type="email"
							autocomplete="off"
							:aria-label="t('Account email')"
							:placeholder="t('Account email')"
							@keydown.enter.prevent="submitEmail(account)"
							@keydown.esc.prevent="cancelEmailEdit"
							@blur="submitEmail(account)"
						/>
						<div v-else class="cp-inline cp-gap-8">
							<span class="cp-account-identity-text">{{ identity(account) ?? account.label ?? "—" }}</span>
							<UiTag v-if="isTrashed(account)" color="orange">{{ t("trashed") }}</UiTag>
							<UiButton
								v-if="canEditEmail(account)"
								size="small"
								:aria-label="t('Edit account email')"
								:title="t('Set the email shown for this account')"
								@click="beginEmailEdit(account)"
								><template #icon><UiIcon name="EditOutlined" /></template
							></UiButton>
						</div>
					</td>
					<td
						:data-label="t('Status')"
						:class="{ 'ui-table__cell--empty': !healthBadge(account) && !account.rate_limit?.limited }"
						:title="[healthBadge(account)?.hint, rateLimitTitle(account)].filter(Boolean).join('\n')"
					>
						<div v-if="healthBadge(account)" class="cp-account-status">
							<UiTag :color="account.disabled || healthBadge(account)?.tone === 'danger' ? 'red' : 'orange'">{{
								healthBadge(account)?.label
							}}</UiTag>
							<span class="cp-secondary cp-xs">{{ healthBadge(account)?.detail }}</span>
						</div>
						<UiTag v-else-if="account.rate_limit?.limited" color="orange">{{ t("rate limited") }}</UiTag>
						<span v-else>—</span>
					</td>
					<td :data-label="t('Enabled')">
						<UiSwitch
							:model-value="!account.disabled"
							:disabled="isTrashed(account)"
							:label="t('Enable') + ' ' + (identity(account) ?? account.key)"
							@update:model-value="store.updateAccount(account, { disabled: !$event })"
						/>
					</td>
					<td :data-label="t('Weight')">
						<UiInputNumber
							:min="0"
							:max="1000000"
							:model-value="account.weight"
							:placeholder="t('default')"
							:disabled="isTrashed(account)"
							class="cp-weight-input"
							@blur="saveWeight(account, $event)"
						/>
					</td>
					<td class="ui-table__cell--sticky-right" :data-label="t('Action')">
						<div class="cp-inline cp-gap-8">
							<template v-if="isTrashed(account)">
								<CliProxyConfirm
									:title="t('Restore this account?')"
									:description="t('The account will become active again.')"
									@confirm="store.removeAccount(account)"
									><UiButton size="small"
										><template #icon><UiIcon name="RollbackOutlined" /></template>{{ t("Restore") }}</UiButton
									></CliProxyConfirm
								><CliProxyConfirm
									:title="t('Delete this account permanently?')"
									:description="
										t(
											'Its row is removed from the database and cannot be restored; its CommandCode entry or saved key is removed too.',
										)
									"
									@confirm="store.purgeAccount(account)"
									><UiButton size="small" danger>{{ t("Delete") }}</UiButton></CliProxyConfirm
								>
							</template>
							<template v-else-if="managedAccount(account)">
								<UiButton size="small" @click="edit(account)">{{ t("Edit") }}</UiButton
								><CliProxyConfirm
									:title="t('Delete this CommandCode account?')"
									:description="
										t('It will be removed from the LiteLLM config and its subscription account will be trashed.')
									"
									@confirm="store.removeAccount(account)"
									><UiButton size="small" danger>{{ t("Delete") }}</UiButton></CliProxyConfirm
								>
							</template>
							<CliProxyConfirm
								v-else
								:title="t('Move this account to trash?')"
								:description="t('The account is kept in the trash and can be restored.')"
								@confirm="store.removeAccount(account)"
								><UiButton size="small" danger>{{ t("Trash") }}</UiButton></CliProxyConfirm
							>
						</div>
					</td>
				</tr>
			</template>
		</UiTable>
	</div>
</template>
