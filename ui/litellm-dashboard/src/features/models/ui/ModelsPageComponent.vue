<script setup lang="ts">
import { pageTitle } from "../../application/logic/NavigationLogic";
import { t } from "@/features/platform/i18n/Locale";
import { computed, inject, provide, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import UiAccessDenied from "../../platform/ui/UiAccessDenied.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiHeroIcon from "../../platform/ui/UiHeroIcon.vue";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { currentPageKey } from "../../application/logic/PageContext";
import { dashboardHref } from "../../application/logic/NavigationLogic";
import ModelList from "./ModelListComponent.vue";
import ModelAdd from "./ModelAddComponent.vue";
import ModelCredentials from "./ModelCredentialsComponent.vue";
import ModelRetrySettings from "./ModelRetrySettingsComponent.vue";
import ModelAliases from "./ModelAliasesComponent.vue";
import ModelCodexApi from "./ModelCodexApiComponent.vue";
import ModelPriceData from "./ModelPriceDataComponent.vue";
import ModelActionsDialog from "./ModelActionsDialogComponent.vue";
import ModelAliasConvertDialog from "./ModelAliasConvertDialogComponent.vue";
import ModelDetailsDrawer from "./ModelDetailsDrawerComponent.vue";
import type { DisplayProxyModel } from "../support/ModelModels";
import { createModelCatalogData } from "../data/ModelCatalogData";
import { modelsApi } from "../data/ModelsData";
import { isProxyAdminRole } from "../../identity/logic/UserRoleLogic";
import { modelCooldownKey, useModelCooldowns } from "../stores/ModelCooldownStore";
import { createModelsStore } from "../stores/ModelsStore";
import { createModelHealthStore } from "../stores/ModelHealthStore";
import { modelManagementSection, modelSectionFromLegacyTab, pageByModelSection } from "../logic/ModelManagementSections";
import { getServerRootPath } from "../../platform/support/ApiEnvironmentSupport";
import { subscriptionAccountsHref } from "../../subscriptions/logic/SubscriptionProviderLogic";
import "./ModelsStyles.css";
import "./ModelFormsStyles.css";
import "./ModelDetailsStyles.css";
import "./ModelOperationsStyles.css";
const auth = useAuthenticationStore(),
	route = useRoute(),
	router = useRouter(),
	resources = createModelCatalogData(),
	catalog = resources.catalog,
	store = createModelsStore(),
	health = createModelHealthStore();
const mounted = ref(false),
	ready = ref(false),
	routerFailed = ref(false),
	retry = ref(0),
	editorReady = ref(false),
	drawerCatalog = ref<"details" | "editor" | null>(null),
	lastRefreshed = ref(""),
	selected = ref<string | null>(null),
	action = ref<"fallback" | "override" | "settings" | "delete" | null>(null),
	actionModel = ref<DisplayProxyModel | null>(null),
	convertModel = ref<DisplayProxyModel | null>(null),
	addOpen = ref(false);
let disposed = false;
const role = computed(() => auth.userRole.value),
	userId = computed(() => auth.state.session?.user_id ?? ""),
	premium = computed(() => Boolean(auth.state.session?.premium_user));
const admin = computed(() => ["Admin", "Admin Viewer", "proxy_admin", "proxy_admin_viewer", "org_admin"].includes(role.value));
const uiBase = computed(() => {
	const root = getServerRootPath().replace(/\/+$/, "");
	return (root === "/" ? "" : root) + "/ui";
});
const subscriptionsHref = computed(() => subscriptionAccountsHref(uiBase.value));
const teamAdmin = computed(() =>
	catalog.teams.some((team) => team.members_with_roles?.some((member) => member.user_id === userId.value && member.role === "admin")),
);
const addAllowed = computed(
	() =>
		["Admin", "proxy_admin"].includes(role.value) ||
		(teamAdmin.value &&
			!(
				["Internal User", "Internal Viewer"].includes(role.value) &&
				catalog.uiSettings.disable_model_add_for_internal_users === true
			)),
);
/** 同一个组件承载多个页面，分区来自 URL 解析出的页面 id；切页面不会重建组件，数据与筛选都还在。 */
const page = inject(currentPageKey, null);
const section = computed(() => modelManagementSection(page?.value ?? "models"));
const title = computed(() => (section.value === "models" && !admin.value ? t("Your Models") : pageTitle(page?.value ?? "models")));
const subtitle = computed(() =>
	section.value === "models"
		? admin.value
			? t("Add and manage models for the proxy")
			: t("Add models for teams you are an admin for.")
		: "",
);
/** 管理页只对管理员开放；Admin Viewer 与 All Models 一致地显示无权访问，而不是给出空白页面。 */
const denied = computed(() => role.value === "Admin Viewer" || (section.value !== "models" && !admin.value));
const canClearCooldown = computed(() => !denied.value && isProxyAdminRole(auth.state.session?.user_role ?? ""));
const showRouteCooldowns = computed(
	() =>
		canClearCooldown.value &&
		(section.value === "aliases" ||
			(section.value === "models" &&
				store.state.rows.some(({ model_info }) => model_info.fallbacks?.length || model_info.override_model_name))),
);
provide(
	modelCooldownKey,
	useModelCooldowns(canClearCooldown, showRouteCooldowns, async () => {
		if (!disposed && section.value === "models") await store.load({ background: !store.state.loading });
	}),
);
const modelGroups = computed(() => [...new Set(store.state.rows.map((model) => model.model_name))].sort());
function actions(mode: typeof action.value, model: DisplayProxyModel | null = null) {
	actionModel.value = model;
	action.value = mode;
}
async function refresh() {
	await store.load();
	if (!store.state.error) lastRefreshed.value = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}
/**
 * 转换已经把模型换成别名，列表要重取部署；别名表也同步成刚保存的整张表，
 * 免得「Model Group Alias」页面还显示转换前的旧内容。
 */
function converted(aliases: Record<string, unknown>) {
	catalog.router = { ...catalog.router, model_group_alias: aliases };
	void refresh();
}
/** 别名页保存后同步父级 catalog，避免切换分区后组件重建读到旧副本。 */
function aliasesChanged(aliases: Record<string, unknown>) {
	catalog.router = { ...catalog.router, model_group_alias: aliases };
}
async function credentials() {
	try {
		const next = await modelsApi.fetchCredentials();
		if (!disposed) catalog.credentials = next;
	} catch (error) {
		if (!disposed && !(error instanceof DOMException && error.name === "AbortError")) store.state.error = String(error);
	}
}
/** 列表里的凭据链接跳到凭据页面；非管理员原本也切不过去，这里直接忽略。 */
function credential() {
	if (admin.value) void router.push(dashboardHref("models-credentials", uiBase.value));
}
function pricesReloaded() {
	if (initialRows) void refresh();
}
function created() {
	addOpen.value = false;
	void refresh();
}
watch(
	() => (section.value === "models" && !denied.value ? store.state.rows.map((model) => model.model_info.id ?? "").join("|") : ""),
	(ids) => {
		if (!ids) return;
		health.initialize(store.state.rows.map((model) => model.model_info.id ?? ""));
		void health.hydrate();
	},
);
/**
 * 部署分页只在 All Models 可见时轮询：页面组件切分区不会重建，但别名分区只需轻量的路由冷却快照；
 * 首次列表加载完成后再启动，避免空列表先发一次重复请求。
 */
watch(
	[ready, section, denied],
	([loaded, current, accessDenied]) => {
		if (loaded && !accessDenied && current === "models") store.startAutoRefresh();
		else store.stopAutoRefresh();
	},
	{ immediate: true },
);
let initialRows: Promise<void> | undefined;
watch([mounted, section, denied, retry], async ([active, current, accessDenied], _, cleanup) => {
	ready.value = false;
	routerFailed.value = false;
	if (!active || accessDenied) return;
	const controller = new AbortController();
	cleanup(() => controller.abort());
	// 重试策略与 Codex 的候选沿用部署列表。价格、凭据和别名分区不使用该分页或健康快照。
	if (current === "models" && initialRows && !store.state.loading) initialRows = store.load({ background: true });
	else if (current === "models" || current === "retries" || current === "codex-api") initialRows ??= store.load();
	try {
		await Promise.all([
			resources.load(current, controller.signal),
			current === "models" || current === "retries" ? initialRows : undefined,
		]);
		if (!controller.signal.aborted && !disposed) ready.value = true;
	} catch {
		if (!controller.signal.aborted && !disposed) routerFailed.value = true;
	}
});
watch(selected, () => {
	drawerCatalog.value = null;
});
watch([addOpen, drawerCatalog], async ([adding, requested], _, cleanup) => {
	const section = adding ? "editor" : requested;
	if (denied.value || !section || editorReady.value) return;
	const controller = new AbortController();
	cleanup(() => controller.abort());
	await resources.load(section, controller.signal);
	if (section === "editor" && !disposed && !controller.signal.aborted) editorReady.value = true;
});
onMounted(async () => {
	// 旧的 `?page=models&tab=health` 书签改写到分区路径，地址栏与侧边栏选中项保持一致。
	const legacyTab = typeof route.query.tab === "string" ? route.query.tab : null;
	const legacySection = legacyTab === null ? undefined : modelSectionFromLegacyTab(legacyTab);
	if (legacySection) {
		if (legacyTab === "add-model") addOpen.value = true;
		await router.replace(dashboardHref(pageByModelSection[legacySection], uiBase.value));
	}
	if (!disposed) mounted.value = true;
});
onBeforeUnmount(() => {
	disposed = true;
	resources.dispose();
	store.dispose();
	health.dispose();
});
</script>
<template>
	<UiAccessDenied v-if="denied" :message="t('Ask your proxy admin for access to view all models')" />
	<div v-else class="models-page ui-page-stack ui-page-stack--compact">
		<UiPageHeader :title="title">
			<template v-if="subtitle" #description>{{ subtitle }}</template>
			<template #actions>
				<template v-if="section === 'models'">
					<span v-if="lastRefreshed" class="models-last-refreshed">{{ t("Last Refreshed:") }} {{ lastRefreshed }}</span>
					<button
						type="button"
						class="models-refresh"
						:disabled="store.state.loading"
						:aria-label="t('Refresh models')"
						@click="refresh"
					>
						<UiHeroIcon name="RefreshIcon" :size="12" /></button
					><UiButton v-if="addAllowed" appearance="tremor" size="small" variant="primary" @click="addOpen = true"
						><template #icon><UiIcon name="PlusOutlined" /></template>{{ t("Add Model") }}</UiButton
					>
				</template>
				<a v-if="admin" :href="subscriptionsHref" class="models-request-provider"
					><UiIcon name="CrownOutlined" :size="12" />{{ t("Subscription accounts") }}</a
				>
				<a href="https://models.litellm.ai/?request=true" target="_blank" rel="noreferrer" class="models-request-provider"
					><UiIcon name="PlusCircleOutlined" :size="12" />{{ t("Request Provider") }}</a
				>
			</template>
		</UiPageHeader>
		<div class="models-section">
			<ModelList
				v-if="section === 'models'"
				:store="store"
				:catalog="catalog"
				:health="health"
				:admin="role === 'Admin'"
				:user-id="userId"
				:subscriptions-base="uiBase"
				:can-add="addAllowed"
				@select="selected = $event"
				@fallback="actions('fallback', $event)"
				@override="actions('override', $event)"
				@convert="convertModel = $event"
				@delete="actions('delete', $event)"
				@settings="actions('settings')"
				@credential="credential"
				@add="addOpen = true"
			/>
			<ModelCredentials v-else-if="section === 'credentials' && ready" :catalog="catalog" @changed="credentials" />
			<ModelRetrySettings v-else-if="section === 'retries' && ready" :catalog="catalog" :model-groups="modelGroups" />
			<ModelAliases v-else-if="section === 'aliases' && ready" :catalog="catalog" @changed="aliasesChanged" />
			<ModelCodexApi v-else-if="section === 'codex-api'" :catalog="catalog" :model-groups="modelGroups" />
			<ModelPriceData v-else-if="section === 'prices'" @reloaded="pricesReloaded" />
			<UiAlert v-else-if="routerFailed" type="error" :title="t('Failed to load router settings')">
				<UiButton @click="retry++">{{ t("Retry") }}</UiButton>
			</UiAlert>
			<UiSpinner v-else />
		</div>
		<!-- 表单自带「Add Model」提交按钮；弹窗默认页脚的 OK 没有绑定任何动作，点了不会提交也不会关闭，所以整条页脚关掉。 -->
		<UiDialog
			:open="addOpen"
			:title="t('Add Model')"
			width="900"
			scroll-mode="overlay"
			:show-footer="false"
			@update:open="addOpen = $event"
		>
			<ModelAdd
				v-if="addOpen && ready && editorReady"
				:catalog="catalog"
				:admin="admin"
				:team-admin="teamAdmin"
				:premium="premium"
				:user-id="userId"
				@created="created"
				@cancel="addOpen = false"
			/>
			<UiSpinner v-else-if="addOpen" />
		</UiDialog>
		<ModelActionsDialog
			v-if="action"
			:mode="action"
			:model="actionModel"
			:model-groups="modelGroups"
			@close="action = null"
			@changed="refresh"
		/>
		<ModelAliasConvertDialog
			v-if="convertModel"
			:open="true"
			:model="convertModel"
			@close="convertModel = null"
			@converted="converted"
		/>
		<ModelDetailsDrawer
			v-if="selected"
			:model-id="selected"
			:editor-ready="editorReady"
			@request-catalog="drawerCatalog = $event"
			:catalog="catalog"
			:role="role"
			:user-id="userId"
			@close="selected = null"
			@updated="refresh"
		/>
	</div>
</template>
