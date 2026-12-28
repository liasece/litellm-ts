<script setup lang="ts">
import UiPagination from "../../platform/ui/UiPagination.vue";
import { dashboardHref } from "../../application/logic/NavigationLogic";
import { useCompactViewport } from "../../platform/logic/CompactViewport";
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref, shallowReactive, watch } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiActiveFilters from "../../platform/ui/UiActiveFilters.vue";
import UiCheckbox from "../../platform/ui/UiCheckbox.vue";
import UiHeaderFilterButton from "../../platform/ui/UiHeaderFilterButton.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiHeroIcon from "../../platform/ui/UiHeroIcon.vue";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import ModelCooldownBadge from "./ModelCooldownBadgeComponent.vue";
import ModelHealthBadge from "./ModelHealthBadgeComponent.vue";
import ModelListCards from "./ModelListCardsComponent.vue";
import ModelListEmptyState from "./ModelListEmptyStateComponent.vue";
import ModelListToolbar from "./ModelListToolbarComponent.vue";
import ModelCompareDialog from "./ModelCompareDialogComponent.vue";
import ModelFamilyLabel from "../../providers/ui/ModelFamilyLabelComponent.vue";
import ModelCostCell from "./ModelCostCellComponent.vue";
import ModelCredentialCell from "./ModelCredentialCellComponent.vue";
import ModelRouteName from "./ModelRouteNameComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import UpstreamModelHint from "./UpstreamModelHintComponent.vue";
import { formatTokenCount } from "../support/UpstreamModelInfoModels";
import { deploymentIconProps, modelDisplayName } from "../logic/ModelDataLogic";
import { familyOfModel, groupByModelFamily, type ModelFamilyGroup } from "../../providers/logic/ModelFamilyGrouping";
import { countHealthBuckets, matchesHealthFilter, type ModelHealthFilter } from "../logic/ModelListFilterLogic";
import { MAX_COMPARE_DEPLOYMENTS, toggleCompareSelection } from "../logic/ModelCompareLogic";
import { modelString, modelStrings, type ModelCatalog, type DisplayProxyModel } from "../support/ModelModels";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import type { UiTableColumn, UiTableRow, UiTableSort } from "../../platform/support/UiTypes";
import type { ModelsStore } from "../stores/ModelsStore";
import type { ModelHealthStore } from "../stores/ModelHealthStore";
const compact = useCompactViewport("(max-width: 640px)");
const props = defineProps<{
	store: ModelsStore;
	catalog: ModelCatalog;
	health: ModelHealthStore;
	admin: boolean;
	userId: string;
	/** 订阅账号页的 `/ui` 前缀；订阅部署的 Credentials 列链到对应 Provider 的账号。 */
	subscriptionsBase?: string;
	/** 当前角色能否新增模型；无数据时的恢复入口复用同一条权限判断。 */
	canAdd?: boolean;
}>();
const emit = defineEmits<{
	select: [id: string];
	fallback: [model: DisplayProxyModel];
	override: [model: DisplayProxyModel];
	convert: [model: DisplayProxyModel];
	delete: [model: DisplayProxyModel];
	settings: [];
	credential: [name: string];

	add: [];
}>();
/** 服务端分页结果；分组、访问组与运行态健康筛选都在这一层之上去看同一份行。 */
const loadedRows = props.store.displayed();
const healthFilter = ref<ModelHealthFilter>("all");
const compareIds = ref<string[]>([]);
const compareOpen = ref(false);
const compareRejected = ref(false);
const healthCounts = computed(() => countHealthBuckets(loadedRows.value, props.health.state.statuses));
const rows = computed(() => loadedRows.value.filter((model) => matchesHealthFilter(healthStatusOf(model), healthFilter.value)));
/** 对照可以跨分页保留选择，所以按 id 缓存部署快照；当前页再次出现时用最新快照更新冷却和价格。 */
const compareCache = shallowReactive(new Map<string, DisplayProxyModel>());
const compareModels = computed(() =>
	compareIds.value.map((id) => compareCache.get(id)).filter((model): model is DisplayProxyModel => model !== undefined),
);
watch(
	loadedRows,
	(list) => {
		for (const model of list) {
			const id = modelRowKeyOf(model);
			if (compareIds.value.includes(id)) compareCache.set(id, model);
		}
	},
	{ immediate: true },
);
function healthStatusOf(model: DisplayProxyModel) {
	const state = props.health.state.statuses[modelString(model.model_info.id)];
	return state?.loading ? "checking" : state?.status;
}
function modelRowKeyOf(model: DisplayProxyModel): string {
	return String(model.model_info.id ?? model.model_name);
}
function toggleCompare(model: DisplayProxyModel): void {
	const key = modelRowKeyOf(model);
	const result = toggleCompareSelection(compareIds.value, key);
	compareIds.value = result.ids;
	compareRejected.value = result.rejected;
	if (result.ids.includes(key)) compareCache.set(key, model);
	else compareCache.delete(key);
}

const compareActive = ref(false);
function toggleCompareMode(): void {
	compareActive.value = !compareActive.value;
	if (!compareActive.value) clearSelection();
}
/** 清空已选部署但保留对照模式，方便继续挑下一组。 */
function clearSelection(): void {
	compareIds.value = [];
	compareCache.clear();
	compareRejected.value = false;
	compareOpen.value = false;
}
watch([() => props.store.state.team, () => props.store.state.viewMode], clearSelection);
function openComparison(): void {
	if (compareIds.value.length < 2) return;
	compareOpen.value = true;
}
function removeCompare(id: string): void {
	compareIds.value = compareIds.value.filter((value) => value !== id);
	compareCache.delete(id);
	compareRejected.value = false;
	if (compareIds.value.length < 2) compareOpen.value = false;
}
function onSearch(value: string): void {
	props.store.search(value);
}
function setHealthFilter(value: ModelHealthFilter): void {
	healthFilter.value = value;
}
function clearAllFilters(): void {
	healthFilter.value = "all";
	props.store.clearFilters();
}
/**
 * 转换会把这条模型换成别名，先写别名再删部署，所以既要有可删的库内部署，
 * 也要有写路由配置的权限；配置模型（db_model 为 false）只能回配置文件处理。
 */
function convertible(model: DisplayProxyModel): boolean {
	return props.admin && model.model_info.db_model !== false && Boolean(modelString(model.model_info.override_model_name));
}
interface ModelColumn {
	key: string;
	label: string;
	/** 列宽下限：表头单行放得下、常规内容不截断；容器更宽时各列按下限等比放大。 */
	minWidth: number;
	sortable?: boolean;
	filters?: readonly UiTableFilterField[];
	tooltip?: string;
	sticky?: "left" | "right";
}
const columns: readonly ModelColumn[] = [
	// 下限按每列最长的真实内容与单行表头定：Costs 要放下三个价格芯片，
	// 而 Fallback / Override 常常只有「-」，按内容最长的列反而留下大块空白。
	{
		key: "model_name",
		sticky: "left",
		get label() {
			return t("Model Information");
		},
		minWidth: 230,
		sortable: true,
	},
	{
		key: "health",
		get label() {
			return t("Health Status");
		},
		minWidth: 134,
	},
	{
		key: "input_cost",
		get label() {
			return t("Costs");
		},
		// 峰谷模型每格两排：档位标签 + 三个价格芯片；下限按最长内容（含标签）定。
		minWidth: 330,
		sortable: true,
		get tooltip() {
			return t(
				"Cost per 1M tokens: input, output and cache read. Models with peak pricing show the off-peak and peak rows. The database icon appears when a price came from the upstream model info.",
			);
		},
	},
	{
		key: "limits",
		get label() {
			return t("Limits");
		},
		minWidth: 126,
		get tooltip() {
			return t("Context window and max output tokens. Hover the database icon to see the values the upstream reported.");
		},
	},
	{
		key: "model_info.id",
		get label() {
			return t("Model ID");
		},
		minWidth: 118,
	},
	{
		key: "credentials",
		get label() {
			return t("Credentials");
		},
		minWidth: 134,
		get tooltip() {
			return t(
				"Reusable: A saved credential is attached to this model. Subscription: the provider account is managed on the Subscriptions page. Manual: Credentials are configured directly on the model.",
			);
		},
	},
	{
		key: "cooldown",
		get label() {
			return t("Cooldown");
		},
		minWidth: 128,
		get tooltip() {
			return t(
				"Active fallback cooldown after a failed request. The remaining time counts down until the deployment can be routed to again.",
			);
		},
	},
	{
		key: "fallback",
		get label() {
			return t("Fallback");
		},
		minWidth: 152,
	},
	{
		key: "override",
		get label() {
			return t("Model Override");
		},
		minWidth: 126,
	},
	{
		key: "access_groups",
		get label() {
			return t("Access Group");
		},
		minWidth: 142,
	},
	{
		key: "actions",
		get label() {
			return t("Actions");
		},
		minWidth: 88,
		sticky: "right",
	},
];
const groups = computed(() => [...new Set(props.store.state.rows.map((model) => model.model_name))].sort());
const accessGroups = computed(() => [...new Set(props.store.state.rows.flatMap((model) => model.model_info.access_groups ?? []))].sort());
const modelColumnFilters = computed<readonly UiTableFilterField[]>(() => [
	{
		key: "group",
		label: t("Public Model Name"),
		control: {
			kind: "select",
			searchable: true,
			options: [
				{ value: "wildcard", label: t("Wildcard Models (*)") },
				...groups.value.map((group) => ({ value: group, label: group })),
			],
		},
	},
]);
const accessGroupFilters = computed<readonly UiTableFilterField[]>(() => [
	{
		key: "accessGroup",
		label: t("Access Group"),
		control: {
			kind: "select",
			searchable: true,
			options: accessGroups.value.map((group) => ({ value: group, label: group })),
		},
	},
]);
/** 手机端没有表头：筛选与排序入口移到工具条，数据与列定义保持同一来源。 */
const mobileFilterFields = computed<readonly UiTableFilterField[]>(() => [
	...modelColumnFilters.value,
	...accessGroupFilters.value,
	{
		key: "health",
		label: t("Health Status"),
		control: {
			kind: "select",
			options: [
				{ value: "healthy", label: t("Healthy") },
				{ value: "unhealthy", label: t("Unhealthy") },
				{ value: "checking", label: t("Checking") },
				{ value: "unknown", label: t("Not checked") },
			],
		},
	},
]);
const mobileSortOptions = computed(() => [
	{
		value: "model_name:asc",
		get label() {
			return t("Model Name ↑");
		},
	},
	{
		value: "model_name:desc",
		get label() {
			return t("Model Name ↓");
		},
	},
	{
		value: "costs:asc",
		get label() {
			return t("Costs ↑");
		},
	},
	{
		value: "costs:desc",
		get label() {
			return t("Costs ↓");
		},
	},
]);
const mobileSortValue = computed(() =>
	props.store.state.sortBy ? (props.store.state.sortBy === "costs" ? "costs" : "model_name") + ":" + props.store.state.sortOrder : "",
);
function changeMobileSort(value: unknown): void {
	const [key, order] = typeof value === "string" ? value.split(":") : [];
	if (!key || (order !== "asc" && order !== "desc")) return;
	props.store.setSort(key === "costs" ? "input_cost" : key, order);
}
const tableColumns = computed<readonly UiTableColumn[]>(() => [
	...(compareActive.value
		? [
				{
					key: "compare",
					get label() {
						return t("Compare");
					},
					minWidth: 44,
				},
			]
		: []),
	...columns.map(
		(column): UiTableColumn => ({
			key: column.key,
			label: column.label,
			minWidth: column.minWidth,
			sortable: column.sortable,
			initialSortOrder: column.key === "input_cost" ? "desc" : "asc",
			tooltip: column.tooltip,
			sticky: column.sticky,
			filters:
				column.key === "model_name"
					? modelColumnFilters.value
					: column.key === "access_groups"
						? accessGroupFilters.value
						: undefined,
		}),
	),
]);

/** 健康筛选来自运行态而不是行数据，所以单独成为一个可移除条件；其余筛选仍由表格列拥有。 */
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const entries: UiTableActiveFilter[] = [];
	if (props.store.state.search)
		entries.push({
			key: "search",
			label: t("Model Name"),
			value: props.store.state.search,
			text: props.store.state.search,
			match: "fuzzy",
		});
	if (props.store.state.group !== "all")
		entries.push({
			key: "group",
			label: t("Public Model Name"),
			value: props.store.state.group,
			text: props.store.state.group === "wildcard" ? t("Wildcard Models (*)") : props.store.state.group,
			match: "exact",
			...(props.store.state.group === "wildcard" ? {} : { iconKey: props.store.state.group }),
		});
	if (props.store.state.accessGroup)
		entries.push({
			key: "accessGroup",
			label: t("Access Group"),
			value: props.store.state.accessGroup,
			text: props.store.state.accessGroup,
			match: "exact",
		});
	if (healthFilter.value !== "all")
		entries.push({
			key: "health",
			label: t("Health Status"),
			value: healthFilter.value,
			text: healthFilterText(healthFilter.value),
			match: "exact",
		});
	return entries;
});
const sortKey = computed(() => (props.store.state.sortBy === "costs" ? "input_cost" : props.store.state.sortBy));
/**
 * 列表按品牌家族成组排布：未识别品牌的条目在最前，其余按家族名排序，组内保留服务端排序。
 * 分页是服务端行为，所以分组范围是当前页。
 */
const familyGroups = computed<ModelFamilyGroup<DisplayProxyModel>[]>(() =>
	groupByModelFamily(rows.value, (model) => {
		const identity = deploymentIconProps(model);
		return familyOfModel(identity.model, identity.baseModel);
	}),
);
const familyByRowKey = computed(
	() => new Map(familyGroups.value.map((group) => [String(group.items[0].model_info.id ?? group.items[0].model_name), group])),
);
function familyBand(row: UiTableRow): ModelFamilyGroup<DisplayProxyModel> | undefined {
	return familyByRowKey.value.get(modelRowKey(row));
}
const orderedRows = computed<readonly DisplayProxyModel[]>(() => familyGroups.value.flatMap((group) => group.items));
const tableRows = computed<readonly UiTableRow[]>(() => orderedRows.value as unknown as readonly UiTableRow[]);
function healthFilterText(value: ModelHealthFilter): string {
	if (value === "healthy") return t("Healthy");
	if (value === "unhealthy") return t("Unhealthy");
	if (value === "checking") return t("Checking");
	return t("Not checked");
}
function applyModelFilters(entries: readonly UiTableActiveFilter[]): void {
	for (const entry of entries) {
		if (entry.key === "search") props.store.search(entry.value);
		if (entry.key === "group") props.store.setGroup(entry.value || "all");
		if (entry.key === "accessGroup") props.store.setAccessGroup(entry.value);
		if (entry.key === "health")
			healthFilter.value =
				entry.value === "healthy" || entry.value === "unhealthy" || entry.value === "checking" || entry.value === "unknown"
					? entry.value
					: "all";
	}
}
function removeModelFilter(key: string): void {
	if (key === "search") props.store.search("");
	if (key === "group") props.store.setGroup("all");
	if (key === "accessGroup") props.store.setAccessGroup("");
	if (key === "health") healthFilter.value = "all";
}
const teamOptions = computed(() => [
	{ value: "personal", label: t("Personal") },
	...props.catalog.teams.map((team) => ({ value: team.team_id, label: team.team_alias || team.team_id })),
]);
const teamName = computed(() =>
	props.store.state.team === "personal"
		? t("Personal")
		: props.catalog.teams.find((team) => team.team_id === props.store.state.team)?.team_alias || props.store.state.team,
);
function changeSort(next: UiTableSort): void {
	props.store.setSort(next.key, next.order);
}
function modelRow(row: UiTableRow): DisplayProxyModel {
	return row as unknown as DisplayProxyModel;
}
function modelRowKey(row: UiTableRow): string {
	const model = modelRow(row);
	return String(model.model_info.id ?? model.model_name);
}
function toggleExpanded(id: string) {
	props.store.toggleExpanded(id);
}
function fallbackNames(model: DisplayProxyModel) {
	return modelStrings(model.model_info.fallbacks);
}
function select(model: DisplayProxyModel) {
	const id = model.model_info.id;
	if (id) emit("select", id);
}
function copy(value: string) {
	void copyText(value).catch(() => undefined);
}
async function all() {
	await props.health.all();
}
</script>
<template>
	<section class="model-list-card">
		<div class="model-scope">
			<div class="model-scope__row">
				<div class="model-scope__choice">
					<label>{{ t("Current Team:") }}</label>
					<div class="model-team-select">
						<UiSelect
							:model-value="store.state.team"
							:options="teamOptions"
							:aria-label="t('Current Team')"
							@update:model-value="store.team(modelString($event))"
						>
							<template #selected="{ option }"
								><span
									class="model-choice-dot"
									:class="option.value === 'personal' ? 'model-dot-blue' : 'model-dot-green'"
								/>{{ option.label }}</template
							>
							<template #option="{ option }"
								><span
									class="model-choice-dot"
									:class="option.value === 'personal' ? 'model-dot-blue' : 'model-dot-green'"
								/>{{ option.label }}</template
							>
						</UiSelect>
					</div>
				</div>
				<div class="model-scope__choice">
					<label>{{ t("View:") }}</label>
					<div class="model-view-select">
						<UiSelect
							:model-value="store.state.viewMode"
							:options="[
								{ value: 'current_team', label: t('Current Team Models') },
								{ value: 'all', label: t('All Available Models') },
							]"
							:aria-label="t('View')"
							@update:model-value="store.setView(modelString($event))"
						>
							<template #selected="{ option }"
								><span
									class="model-choice-dot"
									:class="option.value === 'current_team' ? 'model-dot-purple' : 'model-dot-gray'"
								/>{{ option.label }}</template
							>
						</UiSelect>
					</div>
				</div>
			</div>
			<p v-if="store.state.viewMode === 'current_team'" class="model-scope__hint">
				<UiIcon name="InfoCircleOutlined" :size="12" />
				<span
					>{{ t("To use these models,") }}
					<a :href="dashboardHref('api-keys', subscriptionsBase)">{{ t("create a virtual key") }}</a
					><template v-if="store.state.team !== 'personal'">
						{{ t("and choose “{team}” as the team", { team: teamName }) }}</template
					></span
				>
			</p>
		</div>
		<ModelListToolbar
			:search="store.state.search"
			:health-filter="healthFilter"
			:health-counts="healthCounts"
			:compare-mode="compareActive"
			:compare-models="compareModels"
			:loading-all="health.state.allLoading"
			@search="onSearch"
			@health-filter="setHealthFilter"
			@toggle-compare="toggleCompareMode"
			@compare="openComparison"
			@clear-comparison="clearSelection"
			@remove-compare="removeCompare"
			@all="all"
			@settings="emit('settings')"
		/>
		<p v-if="compareRejected" class="model-compare-limit" role="status">
			{{ t("Compare up to {count} deployments at a time", { count: MAX_COMPARE_DEPLOYMENTS }) }}
		</p>
		<div class="model-toolbar-meta">
			<span v-if="healthFilter !== 'all'" class="ui-text-secondary">{{
				t("Matches on this page: {count}", { count: rows.length })
			}}</span>
			<div v-if="compact" class="model-mobile-controls">
				<UiHeaderFilterButton
					:label="t('Models')"
					:button-text="t('Filters')"
					:fields="mobileFilterFields"
					:active="activeFilters"
					@change="applyModelFilters"
				/>
				<UiSelect
					class="model-mobile-sort"
					:model-value="mobileSortValue || null"
					:options="mobileSortOptions"
					:placeholder="t('Sort models')"
					:aria-label="t('Sort models')"
					@update:model-value="changeMobileSort"
				/>
			</div>
			<UiActiveFilters
				v-if="compact && activeFilters.length"
				class="model-mobile-active"
				layout="inline"
				:filters="activeFilters"
				@remove="removeModelFilter"
				@clear="clearAllFilters"
			/>
		</div>
		<UiTable
			v-if="!compact"
			class="model-desktop-table"
			:columns="tableColumns"
			:rows="tableRows"
			:row-key="modelRowKey"
			:loading="store.state.loading"
			:loading-text="t('🚅 Loading models...')"
			fixed-layout
			resizable
			manual-sort
			:column-widths="store.state.widths"
			:sort-by="store.state.sortBy ? sortKey : undefined"
			:sort-order="store.state.sortOrder"
			:active-filters="activeFilters"
			:empty-text="store.state.error || t('No models available')"
			@sort="changeSort"
			@column-resize="store.setColumnWidth"
			@filter-change="applyModelFilters"
			@remove-filter="removeModelFilter"
			@clear-filters="clearAllFilters"
		>
			<template #empty>
				<ModelListEmptyState
					:error="store.state.error"
					:has-filters="activeFilters.length > 0"
					:page="store.state.page"
					:health-filter-active="healthFilter !== 'all'"
					:can-add="canAdd"
					@retry="store.load()"
					@clear-filters="clearAllFilters"
					@first-page="store.page(1)"
					@clear-health-filter="healthFilter = 'all'"
					@add="emit('add')"
				/>
			</template>
			<template #row="{ row }">
				<tr v-if="familyBand(row)" class="model-family-band">
					<th :colspan="tableColumns.length" scope="colgroup">
						<ModelFamilyLabel :family="familyBand(row)?.family ?? null" :count="familyBand(row)?.items.length ?? 0" />
					</th>
				</tr>
				<tr
					v-for="model in [modelRow(row)]"
					:key="model.model_info.id ?? model.model_name"
					class="ui-table__row ui-table__row--clickable"
					@click="select(model)"
				>
					<td v-if="compareActive" class="ui-table__selection" @click.stop>
						<UiCheckbox
							:model-value="compareIds.includes(modelRowKeyOf(model))"
							:label="t('Add to comparison') + ': ' + modelDisplayName(model)"
							@update:model-value="toggleCompare(model)"
						/>
					</td>
					<td class="ui-table__cell--sticky-left">
						<div class="model-info-cell">
							<div>
								<div class="model-information-name">
									<ModelName
										v-bind="deploymentIconProps(model)"
										:name="modelDisplayName(model)"
										:size="24"
										:truncate="true"
									/><button
										class="model-icon-button"
										:aria-label="t('Copy model name')"
										@click.stop="copy(modelDisplayName(model))"
									>
										<UiIcon name="CopyOutlined" :size="12" />
									</button>
								</div>
								<ModelName
									v-if="model.litellm_model_name"
									class="model-secondary-name"
									:model="model.litellm_model_name"
									:provider="model.provider"
									:size="14"
									:truncate="true"
								/>
							</div>
						</div>
					</td>
					<td>
						<ModelHealthBadge
							:model-id="modelString(model.model_info.id)"
							:status="health.state.statuses[modelString(model.model_info.id)]"
							@check="health.one(modelString(model.model_info.id))"
						/>
					</td>
					<td class="model-cost-cell">
						<ModelCostCell :model="model" />
					</td>
					<td class="model-limits-cell">
						<p>
							{{ t("Ctx:") }} {{ formatTokenCount(model.context_window) }}
							<UpstreamModelHint
								:model="model.model_name"
								:record="model.upstream_model_info"
								field="max_input_tokens"
								:label="modelDisplayName(model)"
							/>
						</p>
						<p>
							{{ t("Out:") }} {{ formatTokenCount(model.max_output_tokens) }}
							<UpstreamModelHint
								:model="model.model_name"
								:record="model.upstream_model_info"
								field="max_output_tokens"
								:label="modelDisplayName(model)"
							/>
						</p>
					</td>
					<td class="model-id-cell">
						<UiTooltip :title="modelString(model.model_info.id)"
							><button class="model-id" @click.stop="select(model)">{{ model.model_info.id }}</button></UiTooltip
						>
					</td>
					<td>
						<ModelCredentialCell
							:model="model"
							:subscriptions-base="subscriptionsBase"
							@credential="emit('credential', $event)"
						/>
					</td>
					<td>
						<ModelCooldownBadge v-if="model.cooldown" :cooldown="model.cooldown" />
						<span v-else class="model-muted">-</span>
					</td>
					<td>
						<div class="model-inline model-muted">
							<span v-if="fallbackNames(model).length" class="model-fallback-list"
								><ModelRouteName
									v-for="fallback in fallbackNames(model)"
									:key="fallback"
									class="model-fallback-name"
									:model="fallback"
									:truncate="true" /></span
							><span v-else>-</span
							><button
								v-if="admin"
								class="model-icon-button"
								:aria-label="t('Edit fallbacks for') + ' ' + model.model_name"
								@click.stop="emit('fallback', model)"
							>
								<UiIcon name="EditOutlined" :size="12" />
							</button>
						</div>
					</td>
					<td>
						<div class="model-inline model-muted">
							<ModelRouteName
								v-if="model.model_info.override_model_name"
								class="model-fallback-name"
								:model="model.model_info.override_model_name"
								:truncate="true"
							/><span v-else>-</span
							><button
								v-if="admin"
								class="model-icon-button"
								:aria-label="t('Edit override for') + ' ' + model.model_name"
								@click.stop="emit('override', model)"
							>
								<UiIcon name="EditOutlined" :size="12" /></button
							><UiTooltip v-if="convertible(model)" :title="t('Convert this model into an alias with the same target')"
								><button
									class="model-icon-button model-convert-button"
									:aria-label="t('Convert') + ' ' + model.model_name + ' ' + t('to an alias')"
									@click.stop="emit('convert', model)"
								>
									<UiIcon name="SwapOutlined" :size="12" /></button
							></UiTooltip>
						</div>
					</td>
					<td>
						<div class="model-access-badges">
							<span
								v-for="group in store.state.expanded.includes(modelString(model.model_info.id))
									? model.model_info.access_groups
									: model.model_info.access_groups?.slice(0, 1)"
								:key="group"
								class="model-badge model-badge--blue"
								>{{ group }}</span
							><button
								v-if="(model.model_info.access_groups?.length ?? 0) > 2"
								class="model-badge model-badge--gray"
								@click.stop="toggleExpanded(modelString(model.model_info.id))"
							>
								{{
									store.state.expanded.includes(modelString(model.model_info.id))
										? "−"
										: "+" + ((model.model_info.access_groups?.length ?? 0) - 1)
								}}
							</button>
						</div>
					</td>
					<td class="model-table-actions ui-table__cell--sticky-right">
						<UiTooltip
							:title="
								model.model_info.db_model === false
									? t('Config model cannot be deleted on the dashboard. Please delete it from the config file.')
									: t('Delete model')
							"
							><button
								class="model-icon-button model-delete-button"
								:disabled="model.model_info.db_model === false || (!admin && model.model_info.created_by !== userId)"
								:aria-label="t('Delete') + ' ' + model.model_name"
								@click.stop="emit('delete', model)"
							>
								<UiHeroIcon name="TrashIcon" :size="20" /></button
						></UiTooltip>
					</td>
				</tr>
			</template>
		</UiTable>
		<div v-else class="model-mobile-only">
			<div v-if="store.state.loading" class="model-cards-state">{{ t("🚅 Loading models...") }}</div>
			<div v-else-if="!rows.length" class="model-cards-state">
				<ModelListEmptyState
					:error="store.state.error"
					:has-filters="activeFilters.length > 0"
					:page="store.state.page"
					:health-filter-active="healthFilter !== 'all'"
					:can-add="canAdd"
					@retry="store.load()"
					@clear-filters="clearAllFilters"
					@first-page="store.page(1)"
					@clear-health-filter="healthFilter = 'all'"
					@add="emit('add')"
				/>
			</div>
			<ModelListCards
				class="model-cards-slot"
				v-else
				:groups="familyGroups"
				:health="health"
				:admin="admin"
				:user-id="userId"
				:subscriptions-base="subscriptionsBase"
				:compare-mode="compareActive"
				:selected-ids="compareIds"
				@select="emit('select', $event)"
				@fallback="emit('fallback', $event)"
				@override="emit('override', $event)"
				@convert="emit('convert', $event)"
				@delete="emit('delete', $event)"
				@credential="emit('credential', $event)"
				@toggle-compare="toggleCompare"
			/>
		</div>
		<div class="model-list-pagination">
			<UiPagination
				compact
				show-total
				:loading="store.state.loading"
				:model-value="store.state.page"
				:page-size="store.state.size"
				:total="store.state.total"
				@change="store.page($event)"
			/>
		</div>
		<ModelCompareDialog
			v-if="compareOpen"
			:open="compareOpen"
			:models="compareModels"
			:health="health"
			:subscriptions-base="subscriptionsBase"
			@close="compareOpen = false"
			@credential="emit('credential', $event)"
		/>
	</section>
</template>
