<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import { useRouter } from "vue-router";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import type { NavigationGroup } from "../support/NavigationModels";
import ApplicationCollapsedAccess from "./ApplicationCollapsedAccessComponent.vue";
import ApplicationNavigationArrow from "./ApplicationNavigationArrowComponent.vue";
import UiIcon from "../../platform/ui/UiLucideIcon.vue";
import { t } from "../../platform/i18n/Locale";
import { useBrowserPreferences } from "../stores/BrowserPreferencesStore";
import ApplicationUsageIndicator from "../usage-indicator/ui/ApplicationUsageIndicatorComponent.vue";

import { dashboardHref, organizeNavigation } from "../logic/NavigationLogic";

const props = defineProps<{ page: string; collapsed: boolean; uiBase: string; allowed: NavigationGroup[]; favorites: string[] }>();
const emit = defineEmits<{ navigate: [] }>();
const router = useRouter();
const auth = useAuthenticationStore();
const folded = ref(new Set<string>(["ACCESS CONTROL"]));
const { preferences } = useBrowserPreferences();
const selectedPage = computed(() => props.page);
const search = ref("");
const field = ref<HTMLInputElement>();
const menu = ref<HTMLElement>();
function focusSearch() {
	field.value?.focus();
	field.value?.select();
}
function focusCurrent() {
	const target = menu.value?.querySelector<HTMLAnchorElement>('[aria-current="page"]') ?? menu.value?.querySelector("a");
	if (target) target.focus();
	else focusSearch();
}
defineExpose({ focusSearch, focusCurrent });
const groups = computed(() => organizeNavigation(props.allowed, props.favorites, search.value));
watch(
	[selectedPage, () => props.allowed, () => props.favorites, () => props.collapsed],
	async () => {
		search.value = "";
		const current = groups.value.find((group) => group.items.some((item) => item.page === selectedPage.value));
		if (current) folded.value.delete(current.label);
		await nextTick();
		menu.value?.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
	},
	{ immediate: true },
);
function toggleGroup(label: string) {
	if (folded.value.has(label)) folded.value.delete(label);
	else folded.value.add(label);
}
function moveFocus(event: KeyboardEvent) {
	if (event.isComposing || event.altKey || event.metaKey || event.ctrlKey || !(event.target instanceof HTMLAnchorElement)) return;
	if (event.key === "Escape" && !props.collapsed && search.value) {
		event.preventDefault();
		event.stopPropagation();
		search.value = "";
		focusSearch();
		return;
	}
	if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
	const links = Array.from(menu.value?.querySelectorAll("a") ?? []);
	const index = links.indexOf(event.target);
	if (index < 0) return;
	event.preventDefault();
	if (event.key === "ArrowUp" && index === 0 && field.value) return focusSearch();
	const next = event.key === "Home" ? 0 : event.key === "End" ? links.length - 1 : index + (event.key === "ArrowDown" ? 1 : -1);
	links[(next + links.length) % links.length]?.focus();
}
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
		<div ref="menu" @keydown="moveFocus" class="application-sidebar-menu" :class="{ 'application-sidebar-menu--collapsed': collapsed }">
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
						v-else-if="!collapsed && !search.trim()"
						type="button"
						class="application-navigation-heading application-navigation-heading--collapsible"
						:aria-expanded="!folded.has(group.label)"
						:aria-label="t(group.label)"
						@click="toggleGroup(group.label)"
					>
						<span>{{ t(group.label) }}</span>
						<ApplicationNavigationArrow
							:expanded="!folded.has(group.label)"
							:selected="group.items.some((item) => item.page === selectedPage)"
						/>
					</button>
					<div v-else class="application-navigation-heading">
						<span v-if="!collapsed">{{ t(group.label) }}</span>
					</div>
					<div
						v-if="collapsed ? !group.collapsible : !folded.has(group.label) || search.trim()"
						class="application-navigation-items"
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
