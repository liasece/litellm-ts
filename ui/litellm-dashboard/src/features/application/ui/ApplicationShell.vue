<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useCompactViewport } from "../../platform/logic/CompactViewport";
import { pageTitle } from "../logic/NavigationLogic";
import ApplicationNavbar from "./ApplicationNavbar.vue";
import ApplicationSidebar from "./ApplicationSidebar.vue";
import ApplicationDebugWarningBanner from "../health-readiness/ui/ApplicationDebugWarningBannerComponent.vue";
import "./ApplicationShellStyles.css";

defineProps<{ page: string; uiBase: string; showDebugBanner: boolean }>();
const desktopCollapsed = ref(false);
const compact = useCompactViewport();
const collapsed = computed(() => !compact.value && desktopCollapsed.value);
const mobileOpen = ref(false);
const sidebar = ref<InstanceType<typeof ApplicationSidebar>>();
const main = ref<HTMLElement>();
function dismiss() {
	mobileOpen.value = false;
	document.querySelector<HTMLButtonElement>(".application-mobile-menu-button")?.focus();
}
function navigated() {
	mobileOpen.value = false;
	void nextTick(() => main.value?.focus({ preventScroll: true }));
}
watch(compact, () => {
	mobileOpen.value = false;
});
function shortcut(event: KeyboardEvent) {
	if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
	if (event.key === "Escape" && mobileOpen.value) {
		dismiss();
		return;
	}
	if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey) return;
	if (
		event.target instanceof HTMLElement &&
		(event.target.isContentEditable || event.target.closest("input,textarea,select,[role=combobox],[role=textbox]"))
	)
		return;
	event.preventDefault();
	if (compact.value) mobileOpen.value = true;
	else desktopCollapsed.value = false;
	void nextTick(() => sidebar.value?.focusSearch());
}
onMounted(() => window.addEventListener("keydown", shortcut));
onUnmounted(() => window.removeEventListener("keydown", shortcut));
</script>

<template>
	<div class="application-shell" data-testid="dashboard-shell">
		<button type="button" class="application-skip" @click="navigated">{{ t("Skip to content") }}</button>
		<ApplicationNavbar
			:title="pageTitle(page)"
			:collapsed="collapsed"
			:mobile-open="mobileOpen"
			@toggle-sidebar="desktopCollapsed = !desktopCollapsed"
			@toggle-mobile="mobileOpen = !mobileOpen"
		/>
		<div v-if="showDebugBanner" class="application-debug-banner"><ApplicationDebugWarningBanner /></div>
		<div class="application-workspace" data-testid="dashboard-workspace">
			<button
				v-if="mobileOpen"
				type="button"
				class="application-navigation-overlay"
				:aria-label="t('Dismiss navigation overlay')"
				tabindex="-1"
				@click="dismiss"
			></button>
			<aside
				id="dashboard-mobile-navigation"
				class="application-sidebar"
				:class="{ 'application-sidebar--collapsed': collapsed, 'application-sidebar--mobile-open': mobileOpen }"
				:aria-label="t('Dashboard navigation')"
				data-testid="dashboard-sidebar-scroll"
			>
				<ApplicationSidebar ref="sidebar" :page="page" :collapsed="collapsed" :ui-base="uiBase" @navigate="navigated" />
			</aside>
			<main
				ref="main"
				tabindex="-1"
				:inert="mobileOpen || undefined"
				:aria-label="pageTitle(page)"
				class="application-main"
				data-testid="dashboard-main-scroll"
			>
				<slot />
			</main>
		</div>
	</div>
</template>
