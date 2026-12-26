<script setup lang="ts">
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiPagination from "@/features/platform/ui/UiPagination.vue";
import { useCompactViewport } from "../../platform/logic/CompactViewport";
import { t } from "@/features/platform/i18n/Locale";
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { useRoute } from "vue-router";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import UiActiveFilters from "../../platform/ui/UiActiveFilters.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiAccessDenied from "../../platform/ui/UiAccessDenied.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiHeaderFilterButton from "../../platform/ui/UiHeaderFilterButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import { canModifyVirtualKey } from "../logic/KeyPermissionLogic";
import { keySearchDraft, keySearchFilters, safeKeySearch } from "../logic/KeySearchLogic";
import type { UiTableActiveFilter, UiTableFilterChoice, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import type { KeyFilters } from "../support/VirtualKeyModels";
import { createVirtualKeysStore } from "../stores/VirtualKeysStore";
import { rememberCreatedKey } from "../data/CreatedKeysHistoryData";
import { keyColumns } from "../render/KeyTablePresentation";
import type { VirtualKey } from "../support/VirtualKeyModels";
import VirtualKeysCards from "./VirtualKeysCardsComponent.vue";
import VirtualKeysTable from "./VirtualKeysTableComponent.vue";
import "./styles/VirtualKeysStyles.css";
const KeyCreateDialog = defineAsyncComponent(() => import("./KeyCreateDialogComponent.vue"));
const KeyDetailDrawer = defineAsyncComponent(() => import("./KeyDetailDrawerComponent.vue"));
const compact = useCompactViewport("(max-width: 640px)");
const auth = useAuthenticationStore();
const route = useRoute();
const store = createVirtualKeysStore();
const { state } = store;
const createOpen = ref(false);
const detailOpen = ref(false);
const selected = ref<VirtualKey | null>(null);
const searchDraft = ref(keySearchDraft(state.filters));
const searchFailed = ref(false);
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let revision = 0;
function cancelSearch() {
	clearTimeout(searchTimer);
	searchFailed.value = false;
	return ++revision;
}
async function commitSearch(event?: KeyboardEvent) {
	if (event?.isComposing) return;
	const current = cancelSearch();
	try {
		const term = await safeKeySearch(searchDraft.value);
		if (current !== revision) return;
		const next = keySearchFilters(state.filters, term);
		searchDraft.value = keySearchDraft(next);
		if (next.alias !== state.filters.alias || next.hash !== state.filters.hash) void store.filter(next);
	} catch {
		if (current === revision) {
			searchDraft.value = keySearchDraft(state.filters);
			searchFailed.value = true;
		}
	}
}
function updateSearch(value: string | number | null) {
	cancelSearch();
	searchDraft.value = String(value ?? "");
	if (!searchDraft.value.trim()) void commitSearch();
	else searchTimer = setTimeout(commitSearch, 300);
}
function resetFilters() {
	cancelSearch();
	searchDraft.value = "";
	void store.resetFilters();
}
watch(
	() => keySearchDraft(state.filters),
	(value) => {
		cancelSearch();
		searchDraft.value = value;
	},
);
const prefill = computed(
	() => new URLSearchParams(Object.entries(route.query).flatMap(([key, value]) => (typeof value === "string" ? [[key, value]] : []))),
);
function teamChoices(term: string): UiTableFilterChoice[] {
	const query = term.trim().toLowerCase();
	return state.catalog.teams.flatMap((team) => {
		const alias = typeof team.team_alias === "string" ? team.team_alias : "";
		if (query && !team.team_id.toLowerCase().includes(query) && !alias.toLowerCase().includes(query)) return [];
		return [{ value: team.team_id, label: alias || team.team_id, description: alias ? team.team_id : undefined }];
	});
}
function organizationChoices(term: string): UiTableFilterChoice[] {
	const query = term.trim().toLowerCase();
	return state.catalog.organizations.flatMap((org) => {
		const alias = org.organization_alias || "";
		if (query && !org.organization_id.toLowerCase().includes(query) && !alias.toLowerCase().includes(query)) return [];
		return [{ value: org.organization_id, label: alias || org.organization_id, description: alias ? org.organization_id : undefined }];
	});
}
function teamLabel(id: string): string {
	const team = state.catalog.teams.find((item) => item.team_id === id);
	return team?.team_alias || id;
}
function organizationLabel(id: string): string {
	const org = state.catalog.organizations.find((item) => item.organization_id === id);
	return org?.organization_alias || id;
}
const filterFields = computed<Record<string, readonly UiTableFilterField[]>>(() => ({
	token: [{ key: "hash", label: t("Key Hash"), control: { kind: "text", placeholder: t("Filter key hash") } }],
	key_alias: [{ key: "alias", label: t("Key Alias"), control: { kind: "text", placeholder: t("Filter key alias") } }],
	team_alias: [
		{
			key: "team",
			label: t("Team ID"),
			control: {
				kind: "remote",
				placeholder: t("Search teams…"),
				initialOptions: teamChoices(""),
				search: async (term) => teamChoices(term),
			},
		},
	],
	organization_alias: [
		{
			key: "organization",
			label: t("Organization ID"),
			control: {
				kind: "remote",
				placeholder: t("Search organizations…"),
				initialOptions: organizationChoices(""),
				search: async (term) => organizationChoices(term),
			},
		},
	],
	user: [{ key: "user", label: t("User ID"), control: { kind: "text", placeholder: t("Filter user ID") } }],
}));
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const filters = state.filters;
	const entries: UiTableActiveFilter[] = [];
	if (filters.hash) entries.push({ key: "hash", label: t("Key Hash"), value: filters.hash, text: filters.hash, match: "exact" });
	if (filters.alias) entries.push({ key: "alias", label: t("Key Alias"), value: filters.alias, text: filters.alias, match: "fuzzy" });
	if (filters.team)
		entries.push({ key: "team", label: t("Team ID"), value: filters.team, text: teamLabel(filters.team), match: "exact" });
	if (filters.organization)
		entries.push({
			key: "organization",
			label: t("Organization ID"),
			value: filters.organization,
			text: organizationLabel(filters.organization),
			match: "exact",
		});
	if (filters.user) entries.push({ key: "user", label: t("User ID"), value: filters.user, text: filters.user, match: "exact" });
	return entries;
});
async function applyKeyFilters(entries: readonly UiTableActiveFilter[]) {
	const current = cancelSearch();
	const next = { ...state.filters };
	try {
		for (const entry of entries) {
			if ((entry.key === "alias" || entry.key === "hash") && /^sk-/i.test(entry.value.trim())) {
				next.hash = await safeKeySearch(entry.value);
				if (entry.key === "alias") next.alias = "";
			} else next[entry.key as keyof KeyFilters] = entry.value;
		}
	} catch {
		if (current === revision) searchFailed.value = true;
		return;
	}
	if (current === revision) void store.filter(next);
}
function removeKeyFilter(key: string): void {
	void store.filter({ ...state.filters, [key]: "" });
}
function applyKeyTimeRange(payload: { key: string; after: string; before: string } | null): void {
	void store.setTimeRange(payload as import("../support/VirtualKeyModels").KeyTimeRange | null);
}
/** 手机端没有表头，筛选与排序入口集中到工具条；两者都映射到同一份状态。 */
const mobileFilterFields = computed<readonly UiTableFilterField[]>(() => Object.values(filterFields.value).flat());
const mobileSortOptions = computed(() =>
	keyColumns
		.filter((column) => column.sortable)
		.flatMap((column) => [
			{ value: column.key + ":asc", label: column.label + " ↑" },
			{ value: column.key + ":desc", label: column.label + " ↓" },
		]),
);
const mobileSortValue = computed(() => (state.sortBy ? state.sortBy + ":" + state.sortOrder : ""));
function changeSort(value: unknown): void {
	const [key, order] = typeof value === "string" ? value.split(":") : [];
	if (!key || (order !== "asc" && order !== "desc")) return;
	void store.setSort(key, order);
}
function select(key: VirtualKey) {
	selected.value = key;
	detailOpen.value = true;
}
function canModify(key: VirtualKey) {
	return canModifyVirtualKey(
		key,
		auth.userRole.value,
		auth.state.session?.user_id || "",
		state.catalog.teams,
		auth.state.session?.can_modify_keys === true,
	);
}
function updated(response: Record<string, unknown>) {
	if (selected.value) selected.value = { ...selected.value, ...response };
	void store.refresh();
}
function created(response: Record<string, unknown>) {
	rememberCreatedKey(auth.state.session?.user_id || "", response);
	try {
		window.localStorage.removeItem("userData" + auth.state.session?.user_id);
	} catch {
		/* Storage can be unavailable. */
	}
	void store.refresh();
}
onMounted(async () => {
	if (!auth.state.session?.can_create_key) return;
	window.addEventListener("storage", store.onStorage);
	void store.refresh();
	await store.catalog();
	if (route.query.create === "true" || route.query.create_key === "true") createOpen.value = true;
});
onBeforeUnmount(() => {
	window.removeEventListener("storage", store.onStorage);
	cancelSearch();
	store.dispose();
});
</script>
<template>
	<UiAccessDenied
		v-if="auth.state.session && !auth.state.session.can_create_key"
		:message="t('Ask your proxy admin for access to create keys')"
	/>
	<div v-else class="vk-page ui-page-stack ui-page-stack--compact">
		<UiPageHeader :title="t('Virtual Keys')">
			<template #actions>
				<UiButton
					class="vk-refresh"
					:loading="state.refreshing"
					:aria-label="t('Refresh')"
					:title="t('Refresh')"
					@click="store.refresh"
					><template #icon><UiIcon name="SyncOutlined" class="vk-fetch-icon" /></template
				></UiButton>
				<UiButton v-if="auth.state.session?.can_create_key" variant="primary" @click="createOpen = true"
					><template #icon><UiLucideIcon name="Plus" :size="16" /></template>{{ t("Create key") }}</UiButton
				>
			</template>
		</UiPageHeader>
		<UiAlert v-if="state.error" type="error">
			{{ state.error }}
			<template #action
				><UiButton size="small" :loading="state.refreshing" @click="store.refresh">{{ t("Retry") }}</UiButton></template
			>
		</UiAlert>
		<UiAlert v-if="searchFailed" type="error">{{ t("Use an alias or a key ID. This browser cannot hash keys locally.") }}</UiAlert>
		<div class="vk-toolbar">
			<UiInput
				class="vk-search"
				type="search"
				autocomplete="off"
				:spellcheck="false"
				clearable
				:model-value="searchDraft"
				:placeholder="t('Search key alias or key ID')"
				:aria-label="t('Search keys')"
				@update:model-value="updateSearch"
				@keydown.enter="commitSearch"
				><template #prefix><UiIcon name="SearchOutlined" :size="14" /></template
			></UiInput>
		</div>
		<div v-if="compact" class="vk-mobile-only">
			<div class="vk-mobile-controls">
				<div class="vk-mobile-filter">
					<span class="vk-mobile-filter-label">{{ t("Filters") }}</span>
					<UiHeaderFilterButton
						:label="t('Keys')"
						:fields="mobileFilterFields"
						:active="activeFilters"
						@change="applyKeyFilters"
					/>
				</div>
				<UiSelect
					class="vk-mobile-sort"
					size="large"
					:model-value="mobileSortValue || null"
					:options="mobileSortOptions"
					:placeholder="t('Sort keys')"
					:aria-label="t('Sort keys')"
					@update:model-value="changeSort"
				/>
			</div>
			<UiActiveFilters v-if="activeFilters.length" :filters="activeFilters" @remove="removeKeyFilter" @clear="resetFilters" />
			<VirtualKeysCards
				:rows="state.rows"
				:catalog="state.catalog"
				:loading="state.loading"
				:empty-text="activeFilters.length ? t('No keys match the current filters') : t('No keys found')"
				:has-filters="activeFilters.length > 0 || Boolean(state.timeRange)"
				:can-create="auth.state.session?.can_create_key === true"
				:pending-token="state.pendingToken"
				:can-modify="canModify"
				@select="select"
				@toggle-enabled="store.toggleEnabled"
				@clear-filters="resetFilters"
				@create="createOpen = true"
			/>
		</div>
		<!-- 桌面时间筛选的草稿由表格维护。切至手机时保留已应用的筛选，直至用户清空。 -->
		<VirtualKeysTable
			v-if="!compact || state.timeRange"
			class="vk-table-desktop"
			:rows="state.rows"
			:catalog="state.catalog"
			:loading="state.loading"
			:sort-by="state.sortBy"
			:sort-order="state.sortOrder"
			:pending-token="state.pendingToken"
			:can-modify="canModify"
			:can-create="auth.state.session?.can_create_key === true"
			:filter-fields="filterFields"
			:active-filters="activeFilters"
			@select="select"
			@sort="store.sort"
			@filter-change="applyKeyFilters"
			@remove-filter="removeKeyFilter"
			@clear-filters="resetFilters"
			@time-range="applyKeyTimeRange"
			@toggle-enabled="store.toggleEnabled"
			@create="createOpen = true"
		/>
		<UiPagination
			compact
			show-total
			:model-value="state.page"
			:page-size="state.pageSize"
			:loading="state.loading"
			:total="state.total"
			@change="store.page($event)"
		/>
		<KeyCreateDialog
			v-if="createOpen"
			v-model:open="createOpen"
			:directory="state.catalogLoading ? undefined : state.catalog"
			:rows="state.rows"
			:prefill="prefill"
			@created="created"
		/>
		<KeyDetailDrawer
			v-if="selected"
			v-model:open="detailOpen"
			:key-data="selected"
			:catalog="state.catalog"
			@updated="updated"
			@deleted="store.refresh"
		/>
	</div>
</template>
