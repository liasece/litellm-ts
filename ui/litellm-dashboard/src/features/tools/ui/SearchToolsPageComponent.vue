<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import UiActiveFilters from "../../platform/ui/UiActiveFilters.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiHeaderFilterButton from "../../platform/ui/UiHeaderFilterButton.vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import { DATE_RANGE_PRESETS, useTimeRangeFilter } from "../../platform/ui/useTimeRangeFilter";
import type { TimeRangeSelection } from "../../platform/logic/TimeRangeLogic";
import UiTag from "../../platform/ui/UiTag.vue";
import AccessActionComponent from "../../access-control/ui/AccessActionComponent.vue";
import AccessDeleteDialogComponent from "../../access-control/ui/AccessDeleteDialogComponent.vue";
import AccessNoticeComponent from "../../access-control/ui/AccessNoticeComponent.vue";
import { objectValue } from "../../access-control/logic/ResourceDraftLogic";
import SearchToolFormDialogComponent from "./SearchToolFormDialogComponent.vue";
import SearchToolsCardsComponent from "./SearchToolsCardsComponent.vue";
import SearchToolDetailsComponent from "./SearchToolDetailsComponent.vue";
import ProviderLogo from "../../providers/ui/ProviderLogoComponent.vue";
import { createResourceStore } from "../../platform/stores/ResourceStore";
import { filterRowsByFields } from "../../platform/ui/UiTableFilterLogic";
import { sortTableRows } from "../../platform/ui/UiTableLogic";
import type { UiTableSort } from "../../platform/ui/UiTypes";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/ui/UiTableFilterModels";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { isAdminRole } from "../../identity/logic/UserRoleLogic";
import { searchToolsApi } from "../api/SearchToolsApi";
import type { SearchTool, SearchProvider } from "../support/SearchToolModels";
import "../../access-control/styles/AccessStyles.css";
import "../styles/ToolsStyles.css";
import "../styles/SearchToolsStyles.css";
const auth = useAuthenticationStore(),
	admin = computed(() => isAdminRole(auth.userRole.value)),
	store = createResourceStore(searchToolsApi.list),
	{ state, rows } = store,
	providers = ref<SearchProvider[]>([]),
	selected = ref<SearchTool | null>(null),
	editing = ref<SearchTool | null>(null),
	formOpen = ref(false),
	deleting = ref<SearchTool | null>(null);
function providerName(value: SearchTool) {
	return (
		providers.value.find((provider) => provider.provider_name === value.litellm_params.search_provider)?.ui_friendly_name ||
		value.litellm_params.search_provider ||
		"-"
	);
}
function providerLogo(value: SearchTool) {
	const name = value.litellm_params.search_provider;
	return name ? "/ui/assets/logos/" + name + ".png" : null;
}
const activeFilters = ref<UiTableActiveFilter[]>([]);
const createdTime = useTimeRangeFilter<Record<string, unknown>>({
	key: "created_at",
	get label() {
		return t("Created At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (row) => row.created_at,
});
const updatedTime = useTimeRangeFilter<Record<string, unknown>>({
	key: "updated_at",
	get label() {
		return t("Updated At");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (row) => row.updated_at,
});
const timeFilters = [createdTime, updatedTime];
const allFilters = computed(() => [
	...activeFilters.value,
	...timeFilters.map((filter) => filter.activeFilter).filter((entry): entry is UiTableActiveFilter => entry !== null),
]);
const toolIdFilter: readonly UiTableFilterField[] = [
	{
		key: "search_tool_id",
		get label() {
			return t("Search Tool ID");
		},
		control: {
			kind: "text",
			get placeholder() {
				return t("Filter search tool ID");
			},
		},
	},
];
const toolNameFilter: readonly UiTableFilterField[] = [
	{
		key: "search_tool_name",
		get label() {
			return t("Name");
		},
		control: {
			kind: "text",
			get placeholder() {
				return t("Filter search tool name");
			},
		},
	},
];
const providerFilter = computed<readonly UiTableFilterField[]>(() => [
	{
		key: "provider",
		label: t("Provider"),
		control: {
			kind: "select",
			searchable: true,
			options: providers.value.map((provider) => ({
				value: provider.provider_name,
				label: provider.ui_friendly_name || provider.provider_name,
			})),
		},
	},
]);
const columns = computed(() => [
	{ key: "search_tool_id", label: t("Search Tool ID"), width: 180, sortable: true, filters: toolIdFilter },
	{ key: "search_tool_name", label: t("Name"), width: 200, sortable: true, filters: toolNameFilter },
	{ key: "provider", label: t("Provider"), width: 160, sortable: true, filters: providerFilter.value },
	{ key: "created_at", label: t("Created At"), width: 140, sortable: true, initialSortOrder: "desc" as const, filterable: true },
	{ key: "updated_at", label: t("Updated At"), width: 140, sortable: true, initialSortOrder: "desc" as const, filterable: true },
	{ key: "source", label: t("Source"), width: 130 },
	{ key: "actions", label: t("Actions"), width: 120, sticky: "right" as const },
]);
/** 手机端卡片与表格共用同一份排序状态；默认保持接口顺序。 */
const sort = ref<UiTableSort>({ key: "created_at", order: "desc" });
const mobileFilterFields = computed<readonly UiTableFilterField[]>(() => [...toolIdFilter, ...toolNameFilter, ...providerFilter.value]);
const mobileSortOptions = computed(() =>
	columns.value
		.filter((column) => column.sortable)
		.flatMap((column) => [
			{ value: column.key + ":asc", label: column.label + " \u2191" },
			{ value: column.key + ":desc", label: column.label + " \u2193" },
		]),
);
const mobileSortValue = computed(() => (sort.value.key && sort.value.order ? sort.value.key + ":" + sort.value.order : ""));
function changeSort(value: unknown): void {
	const [key, order] = typeof value === "string" ? value.split(":") : [];
	if (!key || (order !== "asc" && order !== "desc")) return;
	sort.value = { key, order };
}
const filteredRows = computed(() => {
	const rowsByFields = filterRowsByFields(rows.value, activeFilters.value, (row, key) =>
		key === "provider" ? objectValue(row.litellm_params).search_provider : row[key],
	);
	return updatedTime.filterRows(createdTime.filterRows(rowsByFields));
});
const cardRows = computed(() => sortTableRows(filteredRows.value, columns.value, sort.value) as SearchTool[]);
const emptyText = computed(() => (allFilters.value.length ? t("No records match the current filters") : t("No search tools configured")));
function applyToolFilters(entries: readonly UiTableActiveFilter[]): void {
	const next = activeFilters.value.filter((filter) => !entries.some((entry) => entry.key === filter.key));
	for (const entry of entries) {
		if (entry.value.trim()) next.push({ ...entry, value: entry.value.trim(), text: entry.text || entry.value.trim() });
	}
	activeFilters.value = next;
}
function removeToolFilter(key: string): void {
	const time = timeFilters.find((filter) => filter.key === key);
	if (time?.clear()) return;
	activeFilters.value = activeFilters.value.filter((filter) => filter.key !== key);
}
function clearToolFilters(): void {
	activeFilters.value = [];
	timeFilters.forEach((filter) => filter.clear());
}
function applyTime(filter: { apply(value: TimeRangeSelection): void }, value: TimeRangeSelection, close: () => void): void {
	filter.apply(value);
	close();
}
function slotClose(slot: unknown): () => void {
	return (slot as { close?: () => void }).close ?? (() => {});
}
function tool(row: Record<string, unknown>) {
	return row as SearchTool;
}
function edit(item: SearchTool) {
	selected.value = item;
	editing.value = item;
	formOpen.value = true;
}
function formChanged() {
	if (editing.value) selected.value = null;
	void store.refresh();
}
function formClosed() {
	if (editing.value) selected.value = null;
	editing.value = null;
}
const deleteInfo = computed(() =>
	deleting.value
		? [
				{ label: t("Name"), value: deleting.value.search_tool_name },
				{ label: "ID", value: deleting.value.search_tool_id, code: true },
				{
					label: t("Provider"),
					value:
						providers.value.find((p) => p.provider_name === deleting.value?.litellm_params.search_provider)?.ui_friendly_name ||
						deleting.value.litellm_params.search_provider,
				},
				{ label: t("Description"), value: deleting.value.search_tool_info?.description || "-" },
			]
		: [],
);
async function remove() {
	const id = deleting.value?.search_tool_id;
	if (!id) return;
	if (await store.run(() => searchToolsApi.delete(id), t("Deleted search tool successfully"))) deleting.value = null;
}
onMounted(() => {
	void store.refresh();
	void searchToolsApi
		.providers()
		.then((value) => {
			providers.value = value;
		})
		.catch((error) => {
			state.error = error instanceof Error ? error.message : t("Failed to fetch search providers");
		});
});
onBeforeUnmount(store.dispose);
</script>
<template>
	<div class="ui-page-stack tools-search-page">
		<AccessNoticeComponent :error="state.error" :message="state.message" />
		<UiPageHeader :title="t('Search Tools')">
			<template #description>{{ t("Configure and manage your search providers") }}</template>
			<template v-if="admin" #actions>
				<UiButton
					class="tools-search-add"
					appearance="tremor"
					variant="primary"
					@click="
						editing = null;
						formOpen = true;
					"
					>{{ t("+ Add New Search Tool") }}</UiButton
				>
			</template>
		</UiPageHeader>
		<SearchToolDetailsComponent
			v-if="selected"
			:tool="selected"
			:providers="providers"
			@back="
				selected = null;
				store.refresh();
			"
			@error="state.error = $event"
			@notice="state.message = $event"
		/>
		<div v-if="!selected" class="tools-mobile-only">
			<div class="tools-mobile-controls">
				<UiHeaderFilterButton
					:button-text="t('Filters')"
					:label="t('Search tools')"
					:fields="mobileFilterFields"
					:active="activeFilters"
					@change="applyToolFilters"
				/>
				<UiSelect
					class="tools-mobile-sort"
					size="large"
					:model-value="mobileSortValue || null"
					:options="mobileSortOptions"
					:placeholder="t('Sort search tools')"
					:aria-label="t('Sort search tools')"
					@update:model-value="changeSort"
				/>
				<UiHeaderFilterButton
					:button-text="t('Created at')"
					:label="t('Created at')"
					:fields="[]"
					:active="createdTime.activeFilter ? [createdTime.activeFilter] : []"
				>
					<template #default="{ close }">
						<UiTimeRangeFilter
							:start-time="createdTime.current.startTime"
							:end-time="createdTime.current.endTime"
							:start-unbounded="createdTime.current.startUnbounded"
							:end-unbounded="createdTime.current.endUnbounded"
							:preset="createdTime.current.preset"
							:presets="DATE_RANGE_PRESETS"
							:title="t('Created at')"
							@apply="applyTime(createdTime, $event, close)"
							@dismiss="close()"
						/>
					</template>
				</UiHeaderFilterButton>
				<UiHeaderFilterButton
					:button-text="t('Updated at')"
					:label="t('Updated at')"
					:fields="[]"
					:active="updatedTime.activeFilter ? [updatedTime.activeFilter] : []"
				>
					<template #default="{ close }">
						<UiTimeRangeFilter
							:start-time="updatedTime.current.startTime"
							:end-time="updatedTime.current.endTime"
							:start-unbounded="updatedTime.current.startUnbounded"
							:end-unbounded="updatedTime.current.endUnbounded"
							:preset="updatedTime.current.preset"
							:presets="DATE_RANGE_PRESETS"
							:title="t('Updated at')"
							@apply="applyTime(updatedTime, $event, close)"
							@dismiss="close()"
						/>
					</template>
				</UiHeaderFilterButton>
			</div>
			<UiActiveFilters v-if="allFilters.length" :filters="allFilters" @remove="removeToolFilter" @clear="clearToolFilters" />
			<div v-if="state.loading" class="tools-cards-state">{{ t("Loading search tools...") }}</div>
			<div v-else-if="!cardRows.length" class="tools-cards-state">{{ emptyText }}</div>
			<SearchToolsCardsComponent
				v-else
				:rows="cardRows"
				:providers="providers"
				@select="selected = $event"
				@edit="edit"
				@delete="deleting = $event"
			/>
		</div>
		<UiTable
			v-if="!selected"
			class="tools-search-table tools-search-desktop"
			:sort-by="sort.key || undefined"
			:sort-order="sort.order ?? 'asc'"
			@sort="sort = $event"
			:columns="columns"
			:rows="filteredRows"
			row-key="search_tool_id"
			fixed-layout
			:loading="state.loading"
			row-clickable
			:active-filters="allFilters"
			@row-click="selected = tool($event)"
			@filter-change="applyToolFilters"
			@remove-filter="removeToolFilter"
			@clear-filters="clearToolFilters"
		>
			<template #filter-created_at="slotProps">
				<UiTimeRangeFilter
					:start-time="createdTime.current.startTime"
					:end-time="createdTime.current.endTime"
					:start-unbounded="createdTime.current.startUnbounded"
					:end-unbounded="createdTime.current.endUnbounded"
					:preset="createdTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Created at')"
					@apply="applyTime(createdTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/>
			</template>
			<template #filter-updated_at="slotProps">
				<UiTimeRangeFilter
					:start-time="updatedTime.current.startTime"
					:end-time="updatedTime.current.endTime"
					:start-unbounded="updatedTime.current.startUnbounded"
					:end-unbounded="updatedTime.current.endUnbounded"
					:preset="updatedTime.current.preset"
					:presets="DATE_RANGE_PRESETS"
					:title="t('Updated at')"
					@apply="applyTime(updatedTime, $event, slotClose(slotProps))"
					@dismiss="slotClose(slotProps)()"
				/> </template
			><template #cell-search_tool_id="{ row }"
				><span v-if="tool(row).is_from_config">-</span
				><button v-else class="tools-resource-id" @click="selected = tool(row)">{{ tool(row).search_tool_id }}</button></template
			><template #cell-search_tool_name="{ value }"
				><span style="font-weight: 500">{{ value }}</span></template
			><template #cell-provider="{ row }"
				><span class="tools-provider-cell"
					><ProviderLogo :provider="providerName(tool(row))" :logo="providerLogo(tool(row))" />{{ providerName(tool(row)) }}</span
				></template
			><template v-for="key in ['created_at', 'updated_at']" :key="key" #[`cell-${key}`]="{ value }"
				><span class="tools-search-date">{{ value ? new Date(String(value)).toLocaleDateString() : "-" }}</span></template
			><template #cell-source="{ row }"
				><UiTag :color="tool(row).is_from_config ? 'default' : 'blue'">{{
					tool(row).is_from_config ? t("Config") : "DB"
				}}</UiTag></template
			><template #cell-actions="{ row }"
				><div class="tools-tags">
					<AccessActionComponent
						name="SquarePen"
						:label="
							tool(row).is_from_config
								? t('Config search tool cannot be edited on the dashboard. Please edit it from the config file.')
								: t('Edit search tool')
						"
						:disabled="tool(row).is_from_config"
						@click="edit(tool(row))"
					/><AccessActionComponent
						name="Trash2"
						:label="
							tool(row).is_from_config
								? t('Config search tool cannot be deleted on the dashboard. Please delete it from the config file.')
								: t('Delete search tool')
						"
						:disabled="tool(row).is_from_config"
						@click="deleting = tool(row)"
					/></div></template
			><template #empty>{{ emptyText }}</template></UiTable
		><SearchToolFormDialogComponent
			v-model:open="formOpen"
			:tool="editing"
			:providers="providers"
			@saved="formChanged"
			@notice="state.message = $event"
			@error="state.error = $event"
			@update:open="!$event && formClosed()"
		/><AccessDeleteDialogComponent
			:open="Boolean(deleting)"
			:title="t('Delete Search Tool')"
			:message="t('Are you sure you want to delete this search tool? This action cannot be undone.')"
			:information-title="t('Search Tool Information')"
			:information="deleteInfo"
			:pending="state.pending"
			@update:open="!$event && (deleting = null)"
			@confirm="remove"
		/>
	</div>
</template>
