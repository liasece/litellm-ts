<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import { DATE_RANGE_PRESETS, useTimeRangeFilter } from "../../platform/ui/useTimeRangeFilter";
import type { TimeRangeSelection } from "../../platform/logic/TimeRangeLogic";
import UiTag from "../../platform/ui/UiTag.vue";
import UiPagination from "../../platform/ui/UiPagination.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import AccessActionComponent from "./AccessActionComponent.vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import AccessDeleteDialogComponent from "./AccessDeleteDialogComponent.vue";
import TeamFormDialogComponent from "./TeamFormDialogComponent.vue";
import TeamDetailsComponent from "./TeamDetailsComponent.vue";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { createTeamsStore } from "../stores/TeamsStore";
import { accessCatalogData } from "../data/AccessCatalogData";
import { canManageTeams } from "../logic/AccessPermissionLogic";
import { objectValue } from "../logic/ResourceDraftLogic";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import { type AccessRecord, type AccessTeam } from "../support/AccessModels";
import "../styles/AccessStyles.css";
const auth = useAuthenticationStore(),
	application = useApplicationStore(),
	role = computed(() => auth.userRole.value),
	userId = computed(() => auth.state.session?.user_id ?? ""),
	premium = computed(() => auth.state.session?.premium_user ?? false),
	money = useMoneyFormatter(),
	directory = accessCatalogData("teams"),
	{ catalog } = directory;
const store = createTeamsStore(role.value, userId.value, refreshDirectory),
	{ state, rows } = store;
const createdTime = useTimeRangeFilter<AccessRecord>({
	key: "created_at",
	get label() {
		return t("Created");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (row) => row.created_at,
});
const canCreate = computed(() => canManageTeams(role.value, userId.value, catalog.value.organizations));
const teamAliasFilter: readonly UiTableFilterField[] = [
	{
		key: "team_alias",
		get label() {
			return t("Team Alias");
		},
		control: {
			kind: "text",
			get placeholder() {
				return t("Filter team alias");
			},
		},
	},
];
const organizationFilter = computed<readonly UiTableFilterField[]>(() => [
	{
		key: "organization_id",
		label: t("Organization"),
		control: {
			kind: "select",
			searchable: true,
			options: catalog.value.organizations.map((org) => ({
				value: org.organization_id,
				label: org.organization_alias || org.organization_id,
			})),
		},
	},
]);
const columns = computed(() => [
	{ key: "team_id", label: t("Team ID"), width: 170, ellipsis: true },
	{ key: "team_alias", label: t("Team Alias"), width: 150, sortable: true, ellipsis: true, filters: teamAliasFilter },
	{
		key: "organization",
		label: t("Organization"),
		width: 160,
		ellipsis: true,
		filters: organizationFilter.value,
	},
	{ key: "resources", label: t("Resources"), width: 180 },
	{ key: "spend", label: t("Spend / Budget"), width: 180, sortable: true },
	{ key: "created_at", label: t("Created"), width: 150, sortable: true, ellipsis: true, filterable: true },
	{ key: "actions", label: t("Actions"), width: 120, align: "right" as const, sticky: "right" as const },
]);
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const entries: UiTableActiveFilter[] = [];
	if (state.query) entries.push({ key: "team_alias", label: t("Team Alias"), value: state.query, text: state.query, match: "fuzzy" });
	if (createdTime.activeFilter) entries.push(createdTime.activeFilter);
	if (state.organizationId) {
		const org = catalog.value.organizations.find((item) => item.organization_id === state.organizationId);
		entries.push({
			key: "organization_id",
			label: t("Organization"),
			value: state.organizationId,
			text: org?.organization_alias || state.organizationId,
			match: "exact",
		});
	}
	return entries;
});
function applyTeamFilters(entries: readonly UiTableActiveFilter[]): void {
	const update: { team_alias?: string; organization_id?: string } = {};
	for (const entry of entries) update[entry.key as "team_alias" | "organization_id"] = entry.value;
	void store.applyFilters(update);
}
function removeTeamFilter(key: string): void {
	if (key === "created_at" && createdTime.clear()) {
		void store.setTimeRange(null);
		return;
	}
	const update: { team_alias?: string; organization_id?: string } = {};
	update[key as "team_alias" | "organization_id"] = "";
	void store.applyFilters(update);
}
function applyCreatedTime(value: TimeRangeSelection, close: () => void): void {
	createdTime.apply(value);
	close();
	void store.setTimeRange({
		key: "created_at",
		after: value.startUnbounded || !value.startTime ? "" : new Date(value.startTime).toISOString(),
		before: value.endUnbounded || !value.endTime ? "" : new Date(value.endTime).toISOString(),
	});
}
function slotClose(slot: unknown): () => void {
	return (slot as { close?: () => void }).close ?? (() => {});
}
function clearTeamFilters(): void {
	createdTime.clear();
	void store.clearFilters();
}
function team(row: AccessRecord) {
	return row as AccessTeam;
}
function open(value: AccessTeam, edit = false) {
	state.detailId = value.team_id;
	state.editDetail = edit;
}
async function refreshDirectory() {
	await Promise.all([directory.load(), application.initialize()]);
}
async function changed() {
	await Promise.all([store.refresh(), refreshDirectory()]);
}
const organizationAliases = computed(
	() => new Map(catalog.value.organizations.map((org) => [org.organization_id, org.organization_alias])),
);
function org(value: AccessTeam) {
	return (value.organization_id && organizationAliases.value.get(value.organization_id)) || value.organization_id || "—";
}
async function copy(value: AccessTeam) {
	try {
		await copyText(value.team_id);
	} catch {
		return;
	}
	state.message = t("Team ID copied");
}
onMounted(() => {
	void store.refresh();
	void directory.load();
});
onBeforeUnmount(store.dispose);
onBeforeUnmount(directory.dispose);
</script>
<template>
	<div class="ui-page-stack access-teams-page">
		<AccessNoticeComponent :error="state.error || directory.error.value" :message="state.message" />
		<template v-if="!state.detailId">
			<UiPageHeader :title="t('Teams')">
				<template #description>{{ t("Manage teams, members, and their access to models and budgets") }}</template>
				<template v-if="canCreate" #actions>
					<UiButton class="access-team-create" variant="primary" @click="state.createOpen = true">
						<template #icon><UiIcon name="PlusOutlined" /></template>{{ t("Create Team") }}
					</UiButton>
				</template>
			</UiPageHeader>
			<UiCard appearance="antd" inset="none">
				<UiTable
					:columns="columns"
					:rows="rows"
					row-key="team_id"
					:loading="state.loading"
					:min-width="1000"
					row-clickable
					fixed-layout
					mobile-cards
					manual-sort
					:sort-by="state.sortBy"
					:sort-order="state.sortOrder"
					:active-filters="activeFilters"
					@row-click="open(team($event))"
					@sort="store.sort($event.key, $event.order)"
					@filter-change="applyTeamFilters"
					@remove-filter="removeTeamFilter"
					@clear-filters="clearTeamFilters"
					:empty-text="t('No teams yet')"
					><template #filter-created_at="slotProps">
						<UiTimeRangeFilter
							:start-time="createdTime.current.startTime"
							:end-time="createdTime.current.endTime"
							:start-unbounded="createdTime.current.startUnbounded"
							:end-unbounded="createdTime.current.endUnbounded"
							:preset="createdTime.current.preset"
							:presets="DATE_RANGE_PRESETS"
							:title="t('Created at')"
							@apply="applyCreatedTime($event, slotClose(slotProps))"
							@dismiss="slotClose(slotProps)()"
						/>
					</template>
					<template #mobile-filter-created_at="slotProps">
						<UiTimeRangeFilter
							:start-time="createdTime.current.startTime"
							:end-time="createdTime.current.endTime"
							:start-unbounded="createdTime.current.startUnbounded"
							:end-unbounded="createdTime.current.endUnbounded"
							:preset="createdTime.current.preset"
							:presets="DATE_RANGE_PRESETS"
							:title="t('Created at')"
							@apply="applyCreatedTime($event, slotClose(slotProps))"
							@dismiss="slotClose(slotProps)()"
						/>
					</template>
					<template #header-team_alias
						><span class="access-team-header-label" :title="t('Team Alias')">{{ t("Team Alias") }}</span></template
					><template #cell-team_id="{ row }"
						><button type="button" class="access-id" :title="team(row).team_id" @click="open(team(row))">
							{{ team(row).team_id }}
						</button></template
					><template #cell-team_alias="{ value }"
						><span v-if="value">{{ value }}</span
						><em v-else class="access-muted">—</em></template
					><template #cell-organization="{ row }"
						><span :class="{ 'access-muted': !team(row).organization_id }">{{ org(team(row)) }}</span></template
					><template #cell-resources="{ row }"
						><div class="access-tags access-resource-tags">
							<UiTag
								size="large"
								color="purple"
								:title="
									team(row).members_with_roles.length +
									(team(row).members_with_roles.length === 1 ? ' ' + t('member') : ' ' + t('members'))
								"
								><UiLucideIcon name="Users" :size="14" />{{ team(row).members_with_roles.length
								}}<span class="access-resource-unit">{{ t("members") }}</span></UiTag
							><UiTag
								size="large"
								color="blue"
								:title="team(row).models.length + (team(row).models.length === 1 ? ' ' + t('model') : ' ' + t('models'))"
								><UiLucideIcon name="LayersIcon" :size="14" />{{ team(row).models.length
								}}<span class="access-resource-unit">{{ t("models") }}</span></UiTag
							><UiTag
								size="large"
								color="cyan"
								:title="team(row).keys.length + (team(row).keys.length === 1 ? ' ' + t('key') : ' ' + t('keys'))"
								><UiLucideIcon name="KeyIcon" :size="14" />{{ team(row).keys.length
								}}<span class="access-resource-unit">{{ t("keys") }}</span></UiTag
							>
						</div></template
					><template #cell-spend="{ row }"
						><div class="access-team-spend">
							<span>
								{{ money(team(row).spend ?? 0, 4)
								}}<small class="access-muted">
									/ {{ team(row).max_budget == null ? t("Unlimited") : money(team(row).max_budget, 4) }}</small
								></span
							>
							<div v-if="team(row).max_budget != null && Number(team(row).max_budget) > 0" class="access-team-progress">
								<div class="access-progress">
									<span
										:style="{
											width: Math.min((Number(team(row).spend ?? 0) / Number(team(row).max_budget)) * 100, 100) + '%',
										}"
									/>
								</div>
							</div></div></template
					><template #cell-created_at="{ value }"
						><span class="access-muted access-team-date">{{
							value
								? new Date(String(value)).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })
								: "—"
						}}</span></template
					><template #cell-actions="{ row }"
						><div class="access-tags">
							<AccessActionComponent name="Copy" :label="t('Copy Team ID')" @click="copy(team(row))" /><template
								v-if="role === 'Admin'"
								><AccessActionComponent
									name="SquarePen"
									:label="t('Edit team')"
									data-testid="edit-team-button"
									@click="open(team(row), true)" /><AccessActionComponent
									name="Trash2"
									:label="t('Delete team')"
									data-testid="delete-team-button"
									danger
									@click="state.deleting = team(row)"
							/></template></div
					></template>
				</UiTable>
				<div class="access-pagination access-list-pagination">
					<span>{{ state.total }} {{ t("teams") }}</span
					><UiPagination
						dense
						v-model="state.page"
						v-model:page-size="state.pageSize"
						:total="state.total"
						show-size-changer
						:page-size-options="[10, 20, 50]"
						@change="store.refresh"
					/>
				</div> </UiCard></template
		><TeamDetailsComponent
			v-else
			:key="state.detailId"
			:team-id="state.detailId"
			:edit="state.editDetail"
			:catalog="catalog"
			:role="role"
			:user-id="userId"
			:premium="premium"
			:disable-team-admin-delete="Boolean(objectValue(application.state.settings).disable_team_admin_delete_team_user)"
			@close="state.detailId = ''"
			@changed="changed"
		/><TeamFormDialogComponent
			v-model:open="state.createOpen"
			:catalog="catalog"
			:role="role"
			:user-id="userId"
			:premium="premium"
			:pending="state.pending"
			:organization-id="state.organizationId"
			@submit="store.create"
		/><AccessDeleteDialogComponent
			:open="Boolean(state.deleting)"
			:title="t('Delete Team?')"
			:warning="
				state.deleting?.keys.length
					? 'Warning: This team has ' +
						state.deleting.keys.length +
						' keys associated with it. Deleting the team will also delete all associated keys. This action is irreversible.'
					: undefined
			"
			:message="t('Are you sure you want to delete this team and all its keys? This action cannot be undone.')"
			:information-title="t('Team Information')"
			:information="[
				{ label: 'Team ID', value: state.deleting?.team_id, code: true },
				{ label: 'Team Name', value: state.deleting?.team_alias },
				{ label: 'Keys', value: state.deleting?.keys.length },
				{ label: 'Members', value: state.deleting?.members_with_roles.length },
			]"
			:confirmation="state.deleting?.team_alias"
			:pending="state.pending"
			@update:open="!$event && (state.deleting = null)"
			@confirm="store.remove"
		/>
	</div>
</template>
