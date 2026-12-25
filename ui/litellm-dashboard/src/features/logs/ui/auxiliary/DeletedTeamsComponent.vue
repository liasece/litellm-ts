<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import "./DeletedLogsStyles.css";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { createDeletedLogsStore } from "../../stores/DeletedLogsStore";
import { deletedTeamColumns } from "../../support/DeletedLogColumnModels";
import { filterRowsByFields } from "../../../platform/ui/UiTableFilterLogic";
import type { UiTableActiveFilter, UiTableFilterField } from "../../../platform/support/UiTableFilterModels";
import DeletedRecordsTableComponent from "./DeletedRecordsTableComponent.vue";
import { DATE_RANGE_PRESETS, useTimeRangeFilter } from "../../../platform/ui/useTimeRangeFilter";
const store = createDeletedLogsStore("teams");
const activeFilters = ref<UiTableActiveFilter[]>([]);
const createdTime = useTimeRangeFilter<Record<string, unknown>>({
	key: "created_at",
	get label() {
		return t("Created");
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
const filterFields = computed<Record<string, readonly UiTableFilterField[]>>(() => ({
	team_alias: [{ key: "team_alias", label: t("Team Alias"), control: { kind: "text", placeholder: t("Filter team alias") } }],
	team_id: [{ key: "team_id", label: t("Team ID"), control: { kind: "text", placeholder: t("Filter team ID") } }],
	organization_id: [
		{ key: "organization_id", label: t("Organization"), control: { kind: "text", placeholder: t("Filter organization ID") } },
	],
	deleted_by: [{ key: "deleted_by", label: t("Deleted By"), control: { kind: "text", placeholder: t("Filter deleted by") } }],
}));
const filteredRows = computed(() =>
	deletedTime.filterRows(createdTime.filterRows(filterRowsByFields(store.rows.value, activeFilters.value, (row, key) => row[key]))),
);
function applyFilters(entries: readonly UiTableActiveFilter[]): void {
	const next = activeFilters.value.filter((filter) => !entries.some((entry) => entry.key === filter.key));
	for (const entry of entries) {
		if (entry.value.trim()) next.push({ ...entry, value: entry.value.trim(), text: entry.text || entry.value.trim() });
	}
	activeFilters.value = next;
}
function removeFilter(key: string): void {
	activeFilters.value = activeFilters.value.filter((filter) => filter.key !== key);
}
function clearFilters(): void {
	activeFilters.value = [];
}
onMounted(() => void store.load());
onBeforeUnmount(store.dispose);
</script>
<template>
	<div class="deleted-log-section">
		<div class="deleted-log-header">
			<span v-if="store.state.loading || store.state.fetching">{{ t("Loading...") }}</span
			><span v-else
				>{{ t("Showing") }} {{ filteredRows.length }} {{ t("team") }}{{ filteredRows.length === 1 ? "" : "s"
				}}<template v-if="activeFilters.length"> of {{ store.rows.value.length }}</template></span
			>
		</div>
		<DeletedRecordsTableComponent
			:rows="filteredRows"
			:columns="deletedTeamColumns"
			:loading="store.state.loading || store.state.fetching"
			kind="teams"
			:filter-fields="filterFields"
			:active-filters="activeFilters"
			:time-filters="timeFilters"
			@filter-change="applyFilters"
			@remove-filter="removeFilter"
			@clear-filters="clearFilters"
		/>
	</div>
</template>
