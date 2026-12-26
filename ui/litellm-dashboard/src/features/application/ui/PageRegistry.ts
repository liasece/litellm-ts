import { defineAsyncComponent, h, onBeforeUnmount, type Component } from "vue";
import { t } from "../../platform/i18n/Locale";

const modules = import.meta.glob<{ default: Component }>("../../*/ui/*Page*.vue");
const views: Readonly<Record<string, string>> = {
	login: "../../identity/ui/LoginPage.vue",
	"subscription-runtime": "../../subscriptions/ui/SubscriptionRuntimePageComponent.vue",
	subscriptions: "../../subscriptions/ui/SubscriptionsPageComponent.vue",
	"api-keys": "../../virtual-keys/ui/VirtualKeysPageComponent.vue",
	models: "../../models/ui/ModelsPageComponent.vue",
	"models-credentials": "../../models/ui/ModelsPageComponent.vue",
	"models-retries": "../../models/ui/ModelsPageComponent.vue",
	"models-aliases": "../../models/ui/ModelsPageComponent.vue",
	"models-codex-api": "../../models/ui/ModelsPageComponent.vue",
	"models-prices": "../../models/ui/ModelsPageComponent.vue",
	new_usage: "../../usage/ui/UsagePageComponent.vue",
	"usage-models": "../../usage/ui/UsagePageComponent.vue",
	"usage-keys": "../../usage/ui/UsagePageComponent.vue",
	"usage-endpoints": "../../usage/ui/UsagePageComponent.vue",
	"usage-accounts": "../../usage/ui/UsagePageComponent.vue",
	"usage-quota": "../../usage/ui/UsagePageComponent.vue",
	logs: "../../logs/ui/LogsPageComponent.vue",
	sessions: "../../sessions/ui/SessionsPageComponent.vue",
	speed: "../../speed/ui/SpeedPageComponent.vue",
	privacy: "../../privacy/ui/PrivacyPageComponent.vue",
	teams: "../../access-control/ui/TeamsPageComponent.vue",
	users: "../../access-control/ui/UsersPageComponent.vue",
	organizations: "../../access-control/ui/OrganizationsPageComponent.vue",
	"llm-playground": "../../playground/ui/PlaygroundPageComponent.vue",
	chat: "../../playground/ui/ChatPageComponent.vue",
	"test-key": "../../playground/ui/TestKeyPageComponent.vue",
	"search-tools": "../../tools/ui/SearchToolsPageComponent.vue",
	"builtin-capabilities": "../../settings/ui/BuiltinCapabilitiesPageComponent.vue",
	"router-settings": "../../settings/ui/RouterSettingsPageComponent.vue",
	"admin-panel": "../../settings/ui/AdminSettingsPageComponent.vue",
	"ui-theme": "../../settings/ui/UiThemePageComponent.vue",
	"api-reference": "../../api-reference/ui/ApiReferencePageComponent.vue",
};
const components = new Map<string, Component>();

// Share Vite's pending stylesheet load as well as the JavaScript module when the click follows a hint.
const pendingModules = new Map<string, Promise<{ default: Component }>>();
function loadPage(path: string) {
	const pending = pendingModules.get(path);
	if (pending) return pending;
	const request = modules[path]().finally(() => pendingModules.delete(path));
	pendingModules.set(path, request);
	return request;
}

export function preloadPage(page: string) {
	const path = views[page];
	if (!path || !modules[path] || components.has(path)) return;
	// Dynamic imports share the browser module cache. A speculative failure must not interrupt the active page.
	void loadPage(path).catch(() => undefined);
}

export function usePageIntent() {
	let pending: ReturnType<typeof setTimeout> | undefined;
	function cancel() {
		clearTimeout(pending);
	}
	function schedule(page: string) {
		cancel();
		if ((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) return;
		pending = setTimeout(() => preloadPage(page), 100);
	}
	onBeforeUnmount(cancel);
	return { schedule, cancel };
}

/**
 * 同一业务的多个页面（模型管理、用量统计的各分区）共用同一个组件文件，
 * 缓存必须按文件路径而不是页面 id：否则页面 id 变化会换出新的包装组件，
 * `<component :is>` 判定为不同类型而重建实例，切分区时丢掉已加载的数据与筛选条件。
 */
export function pageComponent(page: string): Component {
	const path = views[page];
	if (path === undefined) throw new Error("Vue migration page is not implemented: " + page);
	const cached = components.get(path);
	if (cached) return cached;
	const module = modules[path];
	if (!module) throw new Error("Vue migration page is not implemented: " + page);
	const component = defineAsyncComponent({
		loader: () => loadPage(path),
		delay: 120,
		loadingComponent: () => h("div", { class: "application-page-status", role: "status", "data-page-loading": "" }, t("Loading...")),
		errorComponent: () =>
			h("div", { class: "application-page-status", role: "alert" }, [
				t("Failed to load this page."),
				h("button", { type: "button", onClick: () => window.location.reload() }, t("Reload page")),
			]),
	});
	components.set(path, component);
	return component;
}

/**
 * Check whether a page id resolves to a built Vue page before routing to it.
 * @param page - Page id from the URL or a legacy `?page=` query.
 * @returns Whether the page is registered and present in the build.
 */
export function isRegisteredPage(page: string): boolean {
	const path = views[page];
	return path !== undefined && modules[path] !== undefined;
}
export function pageImplementationStatus(): Array<{ page: string; implemented: boolean }> {
	return Object.entries(views).map(([page, path]) => ({ page, implemented: Boolean(modules[path]) }));
}
