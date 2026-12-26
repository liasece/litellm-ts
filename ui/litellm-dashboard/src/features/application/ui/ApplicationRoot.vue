<script setup lang="ts">
import { useViewportLayout } from "@/features/platform/logic/Viewport";
import { notificationStore } from "../../notifications/data/NotificationQueue";
import { messageStore } from "../../notifications/data/MessageQueue";
import { locale, t } from "@/features/platform/i18n/Locale";
import { computed, onMounted, onUnmounted, provide, watch } from "vue";
import { useRoute, useRouter } from "vue-router";
import { authenticationStoreKey, createAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { buildLoginUrlWithReturn, consumeReturnUrl, normalizeUrlForCompare, storeReturnUrl } from "../../identity/logic/ReturnUrlLogic";
import { createPriceDisplayStore, priceDisplayStoreKey } from "../../formatting/stores/PriceDisplayStore";
import { getServerRootPath } from "../../platform/support/ApiEnvironmentSupport";
import { applicationStoreKey, createApplicationStore } from "../stores/ApplicationStore";
import { dashboardPageFromUrl, pageTitle } from "../logic/NavigationLogic";
import { currentPageKey } from "../logic/PageContext";
import { isRegisteredPage, pageComponent, preloadPage } from "../ui/PageRegistry";
import ApplicationBrandLogo from "./ApplicationBrandLogo.vue";
import ApplicationShell from "./ApplicationShell.vue";
import NotificationLayerComponent from "../../notifications/ui/NotificationLayerComponent.vue";
import MessageLayerComponent from "../../notifications/ui/MessageLayerComponent.vue";
import { applyThemeFavicon } from "../logic/ThemeFaviconLogic";
import "./ApplicationShellStyles.css";

useViewportLayout();
const auth = createAuthenticationStore();
const application = createApplicationStore();
const prices = createPriceDisplayStore();
provide(authenticationStoreKey, auth);
provide(applicationStoreKey, application);
provide(priceDisplayStoreKey, prices);
const router = useRouter();
const route = useRoute();
const uiBase = computed(() => {
	const root = (auth.state.config?.server_root_path ?? getServerRootPath()).replace(/\/+$/, "");
	return (root === "/" ? "" : root) + "/ui";
});
const page = computed(() => {
	const url = new URL(route.fullPath, window.location.origin);
	const id = dashboardPageFromUrl(url, uiBase.value);
	const resolved = id === "api-keys" && auth.userRole.value === "Admin Viewer" ? "new_usage" : id;
	return isRegisteredPage(resolved) ? resolved : "api-keys";
});
const legacyRoot = computed(() => route.path.replace(/\/+$/, "") === uiBase.value);
provide(currentPageKey, page);
// The configured root selects the URL. Load only static code alongside session validation.
// Auth still gates component setup, data access and the final role-dependent destination.
watch(
	() => auth.state.config,
	(config) => {
		if (config && !config.admin_ui_disabled) preloadPage(page.value);
	},
);
watch(
	[locale, page],
	() => {
		document.documentElement.lang = locale.value;
		document.title = pageTitle(page.value) + " · LiteLLM";
	},
	{ immediate: true },
);
const standalone = computed(() => ["login", "chat"].includes(page.value));
const publicPage = computed(() => ["login"].includes(page.value));
const view = computed(() => (!auth.state.loading && (publicPage.value || auth.isAuthorized.value) ? pageComponent(page.value) : null));
watch(
	() => auth.state.scopeRevision,
	() => {
		const userId = auth.state.session?.user_id;
		messageStore.clear();
		notificationStore.clear();
		application.clear();

		if (userId) {
			void application.initialize();
			void prices.initialize();
		}
		if (!auth.state.loading) void application.loadTheme();
	},
);
watch([() => auth.state.loading, () => auth.isAuthorized.value, publicPage], ([loading, authorized, isPublic]) => {
	if (loading || authorized || isPublic) return;
	storeReturnUrl();
	void router.replace(buildLoginUrlWithReturn(uiBase.value + "/login"));
});
let attemptedReturnRedirect = false;
watch([() => auth.state.loading, () => auth.isAuthorized.value], ([loading, authorized]) => {
	if (!authorized) {
		attemptedReturnRedirect = false;
		return;
	}
	if (loading || publicPage.value || attemptedReturnRedirect) return;
	attemptedReturnRedirect = true;
	const destination = consumeReturnUrl();
	if (destination && normalizeUrlForCompare(destination) !== normalizeUrlForCompare(window.location.href))
		window.location.replace(destination);
});
watch(() => application.displayedTheme.value.favicon_url, applyThemeFavicon);
onMounted(() => {
	void auth
		.initialize()
		.catch(() => undefined)
		.then(() => {
			if (application.state.themeStatus === "idle") return application.loadTheme();
		});
});
onUnmounted(() => {
	auth.dispose();
	prices.dispose();
	application.clear();
});
</script>

<template>
	<div v-if="auth.state.loading" class="ui-screen application-loading-screen" role="status">
		<div class="application-loading-title"><ApplicationBrandLogo class="application-loading-logo" /></div>
		<span>{{ t("Loading...") }}</span>
	</div>
	<component :is="view" v-else-if="standalone && view" :key="publicPage ? page : auth.state.scopeRevision" />
	<ApplicationShell v-else-if="view" :key="auth.state.scopeRevision" :page="page" :ui-base="uiBase" :show-debug-banner="!legacyRoot"
		><component :is="view"
	/></ApplicationShell>
	<NotificationLayerComponent />
	<MessageLayerComponent />
</template>

<style>
.application-loading-screen {
	display: flex;

	align-items: center;
	justify-content: center;
	flex-direction: column;
	gap: 16px;
	background: #fff;
	color: #6b7280;
	font-size: 14px;
}
.application-loading-title {
	display: flex;
	justify-content: center;
}
.application-loading-logo {
	height: 48px;
	width: auto;
}
</style>
