<script setup lang="ts">
import UiPagination from "@/features/platform/ui/UiPagination.vue";
import { t } from "@/features/platform/i18n/Locale";
import "./DeletedLogsStyles.css";
import { computed, onBeforeUnmount, onMounted } from "vue";
import { createDeletedLogsStore } from "../../stores/DeletedLogsStore";
import { deletedKeyColumns } from "../../support/DeletedLogColumnModels";
import type { DeletedKeyFilters } from "../../support/DeletedLogFilterModels";
import type { UiTableActiveFilter, UiTableFilterChoice, UiTableFilterField } from "../../../platform/support/UiTableFilterModels";
import { useApplicationStore } from "../../../application/stores/ApplicationStore";
import DeletedRecordsTableComponent from "./DeletedRecordsTableComponent.vue";
import { DATE_RANGE_PRESETS, useTimeRangeFilter } from "../../../platform/ui/useTimeRangeFilter";
const store = createDeletedLogsStore("keys");
const createdTime = useTimeRangeFilter<Record<string, unknown>>({
	key: "created_at",
	get label() {
		return t("Created At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (row) => row.created_at,
});
const deletedTime = useTimeRangeFilter<Record<string, unknown>>({
	key: "deleted_at",
	get label() {
		return t("Deleted At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (row) => row.deleted_at,
});
const timeFilters = [createdTime, deletedTime];
const application = useApplicationStore();
function teamLabel(id: string): string {
	const team = application.state.teams.find((item) => item.team_id === id);
	return team?.team_alias || id;
}
function teamChoices(term: string): UiTableFilterChoice[] {
	const query = term.trim().toLowerCase();
	return application.state.teams.flatMap((team) => {
		const alias = typeof team.team_alias === "string" ? team.team_alias : "";
		if (query && !team.team_id.toLowerCase().includes(query) && !alias.toLowerCase().includes(query)) return [];
		return [{ value: team.team_id, label: alias || team.team_id, description: alias ? team.team_id : undefined }];
	});
}
const filterFields = computed<Record<string, readonly UiTableFilterField[]>>(() => ({
	token: [{ key: "key_hash", label: t("Key Hash"), control: { kind: "text", placeholder: t("Filter key hash") } }],
	key_alias: [{ key: "key_alias", label: t("Key Alias"), control: { kind: "text", placeholder: t("Filter key alias") } }],
	team_alias: [
		{
			key: "team_id",
			label: t("Team ID"),
			control: {
				kind: "remote",
				placeholder: t("Search teams…"),
				initialOptions: teamChoices(""),
				search: async (term) => teamChoices(term),
			},
		},
	],
	user_id: [{ key: "user_id", label: t("User ID"), control: { kind: "text", placeholder: t("Filter user ID") } }],
}));
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const filters = store.state.filters;
	const entries: UiTableActiveFilter[] = [];
	if (filters.key_hash)
		entries.push({ key: "key_hash", label: t("Key Hash"), value: filters.key_hash, text: filters.key_hash, match: "exact" });
	if (filters.key_alias)
		entries.push({ key: "key_alias", label: t("Key Alias"), value: filters.key_alias, text: filters.key_alias, match: "fuzzy" });
	if (filters.team_id)
		entries.push({ key: "team_id", label: t("Team ID"), value: filters.team_id, text: teamLabel(filters.team_id), match: "exact" });
	if (filters.user_id)
		entries.push({ key: "user_id", label: t("User ID"), value: filters.user_id, text: filters.user_id, match: "exact" });
	return entries;
});
function applyFilters(entries: readonly UiTableActiveFilter[]): void {
	const next: Partial<DeletedKeyFilters> = {};
	for (const entry of entries) next[entry.key as keyof DeletedKeyFilters] = entry.value;
	store.applyFilters(next);
}
function removeFilter(key: string): void {
	store.applyFilters({ [key]: "" } as Partial<DeletedKeyFilters>);
}
function applyTimeRange(payload: { key: string; after: string; before: string } | null): void {
	if (payload === null) {
		store.applyFilters({ created_after: "", created_before: "", deleted_after: "", deleted_before: "" });
		return;
	}
	const prefix = payload.key === "deleted_at" ? "deleted" : "created";
	store.applyFilters({ [prefix + "_after"]: payload.after, [prefix + "_before"]: payload.before } as Partial<DeletedKeyFilters>);
}
onMounted(() => void store.load());
onBeforeUnmount(store.dispose);
</script>
<template>
	<div class="deleted-log-section">
		<DeletedRecordsTableComponent
			:rows="store.rows.value"
			:columns="deletedKeyColumns"
			:loading="store.state.loading || store.state.fetching"
			kind="keys"
			:filter-fields="filterFields"
			:active-filters="activeFilters"
			:time-filters="timeFilters"
			@filter-change="applyFilters"
			@time-range="applyTimeRange"
			@remove-filter="removeFilter"
			@clear-filters="store.clearFilters"
		/>
		<div class="deleted-log-pagination">
			<UiPagination
				compact
				show-total
				:loading="store.state.loading || store.state.fetching"
				:model-value="store.state.page"
				:page-count="store.pages.value"
				:page-size="50"
				:total="store.state.total"
				@change="store.page($event)"
			/>
		</div>
	</div>
</template>
