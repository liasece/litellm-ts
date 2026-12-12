<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { clearStoredReturnUrl } from "../../identity/logic/ReturnUrlLogic";
import { getApiBaseUrl, getServerRootPath } from "../../platform/api/HttpApiClient";
import UiSelect from "../../platform/ui/UiSelect.vue";
import { createSessionNavigation } from "../logic/ApplicationSessionNavigationLogic";
import UiIcon from "../../platform/ui/UiIcon.vue";
import { useApplicationStore } from "../stores/ApplicationStore";
import ApplicationBrandLogo from "./ApplicationBrandLogo.vue";
import UiLanguageSelect from "../../platform/ui/UiLanguageSelect.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import ApplicationUserMenu from "./ApplicationUserMenu.vue";

defineProps<{ collapsed: boolean; mobileOpen: boolean; publicPage?: boolean; title?: string; group?: string; favorite?: boolean }>();
defineEmits<{ toggleSidebar: []; toggleMobile: []; toggleFavorite: [] }>();
const auth = useAuthenticationStore();
const application = useApplicationStore();
const navigation = createSessionNavigation({
	logout: auth.logout,
	disconnectWorker: auth.disconnectWorker,
	clearReturnUrl: clearStoredReturnUrl,
	navigate: (url) => window.location.assign(url),
	logoutUrl: () => application.state.proxySettings.PROXY_LOGOUT_URL,
	uiBase: () => {
		const root = (auth.state.config?.server_root_path ?? getServerRootPath()).replace(/\/+$/, "");
		return (root === "/" ? "" : root) + "/ui";
	},
});
const workerOptions = computed(
	() =>
		auth.state.config?.workers?.map((worker) => ({
			label: worker.name,
			value: worker.worker_id,
			disabled: worker.worker_id === auth.state.selectedWorkerId,
		})) ?? [],
);
function switchWorker(value: unknown): void {
	if (typeof value === "string" && workerOptions.value.some((worker) => worker.value === value && !worker.disabled))
		void navigation.switchWorker(value);
}
</script>

<template>
	<nav class="application-navbar">
		<div class="application-navbar-inner">
			<div class="application-navbar-brand-group">
				<button
					v-if="!publicPage"
					type="button"
					class="application-mobile-menu-button"
					:title="mobileOpen ? t('Close navigation') : t('Open navigation')"
					:aria-label="mobileOpen ? t('Close navigation') : t('Open navigation')"
					:aria-expanded="mobileOpen"
					aria-controls="dashboard-mobile-navigation"
					@click="$emit('toggleMobile')"
				>
					<UiIcon :name="mobileOpen ? 'MenuFoldOutlined' : 'MenuUnfoldOutlined'" :size="18" />
				</button>
				<button
					v-if="!publicPage"
					type="button"
					class="application-desktop-menu-button"
					:aria-expanded="!collapsed"
					aria-controls="dashboard-mobile-navigation"
					:title="collapsed ? t('Expand sidebar') : t('Collapse sidebar')"
					:aria-label="collapsed ? t('Expand sidebar') : t('Collapse sidebar')"
					@click="$emit('toggleSidebar')"
				>
					<UiIcon :name="collapsed ? 'MenuUnfoldOutlined' : 'MenuFoldOutlined'" :size="18" />
				</button>
				<a :href="getApiBaseUrl() || '/'" class="application-navbar-brand"
					><span class="application-navbar-brand-relative"
						><span class="application-navbar-brand-image-box"><ApplicationBrandLogo /></span></span
				></a>
			</div>
			<div v-if="title" class="application-location">
				<span v-if="group" class="application-page-group"
					>{{ group === "AI GATEWAY" ? "AI Gateway" : group.toLowerCase() }}<UiLucideIcon name="ChevronRight" :size="14"
				/></span>
				<span class="application-page-title">{{ title }}</span>
				<button
					v-if="group"
					class="application-favorite"
					type="button"
					:aria-pressed="favorite"
					:aria-label="favorite ? t('Remove from favorites') : t('Add to favorites')"
					:title="favorite ? t('Remove from favorites') : t('Add to favorites')"
					@click="$emit('toggleFavorite')"
				>
					<svg
						width="16"
						height="16"
						viewBox="0 0 24 24"
						stroke="currentColor"
						stroke-width="1.8"
						stroke-linejoin="round"
						:fill="favorite ? 'currentColor' : 'none'"
						aria-hidden="true"
					>
						<path d="m12 2 3 6.6 7.2 1-5.3 5 1.3 7-6.2-3.4-6.2 3.4 1.3-7-5.3-5 7.2-1Z" />
					</svg>
				</button>
			</div>
			<div class="application-navbar-actions">
				<UiLanguageSelect />
				<UiSelect
					v-if="auth.state.config?.is_control_plane && auth.state.selectedWorkerId"
					class="application-worker-select"
					:model-value="auth.state.selectedWorkerId"
					:options="workerOptions"
					searchable
					:aria-label="t('Worker')"
					@update:model-value="switchWorker"
					><template #suffix><UiIcon name="CloudServerOutlined" /></template
				></UiSelect>
				<a
					class="application-navbar-text-button application-docs-link"
					href="https://docs.litellm.ai/docs/"
					target="_blank"
					rel="noopener noreferrer"
					><UiLucideIcon name="FileText" :size="15" />{{ t("Docs") }}</a
				>
				<ApplicationUserMenu v-if="!publicPage" @logout="navigation.logout" />
			</div>
		</div>
	</nav>
</template>
