<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import ApplicationCollapsedAccess from "./ApplicationCollapsedAccessComponent.vue";
import ApplicationNavigationArrow from "./ApplicationNavigationArrowComponent.vue";
import UiIcon from "../../platform/ui/UiLucideIcon.vue";
import { t } from "../../platform/i18n/Locale";
import { useBrowserPreferences } from "../stores/BrowserPreferencesStore";
import ApplicationUsageIndicator from "../usage-indicator/ui/ApplicationUsageIndicatorComponent.vue";
import { useApplicationStore } from "../stores/ApplicationStore";
import { dashboardHref, filterNavigation, visibleNavigation } from "../logic/NavigationLogic";

const props = defineProps<{ page: string; collapsed: boolean; uiBase: string }>();
const emit = defineEmits<{ navigate: [] }>();
const router = useRouter();
const auth = useAuthenticationStore();
const application = useApplicationStore();
const accessOpen = ref(false);
const { preferences } = useBrowserPreferences();
const selectedPage = computed(() => props.page);
const search = ref("");
const field = ref<HTMLInputElement>();
const menu = ref<HTMLElement>();
function focusSearch() {
	field.value?.focus();
	field.value?.select();
}
defineExpose({ focusSearch });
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
const groups = computed(() => filterNavigation(allowed.value, search.value));
watch(
	[selectedPage, allowed],
	async () => {
		search.value = "";
		if (allowed.value.some((group) => group.collapsible && group.items.some((item) => item.page === selectedPage.value)))
			accessOpen.value = true;
		await nextTick();
		menu.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
	},
	{ immediate: true },
);
watch(
	() => props.collapsed,
	() => {
		search.value = "";
	},
);
function handleSearch(event: KeyboardEvent) {
	if (event.isComposing) return;
	if (event.key === "Escape" && search.value) {
		search.value = "";
		event.preventDefault();
		event.stopPropagation();
	}
	if (event.key === "ArrowDown" || event.key === "Enter") {
		event.preventDefault();
		const first = menu.value?.querySelector("a");
		if (event.key === "Enter") first?.click();
		else first?.focus();
	}
}
function navigate(event: MouseEvent, page: string): void {
	if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
	event.preventDefault();
	search.value = "";
	emit("navigate");
	void router.push(dashboardHref(page, props.uiBase));
}
</script>

<template>
	<div class="application-sidebar-content">
		<div v-if="!collapsed" class="application-page-search">
			<UiIcon name="Search" :size="16" />
			<input
				ref="field"
				v-model="search"
				type="text"
				autocomplete="off"
				:placeholder="t('Search pages')"
				:aria-label="t('Search pages')"
				@keydown="handleSearch"
			/>
			<button
				v-if="search"
				type="button"
				:aria-label="t('Clear search')"
				@click="
					search = '';
					focusSearch();
				"
			>
				<UiIcon name="X" :size="15" />
			</button>
			<kbd v-else aria-hidden="true">/</kbd>
		</div>
		<div ref="menu" class="application-sidebar-menu" :class="{ 'application-sidebar-menu--collapsed': collapsed }">
			<p v-if="search && !groups.length" class="application-search-empty" role="status">{{ t("No matching pages") }}</p>
			<template v-for="group in groups" :key="group.label">
				<section class="application-navigation-group">
					<ApplicationCollapsedAccess
						v-if="group.collapsible && collapsed"
						:items="group.items"
						:ui-base="uiBase"
						:selected-page="selectedPage"
						@navigate="navigate"
					/>
					<button
						v-else-if="group.collapsible && !search.trim()"
						type="button"
						class="application-navigation-heading application-navigation-heading--collapsible"
						:aria-expanded="accessOpen"
						:aria-label="t(group.label)"
						@click="accessOpen = !accessOpen"
					>
						<span v-if="!collapsed">{{ t(group.label) }}</span>
						<ApplicationNavigationArrow
							v-if="!collapsed"
							:expanded="accessOpen"
							:selected="group.items.some((item) => item.page === selectedPage)"
						/>
						<UiIcon v-else name="Users" :size="15" />
					</button>
					<div v-else class="application-navigation-heading">
						<span v-if="!collapsed">{{ t(group.label) }}</span>
					</div>
					<div
						v-if="!group.collapsible || (!collapsed && (accessOpen || search.trim()))"
						class="application-navigation-items"
						:class="{ 'application-navigation-items--nested': group.collapsible }"
					>
						<a
							v-for="item in group.items"
							:key="item.page"
							:href="dashboardHref(item.page, uiBase)"
							class="application-navigation-item"
							:class="{ 'application-navigation-item--selected': selectedPage === item.page }"
							:aria-label="t(item.label)"
							:aria-current="selectedPage === item.page ? 'page' : undefined"
							:title="collapsed ? t(item.label) : undefined"
							@click="navigate($event, item.page)"
						>
							<UiIcon :name="item.icon" :size="17" />
							<span v-if="!collapsed" class="application-navigation-label">{{ t(item.label) }}</span>
							<span v-if="!collapsed && item.badge && !preferences.disableShowNewBadge" class="application-new-badge">{{
								item.badge
							}}</span>
						</a>
					</div>
				</section>
			</template>
		</div>
		<ApplicationUsageIndicator
			v-if="!collapsed && ['Admin', 'Admin Viewer', 'proxy_admin', 'proxy_admin_viewer', 'org_admin'].includes(auth.userRole.value)"
		/>
	</div>
</template>
