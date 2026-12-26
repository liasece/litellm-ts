<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import VirtualKeysTableComponent from "../../virtual-keys/ui/VirtualKeysTableComponent.vue";
import KeyDetailDrawerComponent from "../../virtual-keys/ui/KeyDetailDrawerComponent.vue";
import UiPagination from "../../platform/ui/UiPagination.vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import { keySearchFilters, safeKeySearch } from "../../virtual-keys/logic/KeySearchLogic";
import { createVirtualKeysStore } from "../../virtual-keys/stores/VirtualKeysStore";
import { type KeyTimeRange, type VirtualKey } from "../../virtual-keys/support/VirtualKeyModels";
import type { AccessTeam } from "../support/AccessModels";
const props = defineProps<{ team: AccessTeam }>();
const store = createVirtualKeysStore(),
	{ state } = store,
	catalog = computed(() => state.catalog),
	selected = ref<VirtualKey | null>(null),
	detailOpen = ref(false);
state.filters.team = props.team.team_id;
const filterFields = computed<Record<string, readonly UiTableFilterField[]>>(() => ({
	key_alias: [{ key: "alias", label: t("Key Alias"), control: { kind: "text", placeholder: t("Filter key alias") } }],
	organization_alias: [
		{ key: "organization", label: t("Organization ID"), control: { kind: "text", placeholder: t("Filter organization ID") } },
	],
	user_id: [{ key: "user", label: t("User ID"), control: { kind: "text", placeholder: t("Filter user ID") } }],
}));
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const filters = state.filters;
	const entries: UiTableActiveFilter[] = [];
	if (filters.organization)
		entries.push({
			key: "organization",
			label: t("Organization ID"),
			value: filters.organization,
			text: filters.organization,
			match: "exact",
		});
	if (filters.hash) entries.push({ key: "hash", label: t("Key Hash"), value: filters.hash, text: filters.hash, match: "exact" });
	if (filters.alias) entries.push({ key: "alias", label: t("Key Alias"), value: filters.alias, text: filters.alias, match: "fuzzy" });
	if (filters.user) entries.push({ key: "user", label: t("User ID"), value: filters.user, text: filters.user, match: "exact" });
	return entries;
});
let filterRevision = 0;
async function applyFilters(entries: readonly UiTableActiveFilter[]): Promise<void> {
	const revision = ++filterRevision;
	let next = { ...state.filters };
	for (const entry of entries) {
		if (entry.key === "alias") {
			try {
				next = keySearchFilters(next, await safeKeySearch(entry.value));
			} catch {
				if (revision !== filterRevision) return;
				state.error = t("Use an alias or a key ID. This browser cannot hash keys locally.");
				return;
			}
		} else if (entry.key === "organization" || entry.key === "user") next[entry.key] = entry.value;
	}
	if (revision === filterRevision) void store.filter(next);
}
function setTimeRange(range: { key: string; after: string; before: string } | null) {
	void store.setTimeRange(range as KeyTimeRange | null);
}
function removeFilter(key: string): void {
	filterRevision++;
	void store.filter({ ...state.filters, [key]: "" });
}
function clearFilters(): void {
	filterRevision++;
	void store.resetFilters(props.team.team_id);
}
function select(key: VirtualKey) {
	selected.value = key;
	detailOpen.value = true;
}
onMounted(() => {
	void store.refresh();
	void store.catalog();
	window.addEventListener("storage", store.onStorage);
});
onBeforeUnmount(() => {
	filterRevision++;
	window.removeEventListener("storage", store.onStorage);
	store.dispose();
});
</script>
<template>
	<section class="access-team-keys">
		<AccessNoticeComponent :error="state.error" :message="state.message" />
		<VirtualKeysTableComponent
			:rows="state.rows"
			:catalog="catalog"
			:loading="state.loading"
			:sort-by="state.sortBy"
			:sort-order="state.sortOrder"
			:can-modify="() => false"
			:pending-token="state.pendingToken"
			scope="team"
			:filter-fields="filterFields"
			:active-filters="activeFilters"
			@select="select"
			@sort="store.sort"
			@time-range="setTimeRange"
			@filter-change="applyFilters"
			@remove-filter="removeFilter"
			@clear-filters="clearFilters"
		/><KeyDetailDrawerComponent
			v-model:open="detailOpen"
			:team-id="team.team_id"
			:key-data="selected"
			:catalog="catalog"
			@updated="store.refresh"
			@deleted="store.refresh"
		/>
		<UiPagination :model-value="state.page" :total="state.total" :page-size="50" @change="store.page($event)" />
	</section>
</template>
