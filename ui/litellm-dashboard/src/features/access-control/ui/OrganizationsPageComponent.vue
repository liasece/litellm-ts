<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import { DATE_RANGE_PRESETS, useTimeRangeFilter } from "../../platform/ui/useTimeRangeFilter";
import type { TimeRangeSelection } from "../../platform/logic/TimeRangeLogic";
import AccessActionComponent from "./AccessActionComponent.vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import AccessDeleteDialogComponent from "./AccessDeleteDialogComponent.vue";
import OrganizationFormDialogComponent from "./OrganizationFormDialogComponent.vue";
import OrganizationDetailsComponent from "./OrganizationDetailsComponent.vue";
import OrganizationModelsComponent from "./OrganizationModelsComponent.vue";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import { useMoneyFormatter } from "../../platform/stores/PriceDisplayStore";
import { createResourceStore } from "../stores/ResourceStore";
import { accessApi } from "../api/AccessApi";
import { buildOrganizationPayload } from "../logic/ResourceDraftLogic";
import { loadAccessCatalog } from "../data/AccessCatalogData";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/ui/UiTableFilterModels";
import type { UiTableColumn } from "../../platform/ui/UiTypes";
import { emptyAccessCatalog, type AccessRecord, type AccessOrganization } from "../support/AccessModels";
import "../styles/AccessStyles.css";
const auth = useAuthenticationStore(),
	app = useApplicationStore(),
	money = useMoneyFormatter(),
	orgId = ref(""),
	alias = ref(""),
	sortBy = ref("created_at"),
	sortOrder = ref<"asc" | "desc">("desc"),
	createOpen = ref(false),
	deleting = ref<AccessOrganization | null>(null),
	detailId = ref(""),
	edit = ref(false),
	catalog = shallowRef(emptyAccessCatalog()),
	tab = ref("organizations");
const store = createResourceStore((signal) => accessApi.organizations({ org_id: orgId.value, org_alias: alias.value }, signal)),
	{ state, rows } = store;
const createdTime = useTimeRangeFilter<AccessRecord>({
	key: "created_at",
	get label() {
		return t("Created");
	},
	presets: DATE_RANGE_PRESETS,
	getValue: (row) => row.created_at,
});
const organizationIdFilter: readonly UiTableFilterField[] = [
	{
		key: "org_id",
		get label() {
			return t("Organization ID");
		},
		control: {
			kind: "text",
			get placeholder() {
				return t("Filter organization ID");
			},
		},
	},
];
const organizationNameFilter: readonly UiTableFilterField[] = [
	{
		key: "org_alias",
		get label() {
			return t("Organization Name");
		},
		control: {
			kind: "text",
			get placeholder() {
				return t("Filter organization name");
			},
		},
	},
];
const columns: readonly UiTableColumn[] = [
	{
		key: "organization_id",
		get label() {
			return t("Organization ID");
		},
		width: 180,
		sortable: true,
		filters: organizationIdFilter,
	},
	{
		key: "organization_alias",
		get label() {
			return t("Organization Name");
		},
		width: 200,
		sortable: true,
		filters: organizationNameFilter,
	},
	{
		key: "created_at",
		get label() {
			return t("Created");
		},
		width: 150,
		sortable: true,
		initialSortOrder: "desc",
		filterable: true,
	},
	{
		key: "spend",
		get label() {
			return t("Spend");
		},
		width: 100,
		sortable: true,
		initialSortOrder: "desc",
	},
	{
		key: "budget",
		get label() {
			return t("Budget");
		},
		width: 110,
	},
	{
		key: "models",
		get label() {
			return t("Models");
		},
		width: 180,
	},
	{
		key: "limits",
		get label() {
			return t("TPM / RPM Limits");
		},
		width: 150,
	},
	{
		key: "info",
		get label() {
			return t("Info");
		},
		width: 110,
	},
	{
		key: "actions",
		get label() {
			return t("Actions");
		},
		width: 120,
		sticky: "right",
	},
];
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const entries: UiTableActiveFilter[] = [];
	if (orgId.value) entries.push({ key: "org_id", label: t("Organization ID"), value: orgId.value, text: orgId.value, match: "fuzzy" });
	if (alias.value)
		entries.push({ key: "org_alias", label: t("Organization Name"), value: alias.value, text: alias.value, match: "fuzzy" });
	if (createdTime.activeFilter) entries.push(createdTime.activeFilter);
	return entries;
});
function applyOrganizationFilters(entries: readonly UiTableActiveFilter[]): void {
	for (const entry of entries) {
		if (entry.key === "org_id") orgId.value = entry.value;
		if (entry.key === "org_alias") alias.value = entry.value;
	}
	void store.refresh();
}
function removeOrganizationFilter(key: string): void {
	if (key === "created_at" && createdTime.clear()) return;
	if (key === "org_id") orgId.value = "";
	if (key === "org_alias") alias.value = "";
	void store.refresh();
}
function clearOrganizationFilters(): void {
	createdTime.clear();
	orgId.value = "";
	alias.value = "";
	void store.refresh();
}
function applyCreatedTime(value: TimeRangeSelection, close: () => void): void {
	createdTime.apply(value);
	close();
}
function slotClose(slot: unknown): () => void {
	return (slot as { close?: () => void }).close ?? (() => {});
}
function organization(row: AccessRecord) {
	return row as AccessOrganization;
}
function open(org: AccessOrganization, editing = false) {
	detailId.value = org.organization_id;
	edit.value = editing;
}
async function changed() {
	await store.refresh();
	await app.initialize();
}
async function create(draft: AccessRecord) {
	try {
		const payload = buildOrganizationPayload(draft);
		if (
			await store.run(
				() => accessApi.createOrganization(payload),
				t("Organization created successfully"),
				() => app.initialize(),
			)
		)
			createOpen.value = false;
	} catch (reason) {
		state.error = reason instanceof Error ? reason.message : t("Failed to create organization");
	}
}
async function remove() {
	const org = deleting.value;
	if (
		org &&
		(await store.run(
			() => accessApi.deleteOrganization(org.organization_id),
			t("Organization deleted successfully"),
			() => app.initialize(),
		))
	)
		deleting.value = null;
}
onMounted(() => {
	if (auth.state.session?.premium_user) {
		void store.refresh();
		void loadAccessCatalog()
			.then((value) => {
				catalog.value = value;
			})
			.catch((reason) => {
				state.error = reason instanceof Error ? reason.message : t("Failed to load organization options");
			});
	}
});
onBeforeUnmount(store.dispose);
</script>
<template>
	<main v-if="!auth.state.session?.premium_user" class="access-organizations-locked">
		<header class="access-list-header access-organizations-locked-header">
			<div>
				<h2>{{ t("Organizations") }}</h2>
				<span class="access-muted">{{ t("Manage organizations, their members, models, and shared budgets") }}</span>
			</div>
		</header>
		<div class="access-enterprise-note-card">
			<p class="access-enterprise-note">
				<span class="access-enterprise-note__sentence"
					>{{ t("This is a LiteLLM Enterprise feature, and requires a valid key to use. Get a trial key") }}
					<a href="https://www.litellm.ai/#pricing" target="_blank" rel="noopener noreferrer">{{ t("here") }}</a
					>.</span
				>
				<span class="access-enterprise-note__mobile"
					>{{ t("This is a LiteLLM Enterprise feature and requires a valid key to use.") }}
					<a
						class="access-enterprise-gate-link"
						href="https://www.litellm.ai/#pricing"
						target="_blank"
						rel="noopener noreferrer"
						>{{ t("Get a trial key") }}</a
					></span
				>
			</p>
		</div>
	</main>
	<main v-else class="access-organizations-page">
		<AccessNoticeComponent :error="state.error" :message="state.message" /><OrganizationDetailsComponent
			v-if="detailId"
			:key="detailId"
			:organization-id="detailId"
			:catalog="catalog"
			:edit="edit"
			can-edit
			@back="detailId = ''"
			@changed="changed"
		/><template v-else
			><UiButton
				v-if="auth.userRole.value === 'Admin' || auth.userRole.value === 'Org Admin'"
				appearance="tremor"
				variant="primary"
				@click="createOpen = true"
				>{{ t("+ Create New Organization") }}</UiButton
			><UiTabs v-model="tab" appearance="tremor" :items="[{ key: 'organizations', label: t('Your Organizations') }]" />
			<p>{{ t("Click on “Organization ID” to view organization details.") }}</p>
			<UiCard class="access-organization-list"
				><div class="access-organization-filters">
					<div class="access-tags">
						<UiButton :aria-label="t('Refresh organizations')" @click="store.refresh">{{ t("↻ Refresh") }}</UiButton>
					</div>
				</div>
				<UiTable
					:rows="createdTime.filterRows(rows)"
					:columns="columns"
					row-key="organization_id"
					appearance="tremor"
					row-clickable
					fixed-layout
					mobile-cards
					:sort-by="sortBy"
					:sort-order="sortOrder"
					:active-filters="activeFilters"
					@row-click="open(organization($event))"
					@sort="($event.key && (sortBy = $event.key), (sortOrder = $event.order ?? 'desc'), store.refresh())"
					@filter-change="applyOrganizationFilters"
					@remove-filter="removeOrganizationFilter"
					@clear-filters="clearOrganizationFilters"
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
					<template #cell-organization_id="{ row }"
						><button
							class="access-id"
							type="button"
							:title="organization(row).organization_id"
							@click="open(organization(row))"
						>
							<span class="access-org-id-short">{{ organization(row).organization_id.slice(0, 7) }}...</span
							><span class="access-org-id-long">{{ organization(row).organization_id }}</span>
						</button></template
					><template #cell-created_at="{ value }">{{ value ? new Date(String(value)).toLocaleDateString() : "N/A" }}</template
					><template #cell-spend="{ row }">{{ money(organization(row).spend, 4) }}</template
					><template #cell-budget="{ row }">{{
						organization(row).litellm_budget_table.max_budget == null
							? t("No limit")
							: money(organization(row).litellm_budget_table.max_budget)
					}}</template
					><template #cell-models="{ row }"><OrganizationModelsComponent :models="organization(row).models" /></template
					><template #cell-limits="{ row }"
						><span
							>{{ t("TPM:") }} {{ organization(row).litellm_budget_table.tpm_limit || t("Unlimited") }}<br />{{ t("RPM:") }}
							{{ organization(row).litellm_budget_table.rpm_limit || t("Unlimited") }}</span
						></template
					><template #cell-info="{ row }">{{ organization(row).members.length }} {{ t("Members") }}</template
					><template #cell-actions="{ row }"
						><div v-if="auth.userRole.value === 'Admin'" class="access-tags">
							<AccessActionComponent
								name="SquarePen"
								:label="t('Edit organization')"
								@click="open(organization(row), true)"
							/><AccessActionComponent
								name="Trash2"
								:label="t('Delete organization')"
								danger
								@click="deleting = organization(row)"
							/></div></template></UiTable></UiCard></template
		><OrganizationFormDialogComponent
			v-model:open="createOpen"
			:catalog="catalog"
			:pending="state.pending"
			@submit="create"
		/><AccessDeleteDialogComponent
			:open="Boolean(deleting)"
			:title="t('Delete Organization?')"
			:message="t('Are you sure you want to delete this organization? This action cannot be undone.')"
			:information-title="t('Organization Information')"
			:information="[{ label: 'Organization ID', value: deleting?.organization_id, code: true }]"
			:pending="state.pending"
			@update:open="!$event && (deleting = null)"
			@confirm="remove"
		/>
	</main>
</template>
