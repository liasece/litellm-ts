<script setup lang="ts">
import { pageTitle } from "../../application/logic/NavigationLogic";
import { t } from "@/features/platform/i18n/Locale";
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { currentPageKey } from "../../application/logic/PageContext";
import { usageSection } from "../logic/UsageSections";
import { isAdminRole, isUsageAdminRole } from "../../identity/logic/UserRoleLogic";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import AdvancedDatePicker from "../../date-range/ui/AdvancedDatePickerComponent.vue";
import type { DateRangeValue } from "../../date-range/support/DateRangeModels";
import { relativeDateOptions, type RelativeDateOption } from "../../date-range/support/DateRangeModels";
import { adjustDateRange, matchingDateOption, relativeDateRange } from "../../date-range/logic/DateRangeLogic";
import type { DailyActivityResponse, EntityOption, UsageDetailView, UsageQuery, UsageView } from "../support/UsageModels";
import { createUsageOverviewStore } from "../stores/UsageOverviewStore";
import { createUsageCatalogStore } from "../stores/UsageCatalogStore";
import { dateRangeLabel } from "../logic/UsageSummaryLogic";
import { activitySeries } from "../logic/UsageSeriesLogic";
import { usageDayRange } from "../logic/UsageEmptyDaysLogic";
import {
	detailActivity,
	emptyUsageMetadata,
	summaryKeyRankings,
	summaryModelRankings,
	summaryProviderRankings,
} from "../logic/UsageOverviewLogic";
import UsageSeriesCard from "./UsageSeriesCardComponent.vue";
import UsageMetrics from "./UsageMetricsCardsComponent.vue";
import UsageTopModels from "./UsageTopModelsComponent.vue";
import UsageProviderSpend from "./UsageProviderSpendComponent.vue";
import UsageTopKeys from "./UsageTopKeysComponent.vue";
import UsageActivity from "./UsageActivityComponent.vue";
import UsageEndpoint from "./UsageEndpointComponent.vue";
import UsageEntity from "./UsageEntityComponent.vue";
import UsageExport from "./UsageExportDialogComponent.vue";
import UsageUpstreamQuota from "./UsageUpstreamQuotaComponent.vue";
import UiAccessDenied from "../../platform/ui/UiAccessDenied.vue";
import "./UsageStyles.css";
import "../styles/UsageAuxiliaryStyles.css";
const auth = useAuthenticationStore(),
	app = useApplicationStore();
const admin = computed(() => isAdminRole(auth.userRole.value));
// 账号视图与后端 isUsageAdmin 同口径；session.user_role 才是原始角色，
// userRole 已经格式化成 "Admin"/"Admin Viewer"，会丢掉 proxy_admin 的区分。
const accountAdmin = computed(() => isUsageAdminRole(auth.state.session?.user_role ?? ""));
/** 默认区间与「最近 7 天」预设完全一致，避免标题写 7 天而实际覆盖 8 个自然日。 */
function defaultDateRange(): DateRangeValue {
	const option = relativeDateOptions.find((item) => item.shortLabel === "7d");
	return option ? relativeDateRange(option) : { from: new Date(), to: new Date() };
}
const date = ref<DateRangeValue>(defaultDateRange());
const view = ref<UsageView>("global"),
	selectedUser = ref<string | null>(admin.value ? null : (auth.state.session?.user_id ?? null));
const modelMode = ref<"groups" | "individual">("groups"),
	exportOpen = ref(false),
	exportData = ref<DailyActivityResponse | null>(null),
	exportLoading = ref(false),
	dateChanging = ref(false);
const overview = createUsageOverviewStore(),
	catalog = createUsageCatalogStore(),
	lists = catalog.state;
/** 同一个组件承载多个页面：分区来自 URL 解析出的页面 id，切页面时组件实例不重建，日期与视图选择都留着。 */
const page = inject(currentPageKey, null);
const section = computed(() => usageSection(page?.value ?? "new_usage"));
const effectiveUser = computed(() => (admin.value ? selectedUser.value : (auth.state.session?.user_id ?? null)));
/**
 * 当前页面的查询：Global 视图下的全局用量，普通用户收敛到自己的 user_id。
 *
 * 做成 computed 是因为展开区的交叉图也要用它当请求上下文，而异步 handler 里可以直接读
 * `query.value`，两处不会各算一份导致日期或主体不一致。
 */
const query = computed<UsageQuery | null>(() => {
	const from = date.value.from,
		to = date.value.to;
	if (!from || !to || !auth.state.session) return null;
	return { entity: "global", from, to, selected: effectiveUser.value ? [effectiveUser.value] : [] };
});
const detailView = computed<UsageDetailView | null>(() => {
	if (view.value !== "global") return null;
	if (section.value === "models") return "models";
	if (section.value === "keys") return "api_keys";
	if (section.value === "endpoints") return "endpoints";
	if (section.value === "accounts") return "upstream_accounts";
	// Cost 页的每日堆叠图与 Model Activity 是同一份数据，先到的人拉一次、后来的人复用缓存。
	if (section.value === "cost") return "models";
	return null;
});
async function loadActiveDetail() {
	if (section.value === "accounts" && !accountAdmin.value) return;
	const active = detailView.value,
		range = query.value;
	if (!range || !active || !overview.state.summary || overview.state.detailLoading[active] || overview.state.details[active]) return;
	// 图与折叠列表共用同一份明细；detail 按花费排序，只取第一页会让免费但用量大的模型
	// 从趋势图里整段消失，所以这里一次把该维度的分页取齐。
	await overview.loadCompleteDetail(range, active);
}
watch(
	() => [date.value.from?.getTime(), date.value.to?.getTime(), effectiveUser.value, auth.state.session, view.value],
	async () => {
		exportData.value = null;
		const range = query.value;
		if (!range || view.value !== "global") {
			overview.reset();
			dateChanging.value = false;
			return;
		}
		await overview.loadSummary(range);
		if (!overview.state.loading) dateChanging.value = false;
		// 日期变化时当前分区的 detail 已被 summary 重置，只有仍停在明细分区才需要补拉第一页。
		await loadActiveDetail();
	},
	{ immediate: true },
);
watch([section, view], async () => {
	if (view.value !== "global") return;
	await loadActiveDetail();
});
watch(
	() => [admin.value, auth.state.session?.user_id],
	() => {
		if (!admin.value && auth.state.session?.user_id) selectedUser.value = auth.state.session.user_id;
	},
	{ immediate: true },
);
void catalog.initialize(admin.value);
onBeforeUnmount(() => {
	overview.reset();
	catalog.dispose();
});
const viewOptions = computed(() => [
	{
		value: "global",
		label: admin.value ? t("Global Usage") : t("Your Usage"),
		description: admin.value ? t("View usage across all resources") : t("View your usage"),
		icon: "GlobalOutlined",
	},
	{
		value: "organization",
		label: admin.value ? t("Organization Usage") : t("Your Organization Usage"),
		description: admin.value ? t("View usage across all organizations") : t("View your organization's usage"),
		icon: "BankOutlined",
	},
	{ value: "team", label: t("Team Usage"), description: t("View usage by team"), icon: "TeamOutlined" },
	...(admin.value
		? [
				{
					value: "customer",
					label: t("Customer Usage"),
					description: t("View usage by customer accounts"),
					icon: "ShoppingCartOutlined",
				},
				{ value: "tag", label: t("Tag Usage"), description: t("View usage grouped by tags"), icon: "TagsOutlined" },
				{ value: "agent", label: t("Agent Usage (A2A)"), description: t("View usage by AI agents"), icon: "RobotOutlined" },
				{ value: "user", label: t("User Usage"), description: t("View usage by individual users"), icon: "UserOutlined" },
			]
		: []),
]);
const entityOptions = computed<Record<string, EntityOption[]>>(() => ({
	organization: app.state.organizations.map((o) => ({ label: o.organization_alias ?? "", value: o.organization_id })),
	team: app.state.teams.map((t) => ({ label: t.team_alias ?? "", value: t.team_id })),
	customer: [],
	tag: [],
	agent: [],
	user: lists.users,
}));
const modelMetrics = computed(() => detailActivity(overview.state.details.models ?? null, app.state.teams, false));
const keyMetrics = computed(() => detailActivity(overview.state.details.api_keys ?? null, app.state.teams, true));
const modelSeries = computed(() => activitySeries(overview.state.details.models ?? null, app.state.teams, false));
const keySeries = computed(() => activitySeries(overview.state.details.api_keys ?? null, app.state.teams, true));
const endpointSeries = computed(() => activitySeries(overview.state.details.endpoints ?? null, app.state.teams, false));
const accountMetrics = computed(() => detailActivity(overview.state.details.upstream_accounts ?? null, app.state.teams, false, true));
const accountSeries = computed(() => activitySeries(overview.state.details.upstream_accounts ?? null, app.state.teams, false, true));
const models = computed(() => summaryModelRankings(overview.state.summary)),
	groups = computed(() => summaryModelRankings(overview.state.summary, true)),
	providers = computed(() => summaryProviderRankings(overview.state.summary)),
	keys = computed(() => summaryKeyRankings(overview.state.summary));
const metadata = computed(() => overview.state.summary?.metadata ?? emptyUsageMetadata());
/** 所选范围里的每一天；缺数据的日子也要在图上占位，所以先补齐再交给图表。 */
const dayRange = computed(() => (date.value.from && date.value.to ? usageDayRange(date.value.from, date.value.to) : ([] as string[])));
/** 用量工作台常用的几档区间；日期选择器仍负责任意自定义区间。 */
const rangePresets = relativeDateOptions;
const activePreset = computed(() => matchingDateOption(date.value, new Date()));
const rangeDayCount = computed(() => dayRange.value.length);
function applyPreset(option: RelativeDateOption): void {
	changeDate(relativeDateRange(option));
}
function widenToThirtyDays(): void {
	const option = relativeDateOptions.find((item) => item.shortLabel === "30d");
	if (option) applyPreset(option);
}
/** 请求失败时不能只留一张全零的指标卡，读者会把它当成“这段时间没有用量”。 */
const usageError = computed(() => overview.state.error ?? overview.state.fullError);
const hasNoUsage = computed(
	() =>
		Boolean(overview.state.summary) &&
		!overview.state.loading &&
		!usageError.value &&
		(metadata.value.total_api_requests ?? 0) === 0 &&
		(metadata.value.total_spend ?? 0) === 0,
);
async function retry(): Promise<void> {
	const range = query.value;
	if (!range || overview.state.loading) return;
	if (!overview.state.error && overview.state.fullError) {
		await openExport();
		return;
	}
	await overview.loadSummary(range);
	await loadActiveDetail();
}
/** 汇总或分模型明细还没回来时，Cost 页的两张堆叠图先显示骨架而不是“没有用量”。 */
/**
 * summary 返回后到详情请求真正挂上 loading 之间还有一帧。把这段交接期也视为 pending，
 * 否则组件会以空数组 + loading=false 先显示“暂无数据”，再换成真实内容。
 */
function detailPending(active: UsageDetailView): boolean {
	return (
		overview.state.loading ||
		Boolean(overview.state.detailLoading[active]) ||
		Boolean(overview.state.summary && !overview.state.details[active] && !overview.state.error)
	);
}
const costSeriesLoading = computed(() => detailPending("models"));
function detailHasMore(active: UsageDetailView): boolean {
	return Boolean(overview.state.details[active]?.metadata.has_more);
}
function detailLoadingMore(active: UsageDetailView): boolean {
	return Boolean(overview.state.detailLoading[active]);
}
async function loadMore(active: UsageDetailView) {
	const detail = overview.state.details[active],
		range = query.value;
	if (!range || !detail?.metadata.has_more) return;
	await overview.loadDetail(range, active, detail.metadata.page + 1, true);
}
async function openExport() {
	const range = query.value;
	if (!range) return;
	exportLoading.value = true;
	try {
		const data = await overview.loadFull(range);
		if (data) {
			exportData.value = data;
			exportOpen.value = true;
		}
	} finally {
		exportLoading.value = false;
	}
}
function changeView(value: unknown) {
	if (typeof value === "string" && viewOptions.value.some((v) => v.value === value)) view.value = value as UsageView;
}
function changeUser(value: unknown) {
	selectedUser.value = typeof value === "string" ? value : null;
}
function changeDate(value: DateRangeValue) {
	// 日期选择器会先发原值、再发一次对齐到当天的值。去重也避免重复点击当前预设后一直停留在加载状态。
	const normalized = adjustDateRange(value);
	if (normalized.from?.getTime() === date.value.from?.getTime() && normalized.to?.getTime() === date.value.to?.getTime()) return;
	dateChanging.value = true;
	date.value = normalized;
}
function icon(value: unknown) {
	return viewOptions.value.find((v) => v.value === value)?.icon || "GlobalOutlined";
}
</script>
<template>
	<div class="usage-page">
		<div class="usage-page-content">
			<header v-if="section !== 'quota'" class="usage-heading">
				<div>
					<h2>
						{{
							view === "global" ? pageTitle(page ?? "new_usage") : viewOptions.find((option) => option.value === view)?.label
						}}
					</h2>
				</div>
				<UiButton
					v-if="view === 'global' && section !== 'accounts'"
					size="small"
					:loading="exportLoading"
					:disabled="exportLoading"
					@click="openExport"
					><template #icon
						><svg fill="none" stroke="currentColor" viewBox="0 0 24 24">
							<path
								stroke-linecap="round"
								stroke-linejoin="round"
								stroke-width="2"
								d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
							/></svg></template
					>{{ t("Export Data") }}</UiButton
				>
			</header>
			<UiAlert v-if="usageError && section !== 'quota'" type="error">
				<template #title>{{ t("Failed to load usage data") }}</template>
				{{ usageError }}
				<template #action
					><UiButton size="small" :loading="overview.state.loading" @click="retry">{{ t("Retry") }}</UiButton></template
				>
			</UiAlert>
			<template v-if="section === 'quota'">
				<UiAccessDenied v-if="!admin" :message="t('Ask your proxy admin for access to upstream account quota')" />
				<UsageUpstreamQuota v-else :enabled="true" />
			</template>
			<template v-else>
				<UiAccessDenied
					v-if="section === 'accounts' && !accountAdmin"
					:message="t('Ask your proxy admin for access to upstream account activity')"
				/>
				<template v-if="section !== 'accounts' || accountAdmin">
					<div class="usage-toolbar">
						<div class="usage-view-select">
							<div class="usage-view-label">
								<h3>{{ t("Usage View") }}</h3>
								<p>{{ t("Select the usage data you want to view") }}</p>
							</div>
							<UiSelect class="usage-view-control" :model-value="view" :options="viewOptions" @update:model-value="changeView"
								><template #value="{ option }"
									><div class="usage-view-value">
										<div>
											<span class="usage-view-value-icon"><UiIcon :name="icon(option.value)" :size="16" /></span>
										</div>
										<span class="usage-view-value-label">{{ option.label }}</span>
									</div></template
								><template #option="{ option }"
									><span class="usage-view-option"
										><UiIcon :name="icon(option.value)" :size="16" /><span
											><b>{{ option.label }}</b
											><small>{{ option.description }}</small></span
										></span
									></template
								></UiSelect
							>
						</div>
						<UiSelect
							v-if="view === 'global' && admin"
							class="usage-user-filter"
							:model-value="selectedUser"
							:options="lists.users"
							:placeholder="t('Select user to filter...')"
							searchable
							clearable
							:filterable="false"
							:loading="lists.usersLoading"
							:empty-text="lists.usersLoading ? '' : t('No users found')"
							@update:model-value="changeUser"
							@search="catalog.searchUsers"
							@popup-scroll="catalog.scrollUsers"
							><template #footer
								><div v-if="lists.usersFetchingMore" class="usage-user-loading"><UiSpinner :size="14" /></div></template
						></UiSelect>
						<div class="usage-toolbar-date">
							<span class="usage-toolbar-date-label">{{ t("Date range") }}</span>
							<div class="usage-range-presets" role="group" :aria-label="t('Quick time range')">
								<button
									v-for="option in rangePresets"
									:key="option.shortLabel"
									type="button"
									:class="{ 'is-active': activePreset === option.shortLabel }"
									:aria-pressed="activePreset === option.shortLabel"
									@click="applyPreset(option)"
								>
									{{ option.label }}
								</button>
							</div>
							<AdvancedDatePicker :value="date" @value-change="changeDate" />
							<span class="usage-toolbar-date-count">{{ t("{count} days", { count: rangeDayCount }) }}</span>
						</div>
					</div>
					<div v-if="view === 'global'">
						<UiAlert v-if="hasNoUsage" type="info" class="usage-empty-range">
							{{ t("No usage was recorded in the selected range.") }}
							<template #action
								><UiButton v-if="rangeDayCount < 30" size="small" @click="widenToThirtyDays">{{
									t("Show last 30 days")
								}}</UiButton></template
							>
						</UiAlert>
						<div class="usage-global-panels">
							<div v-show="section === 'cost'" class="usage-global-cost">
								<UsageMetrics
									class="usage-global-wide"
									:metadata="metadata"
									:total-spend="metadata.total_spend || 0"
									:max-budget="lists.maxBudget"
									:date-range-label="dateRangeLabel(date.from, date.to)"
								/>
								<UiCard class="usage-panel usage-global-half" appearance="tremor">
									<UsageSeriesCard
										:series="modelSeries"
										entity-kind="model"
										:dates="dayRange"
										:loading="costSeriesLoading"
										:is-date-changing="dateChanging"
									/>
								</UiCard>
								<UsageTopModels
									v-model="modelMode"
									class="usage-global-half"
									dimension="spend"
									:groups="groups"
									:individual="models"
									:loading="overview.state.loading"
									:is-date-changing="dateChanging"
								/>
								<UsageTopModels
									v-model="modelMode"
									class="usage-global-half"
									dimension="tokens"
									:show-mode-toggle="false"
									:groups="groups"
									:individual="models"
									:loading="overview.state.loading"
									:is-date-changing="dateChanging"
								/>
								<UiCard class="usage-panel usage-global-half" appearance="tremor"
									><h2>{{ t("Top Virtual Keys") }}</h2>
									<UsageTopKeys :rows="keys"
								/></UiCard>
								<UsageProviderSpend
									class="usage-global-wide"
									:provider-spend="providers"
									:loading="overview.state.loading"
									:is-date-changing="dateChanging"
								/>
							</div>
							<UsageActivity
								v-if="section === 'models'"
								:model-metrics="modelMetrics"
								entity-kind="model"
								:loading="detailPending('models')"
								:has-more="detailHasMore('models')"
								:loading-more="detailLoadingMore('models')"
								:series="modelSeries"
								:dates="dayRange"
								:query="query"
								:allow-accounts="accountAdmin"
								@load-more="loadMore('models')"
							/>
							<UsageActivity
								v-if="section === 'keys'"
								:model-metrics="keyMetrics"
								entity-kind="key"
								:loading="detailPending('api_keys')"
								:has-more="detailHasMore('api_keys')"
								:loading-more="detailLoadingMore('api_keys')"
								:series="keySeries"
								:dates="dayRange"
								:query="query"
								:allow-accounts="accountAdmin"
								@load-more="loadMore('api_keys')"
							/>
							<UsageEndpoint
								v-if="section === 'endpoints'"
								:detail="overview.state.details.endpoints ?? null"
								:series="endpointSeries"
								:dates="dayRange"
								:loading="detailPending('endpoints')"
							/>
							<UsageActivity
								v-if="section === 'accounts'"
								:model-metrics="accountMetrics"
								entity-kind="account"
								:loading="detailPending('upstream_accounts')"
								:has-more="detailHasMore('upstream_accounts')"
								:loading-more="detailLoadingMore('upstream_accounts')"
								:series="accountSeries"
								:dates="dayRange"
								:query="query"
								:allow-accounts="accountAdmin"
								@load-more="loadMore('upstream_accounts')"
							/>
						</div>
					</div>
					<template v-else
						><UsageEntity :key="view" :entity-type="view" :options="entityOptions[view] ?? []" :date-range="date"
					/></template>
				</template>
			</template>
		</div>
		<UsageExport
			v-if="exportData"
			v-model:open="exportOpen"
			entity-type="team"
			:data="exportData"
			:date-range="date"
			:custom-title="t('Export Usage Data')"
		/>
	</div>
</template>
