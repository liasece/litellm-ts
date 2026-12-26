<script setup lang="ts">
import { preferredScrollBehavior } from "@/features/platform/logic/Viewport";
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { getServerRootPath } from "../../platform/support/ApiEnvironmentSupport";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import ProviderLogoComponent from "../../providers/ui/ProviderLogoComponent.vue";
import { getProviderLogoAndName } from "../../providers/logic/ProviderIdentityLogic";
import { createCliProxyStore } from "../../cliproxy/stores/CliProxyStore";
import type { Account } from "../../cliproxy/support/CliProxyModels";
import type { LogEntry } from "../../logs/support/LogsModels";
import type { ActiveRequestsTarget } from "../../cliproxy/logic/ActiveRequestLogic";
import { currentUiBase, requestLogHref } from "../../logs/logic/LogNavigationLogic";
import SubscriptionAccountAddDrawer from "./SubscriptionAccountAddDrawerComponent.vue";
import CliProxyAccounts from "../../cliproxy/ui/CliProxyAccountsComponent.vue";
import CliProxyDialogs from "../../cliproxy/ui/CliProxyDialogsComponent.vue";
import CliProxyQuotaCard from "../../cliproxy/ui/CliProxyQuotaCardComponent.vue";
import CliProxyActiveRequestsDrawer from "../../cliproxy/ui/CliProxyActiveRequestsDrawerComponent.vue";
import "../../cliproxy/ui/CliProxyStyles.css";
import {
	SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES,
	SUBSCRIPTION_PROVIDER_SLUGS,
	providerSlugFromValue,
	subscriptionProviderConsoleUrl,
	subscriptionProviderPricingUrl,
} from "../logic/SubscriptionProviderLogic";

const route = useRoute(),
	router = useRouter(),
	store = createCliProxyStore("subscriptions"),
	state = store.state;
const providers = SUBSCRIPTION_PROVIDER_SLUGS.map((slug) => {
	const identity = getProviderLogoAndName(slug);
	return {
		value: slug,
		get label() {
			const name = identity.displayName;
			return name.endsWith(" Subscription")
				? t("{provider} Subscription", { provider: name.slice(0, -" Subscription".length) })
				: name;
		},
		logo: identity.logo,
		source: SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES[slug] ?? "",
		consoleUrl: subscriptionProviderConsoleUrl(slug),
		pricingUrl: subscriptionProviderPricingUrl(slug),
	};
});
const accountsBySource = computed(() => {
	const grouped: Record<string, Account[]> = {};
	for (const provider of providers) grouped[provider.source] = [];
	for (const account of state.accounts) {
		const source = account.provider.trim().toLowerCase();
		if (Object.hasOwn(grouped, source)) grouped[source].push(account);
	}
	return grouped;
});
const accountsFor = (source: string): Account[] => accountsBySource.value[source] ?? [];
const activeAccountsFor = (source: string): Account[] => accountsFor(source).filter((account) => !account.trashed);
const accountSummary = (source: string): string => {
	const count = activeAccountsFor(source).length;
	return count === 1 ? t("1 active account") : t("{count} active accounts", { count });
};
const quotaRefreshing = (source: string): boolean =>
	activeAccountsFor(source).some((account) => state.quotaStates[account.auth_index]?.status === "loading");
function refreshQuota(source: string) {
	void Promise.all(activeAccountsFor(source).map((account) => store.loadQuota(account)));
}
/**
 * 在途请求的侧边窗口整页只有一个，卡片只负责告诉页面「哪个账号被点开了」。
 * 窗口里的行点开后跳到日志页的详情抽屉：窗口和卡片都放不下完整报文。
 */
const requestsTarget = ref<ActiveRequestsTarget | null>(null);
function openRequest(log: LogEntry) {
	requestsTarget.value = null;
	void router.push(requestLogHref(log.request_id, currentUiBase()));
}
const sectionId = (slug: string) => "subscription-provider-" + slug;
const bodyId = (slug: string) => "subscription-provider-body-" + slug;
const accountsId = (slug: string) => "subscription-provider-accounts-" + slug;
/**
 * 添加账号的表单放进侧边窗口：Provider 头部只留一个 Add account 按钮，
 * 页面默认状态不再被登录按钮、说明文字和密钥输入框占满。
 */
const addTarget = ref<(typeof providers)[number] | null>(null);
function openAdd(provider: (typeof providers)[number]) {
	addTarget.value = provider;
}
function closeAdd() {
	addTarget.value = null;
}
/**
 * 账号表默认折叠：一个 Provider 可能有十几个账号，展开后是整张表，
 * 默认收起后页面主体只剩额度卡片。展开状态按 Provider 记，不落盘。
 */
const expandedAccounts = reactive(new Set<string>());
const showsAccounts = (slug: string) => expandedAccounts.has(slug);
function toggleAccounts(slug: string) {
	if (expandedAccounts.has(slug)) expandedAccounts.delete(slug);
	else expandedAccounts.add(slug);
}
/**
 * 新账号出现后自动关掉添加窗口：登录成功或密钥写好后，用户接下来要看的是新卡片。
 * 数量减少（删号、回收）不算，避免在回收站里操作时窗口自己关掉。
 */
watch(
	() => providers.map((provider) => accountsFor(provider.source).length),
	(counts, previous) => {
		const target = addTarget.value;
		if (!target || !previous) return;
		const index = providers.findIndex((provider) => provider.value === target.value);
		if (index >= 0 && counts[index] > previous[index]) addTarget.value = null;
	},
);
/**
 * 手机端把每个 Provider 板块折起来：头部保留名称、账号数与额度刷新入口，
 * 详情（账号表、额度卡、添加入口）展开后可操作。桌面端 CSS 不隐藏内容，
 * 因此折叠状态只影响 ≤640px。
 */
const expandedProviders = reactive(new Set<string>());
const isExpanded = (slug: string) => expandedProviders.has(slug);
function toggleProvider(slug: string) {
	if (expandedProviders.has(slug)) expandedProviders.delete(slug);
	else expandedProviders.add(slug);
}
let expansionInitialized = false;
/** 模型页通过 ?provider= 深链到某个 Provider 板块，列表本身始终展示全部 Provider。 */
const targetProvider = computed(() => {
	const value = route.query.provider;
	const slug = providerSlugFromValue(Array.isArray(value) ? value[0] : value);
	return providers.some((provider) => provider.value === slug) ? slug : "";
});
watch(
	[() => state.loading, () => state.accounts.length, targetProvider],
	() => {
		if (state.loading) return;
		if (targetProvider.value) expandedProviders.add(targetProvider.value);
		if (expansionInitialized) return;
		expansionInitialized = true;
		const firstWithAccounts = providers.find((provider) => activeAccountsFor(provider.source).length > 0);
		if (firstWithAccounts) expandedProviders.add(firstWithAccounts.value);
	},
	{ immediate: true },
);
function jumpToProvider(value: unknown) {
	if (typeof value !== "string") return;
	if (value === targetProvider.value) {
		expandedProviders.add(value);
		revealTargetProvider();
	} else void router.replace({ query: { ...route.query, provider: value } });
}
function revealTargetProvider() {
	const slug = targetProvider.value;
	if (state.loading || !slug) return;
	void nextTick(() =>
		document.getElementById(sectionId(slug))?.scrollIntoView({
			behavior: preferredScrollBehavior(),
			block: "start",
		}),
	);
}
watch([() => state.loading, targetProvider], revealTargetProvider);
onMounted(store.start);
onMounted(revealTargetProvider);
onBeforeUnmount(store.dispose);
</script>
<template>
	<div v-if="state.loading" class="cp-loading"><UiSpinner :size="32" /></div>
	<div v-else class="ui-page-stack cliproxy-page subscriptions-page">
		<UiPageHeader :title="t('Subscriptions')">
			<template #description>
				{{
					t(
						"First-party subscription accounts for Codex, Claude, Kimi, Antigravity, xAI, CommandCode, OpenCode Go, DevEco Code and OpenKodo. Model deployments use these accounts; API keys and base URLs stay out of the model configuration.",
					)
				}}
			</template>
			<template #actions>
				<UiSelect
					class="subscription-provider-jump"
					:model-value="targetProvider || null"
					:placeholder="t('Jump to provider')"
					:aria-label="t('Jump to provider')"
					:options="providers.map((provider) => ({ value: provider.value, label: provider.label }))"
					searchable
					@update:model-value="jumpToProvider"
				/>
				<a class="subscription-runtime-link" :href="getServerRootPath().replace(/\/+$/, '') + '/ui/subscriptions/runtime'">{{
					t("Manage runtime")
				}}</a>
			</template>
		</UiPageHeader>
		<UiAlert v-if="state.status?.last_error" type="warning" :title="state.status.last_error" />
		<div class="subscription-provider-list">
			<section
				v-for="provider in providers"
				:id="sectionId(provider.value)"
				:key="provider.value"
				class="subscription-provider"
				:class="{ 'subscription-provider--target': provider.value === targetProvider }"
				:data-subscription-provider="provider.value"
			>
				<div class="subscription-provider-heading">
					<button
						v-if="accountsFor(provider.source).length"
						type="button"
						class="subscription-provider-toggle"
						:aria-expanded="isExpanded(provider.value)"
						:aria-controls="bodyId(provider.value)"
						:aria-label="(isExpanded(provider.value) ? t('Collapse') + ' ' : t('Expand') + ' ') + provider.label"
						@click="toggleProvider(provider.value)"
					>
						<UiIcon :name="isExpanded(provider.value) ? 'DownOutlined' : 'RightOutlined'" :size="14" />
					</button>
					<div class="cp-inline cp-gap-8 cp-min-width subscription-provider-identity">
						<ProviderLogoComponent
							:provider="provider.label"
							:logo="provider.logo"
							alt=""
							image-class="provider-identity-logo"
							fallback-class="provider-identity-logo"
						/>
						<div class="subscription-provider-title">
							<div class="subscription-provider-title-line">
								<h2>{{ provider.label }}</h2>
								<a
									v-if="provider.consoleUrl"
									class="subscription-provider-link"
									:href="provider.consoleUrl"
									target="_blank"
									rel="noopener noreferrer"
									:aria-label="t('Open the {provider} console (opens in a new tab)', { provider: provider.label })"
								>
									{{ t("Console") }}
									<UiIcon name="ExportOutlined" :size="12" />
								</a>
								<a
									v-if="provider.pricingUrl"
									class="subscription-provider-link"
									:href="provider.pricingUrl"
									target="_blank"
									rel="noopener noreferrer"
									:aria-label="
										t('Open the {provider} plans, pricing and usage limits (opens in a new tab)', {
											provider: provider.label,
										})
									"
								>
									{{ t("Pricing") }}
									<UiIcon name="ExportOutlined" :size="12" />
								</a>
							</div>
							<span v-if="state.status" class="cp-secondary cp-xs">{{ accountSummary(provider.source) }}</span>
						</div>
					</div>
					<div class="subscription-provider-actions">
						<UiButton
							size="small"
							:aria-label="t('Add') + ' ' + provider.label + ' ' + t('account')"
							@click="openAdd(provider)"
							>{{ t("Add account") }}</UiButton
						>
						<UiButton
							v-if="activeAccountsFor(provider.source).length"
							size="small"
							:loading="quotaRefreshing(provider.source)"
							@click="refreshQuota(provider.source)"
							>{{ t("Refresh quota") }}</UiButton
						>
					</div>
				</div>
				<div
					:id="bodyId(provider.value)"
					class="subscription-provider-body"
					:class="{ 'subscription-provider-body--collapsed': !isExpanded(provider.value) }"
				>
					<div v-if="accountsFor(provider.source).length" class="subscription-provider-accounts">
						<UiButton
							size="small"
							:aria-expanded="showsAccounts(provider.value)"
							:aria-controls="accountsId(provider.value)"
							@click="toggleAccounts(provider.value)"
						>
							<template #icon
								><UiIcon :name="showsAccounts(provider.value) ? 'DownOutlined' : 'RightOutlined'" :size="12"
							/></template>
							{{ t("Accounts (") }}{{ accountsFor(provider.source).length }})
						</UiButton>
						<div
							v-if="showsAccounts(provider.value)"
							:id="accountsId(provider.value)"
							class="subscription-provider-accounts-body"
						>
							<CliProxyAccounts
								:store="store"
								:sources="[provider.source]"
								:show-add-forms="false"
								:show-provider-column="false"
								:hide-table-when-empty="true"
							/>
						</div>
					</div>
					<div v-if="activeAccountsFor(provider.source).length" class="subscription-provider-quota">
						<div class="cp-quota-toolbar">
							<div>
								<strong>{{ t("Quota") }}</strong>
								<span class="cp-secondary cp-xs cp-block subscription-provider-quota-description">{{
									t("Plan and remaining usage for this subscription's managed accounts.")
								}}</span>
							</div>
						</div>
						<div class="cp-quota-grid">
							<CliProxyQuotaCard
								v-for="account in activeAccountsFor(provider.source)"
								:key="account.auth_index"
								:account="account"
								:quota-state="state.quotaStates[account.auth_index] ?? { status: 'idle' }"
								:active-count="store.activeCounts.value.get(account.auth_index) ?? 0"
								@refresh="store.loadQuota(account)"
								@open-requests="requestsTarget = $event"
							/>
						</div>
					</div>
				</div>
			</section>
		</div>
		<SubscriptionAccountAddDrawer :store="store" :provider="addTarget" @close="closeAdd" />
		<CliProxyActiveRequestsDrawer
			:target="requestsTarget"
			:requests="state.activeRequests"
			@close="requestsTarget = null"
			@select="openRequest"
		/>
		<CliProxyDialogs :store="store" />
	</div>
</template>
<style scoped>
.subscriptions-page :deep(.subscription-provider-jump) {
	width: min(200px, 100%);
}
.subscription-provider-list {
	display: flex;
	flex-direction: column;
	gap: 12px;
}
.subscription-provider {
	padding: 16px;
	border: 1px solid var(--ui-border-subtle);
	border-radius: var(--ui-panel-radius);
	box-shadow: var(--ui-card-shadow);
	background: #fff;
	scroll-margin-top: 16px;
}
.subscription-provider--target {
	border-color: var(--ui-primary);
	box-shadow: var(--ui-focus-ring);
}
.subscription-provider-heading {
	display: flex;
	align-items: center;
	justify-content: space-between;
	flex-wrap: wrap;
	gap: 12px;
}
.subscription-provider-body:not(:empty) {
	margin-top: 14px;
}
.subscription-provider-identity {
	flex: 1 1 auto;
}
.subscription-provider-actions {
	display: flex;
	flex-wrap: wrap;
	align-items: center;
	justify-content: flex-end;
	gap: 8px;
	flex: none;
}
.subscription-provider-toggle {
	display: none;
}
.subscription-provider-title {
	min-width: 0;
}
.subscription-provider-title-line {
	display: flex;
	flex-wrap: wrap;
	align-items: baseline;
	gap: 8px;
}
.subscription-provider-title h2 {
	margin: 0;
	font-size: 16px;
	line-height: 24px;
	font-weight: 600;
	overflow-wrap: anywhere;
}
.subscription-provider-link {
	display: inline-flex;
	align-items: center;
	gap: 4px;
	flex: none;
	font-size: 12px;
	line-height: 16px;
	color: var(--ui-primary);
	white-space: nowrap;
}
.subscription-provider-link:hover {
	color: var(--ui-primary-hover);
	text-decoration: underline;
}
.subscription-provider-link:focus-visible {
	outline: 2px solid var(--ui-primary);
	outline-offset: 2px;
	border-radius: 2px;
}
.subscription-provider-accounts {
	margin-bottom: 10px;
}
.subscription-provider-accounts-body {
	margin-top: 8px;
}
.subscription-provider-quota {
	margin-top: 0;
}
@media (max-width: 640px) {
	.subscription-provider {
		padding: 12px;
	}
	.subscription-provider-toggle {
		display: inline-flex;
		width: 40px;
		height: 40px;
		margin: -8px 0 -8px -8px;
		align-items: center;
		justify-content: center;
		flex: none;
		border: 0;
		border-radius: 6px;
		background: transparent;
		color: rgba(0, 0, 0, 0.65);
		cursor: pointer;
	}
	.subscription-provider-toggle:hover {
		background: rgba(0, 0, 0, 0.04);
	}
	.subscription-provider-actions {
		margin-inline-start: auto;
	}
	.subscription-provider-body--collapsed {
		display: none;
	}
	.subscription-provider-quota-description {
		display: none;
	}
	.subscription-runtime-link {
		display: inline-flex;
		min-height: 40px;
		align-items: center;
	}
	.subscription-provider-accounts {
		margin-bottom: 12px;
	}
}
</style>
