<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue";
import { useCompactViewport } from "../../platform/logic/CompactViewport";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { useApplicationStore } from "../stores/ApplicationStore";
import { useNavigationPreferences } from "../stores/NavigationPreferences";
import { pageTitle, visibleNavigation } from "../logic/NavigationLogic";
import ApplicationNavbar from "./ApplicationNavbar.vue";
import ApplicationSidebar from "./ApplicationSidebar.vue";
import ApplicationDebugWarningBanner from "../health-readiness/ui/ApplicationDebugWarningBannerComponent.vue";
import "./ApplicationShellStyles.css";

const props = defineProps<{ page: string; uiBase: string; showDebugBanner: boolean }>();
const auth = useAuthenticationStore();
const application = useApplicationStore();
const { favorites, desktopCollapsed, toggleFavorite, toggleSidebar } = useNavigationPreferences();
const isOrganizationAdmin = computed(() =>
	application.state.organizations.some((organization) =>
		organization.members?.some((member) => member.user_id === auth.state.session?.user_id && member.user_role === "org_admin"),
	),
);
const allowed = computed(() =>
	visibleNavigation({
		role: auth.userRole.value,
		isOrganizationAdmin: isOrganizationAdmin.value,
		enabledInternalPages: application.state.settings.enabled_ui_pages_internal_users ?? null,
	}),
);
const currentGroup = computed(() => allowed.value.find((group) => group.items.some((item) => item.page === props.page)));
const compact = useCompactViewport();
const searching = ref(false);
const collapsed = computed(() => !compact.value && desktopCollapsed.value && !searching.value);
const mobileOpen = ref(false);
const sidebar = ref<InstanceType<typeof ApplicationSidebar>>();
const main = ref<HTMLElement>();
function toggleMobile() {
	if (mobileOpen.value) return dismiss();
	mobileOpen.value = true;
	void nextTick(() => sidebar.value?.focusCurrent());
}
function dismiss() {
	mobileOpen.value = false;
	document.querySelector<HTMLButtonElement>(".application-mobile-menu-button")?.focus();
}
function navigated() {
	searching.value = false;
	mobileOpen.value = false;
	void nextTick(() => main.value?.focus({ preventScroll: true }));
}
watch(compact, () => {
	searching.value = false;
	mobileOpen.value = false;
});
watch(
	() => props.page,
	() => {
		mobileOpen.value = false;
		main.value?.scrollTo(0, 0);
	},
);
function shortcut(event: KeyboardEvent) {
	if (event.defaultPrevented || event.isComposing || document.querySelector("dialog[open]")) return;
	if (event.key === "Escape" && searching.value) {
		searching.value = false;
		document.querySelector<HTMLButtonElement>(".application-desktop-menu-button")?.focus();
		return;
	}
	if (event.key === "Escape" && mobileOpen.value) {
		dismiss();
		return;
	}
	const focusNavigation =
		(event.key === "/" && !event.ctrlKey && !event.metaKey) || ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k");
	if (!focusNavigation || event.altKey || event.shiftKey) return;
	if (
		event.target instanceof HTMLElement &&
		(event.target.isContentEditable || event.target.closest("input,textarea,select,[role=combobox],[role=textbox]"))
	)
		return;
	event.preventDefault();
	if (compact.value) mobileOpen.value = true;
	else if (desktopCollapsed.value) searching.value = true;
	void nextTick(() => sidebar.value?.focusSearch());
}
onMounted(() => window.addEventListener("keydown", shortcut));
onUnmounted(() => window.removeEventListener("keydown", shortcut));
</script>

<template>
	<div class="application-shell" :class="{ 'application-shell--collapsed': collapsed }" data-testid="dashboard-shell">
		<button type="button" class="application-skip" @click="navigated">{{ t("Skip to content") }}</button>
		<ApplicationNavbar
			:title="pageTitle(page)"
			:group="currentGroup && t(currentGroup.label)"
			:favorite="favorites.includes(page)"
			@toggle-favorite="toggleFavorite(page)"
			:collapsed="collapsed"
			:mobile-open="mobileOpen"
			@toggle-sidebar="searching ? (searching = false) : toggleSidebar()"
			@toggle-mobile="toggleMobile"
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
				<ApplicationSidebar
					ref="sidebar"
					:allowed="allowed"
					:favorites="favorites"
					:page="page"
					:collapsed="collapsed"
					:ui-base="uiBase"
					@navigate="navigated"
				/>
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
