<script setup lang="ts">
import UiInput from "../../platform/ui/UiInput.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import UiPagination from "@/features/platform/ui/UiPagination.vue";
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import AccessDeleteDialogComponent from "./AccessDeleteDialogComponent.vue";
import UsersTableComponent from "./UsersTableComponent.vue";
import UserDetailsComponent from "./UserDetailsComponent.vue";
import { rolesWithWriteAccess } from "../../identity/logic/UserRoleLogic";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import { useApplicationStore } from "../../application/stores/ApplicationStore";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { createUsersStore, emptyUserFilters } from "../stores/UsersStore";
import { accessCatalogData } from "../data/AccessCatalogData";
import type { UiTableActiveFilter, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import { type AccessUser } from "../support/AccessModels";
import "../styles/AccessStyles.css";
import "../styles/UsersStyles.css";
const auth = useAuthenticationStore(),
	app = useApplicationStore(),
	directory = accessCatalogData("users"),
	{ catalog } = directory,
	role = computed(() => auth.userRole.value),
	money = useMoneyFormatter();
const organizationIds = computed(() => {
	if (role.value === "Admin" || role.value === "Admin Viewer") return [];
	const ids = app.state.organizations
		.filter((org) => org.members?.some((member) => member.user_id === auth.state.session?.user_id && member.user_role === "org_admin"))
		.map((org) => org.organization_id);
	return ids.length ? ids.sort() : null;
});
const store = createUsersStore(organizationIds.value),
	{ state, rows } = store;
watch(
	() => JSON.stringify([auth.state.session?.user_id, role.value, organizationIds.value]),
	() => void store.setScope(organizationIds.value),
	{ immediate: true },
);
const emailDraft = ref(state.filters.email);
watch(
	() => state.filters.email,
	(email) => {
		emailDraft.value = email;
	},
);
function updateEmail(value: string | number | null) {
	emailDraft.value = String(value ?? "");
	if (!emailDraft.value && state.filters.email) searchEmail();
}
function searchEmail() {
	emailDraft.value = emailDraft.value.trim();
	void store.filter({ email: emailDraft.value });
}
function clearFilters() {
	emailDraft.value = "";
	store.reset();
}
async function changed() {
	await Promise.all([store.refresh(), directory.load(), app.initialize()]);
}
function open(user: AccessUser, edit = false) {
	state.detailId = user.user_id;
	state.editDetail = edit;
}
function page(value: number) {
	state.page = value;
	void store.refresh();
}
const filterFields = computed<Record<string, readonly UiTableFilterField[]>>(() => ({
	user_id: [{ key: "user_id", label: t("User ID"), control: { kind: "text", placeholder: t("Filter by user ID") } }],
	user_email: [{ key: "email", label: t("Email"), control: { kind: "text", placeholder: t("Filter by email") } }],
	user_role: [
		{
			key: "user_role",
			label: t("Global Proxy Role"),
			control: {
				kind: "select",
				options: Object.entries(catalog.value.roles).map(([value, role]) => ({ value, label: role.ui_label })),
			},
		},
	],
	sso_user_id: [{ key: "sso_user_id", label: "SSO ID", control: { kind: "text", placeholder: t("Filter by SSO ID") } }],
	teams: [
		{
			key: "team",
			label: t("Team"),
			control: {
				kind: "select",
				searchable: true,
				options: catalog.value.teams.map((team) => ({ value: team.team_id, label: team.team_alias || team.team_id })),
			},
		},
	],
}));
const activeFilters = computed<UiTableActiveFilter[]>(() => {
	const filters = state.filters;
	const entries: UiTableActiveFilter[] = [];
	if (filters.email) entries.push({ key: "email", label: t("Email"), value: filters.email, text: filters.email, match: "fuzzy" });
	if (filters.user_id)
		entries.push({ key: "user_id", label: t("User ID"), value: filters.user_id, text: filters.user_id, match: "exact" });
	if (filters.user_role)
		entries.push({
			key: "user_role",
			label: t("Global Proxy Role"),
			value: filters.user_role,
			text: catalog.value.roles[filters.user_role]?.ui_label || filters.user_role,
			match: "exact",
		});
	if (filters.sso_user_id)
		entries.push({ key: "sso_user_id", label: "SSO ID", value: filters.sso_user_id, text: filters.sso_user_id, match: "exact" });
	if (filters.team) {
		const team = catalog.value.teams.find((item) => item.team_id === filters.team);
		entries.push({ key: "team", label: t("Team"), value: filters.team, text: team?.team_alias || filters.team, match: "exact" });
	}
	return entries;
});
function applyUserFilters(entries: readonly UiTableActiveFilter[]): void {
	const patch: Partial<Record<"email" | "user_id" | "user_role" | "sso_user_id" | "team", string>> = {};
	for (const entry of entries) patch[entry.key as keyof typeof patch] = entry.value;
	store.filter(patch);
}
function removeUserFilter(key: string): void {
	store.filter({ [key]: "" } as Partial<ReturnType<typeof emptyUserFilters>>);
}
function applyUserTimeRange(payload: { key: string; after: string; before: string } | null): void {
	void store.setTimeRange(payload);
}
onMounted(() => void directory.load());
onBeforeUnmount(store.dispose);
onBeforeUnmount(directory.dispose);
</script>
<template>
	<div class="ui-page-stack access-users-page">
		<AccessNoticeComponent :error="state.error || directory.error.value" :message="state.message" />
		<UiPageHeader :title="t('Internal Users')">
			<template #description>{{ t("Manage users and their organization and team access") }}</template>
		</UiPageHeader>
		<section class="access-user-list">
			<div class="access-user-list-controls">
				<form class="access-user-search" role="search" @submit.prevent="searchEmail">
					<UiInput
						:model-value="emailDraft"
						:aria-label="t('Filter by email')"
						:placeholder="t('Filter by email')"
						clearable
						@update:model-value="updateEmail"
					>
						<template #prefix><UiLucideIcon name="Search" :size="15" /></template>
					</UiInput>
					<UiButton type="submit" :loading="state.loading">{{ t("Search") }}</UiButton>
				</form>
			</div>
			<UsersTableComponent
				:can-manage="rolesWithWriteAccess.includes(role)"
				:rows="rows"
				server-filtered
				:loading="state.loading"
				:catalog="catalog"
				:sort-by="state.filters.sort_by"
				:sort-order="state.filters.sort_order"
				:filter-fields="filterFields"
				:active-filters="activeFilters"
				@open="open"
				@delete="state.deleting = $event"
				@sort="(key, order) => store.filter({ sort_by: key, sort_order: order })"
				@filter-change="applyUserFilters"
				@remove-filter="removeUserFilter"
				@time-range="applyUserTimeRange"
				@clear-filters="clearFilters"
			/>
			<div class="access-user-pagination">
				<UiPagination
					compact
					show-total
					:loading="state.loading"
					:model-value="state.page"
					:page-count="state.totalPages"
					:page-size="25"
					:total="state.total"
					@change="page($event)"
				/>
			</div>
		</section>
		<UserDetailsComponent
			v-if="state.detailId"
			:key="state.detailId"
			:user-id="state.detailId"
			:catalog="catalog"
			:role="role"
			:edit="state.editDetail"
			@close="state.detailId = ''"
			@changed="changed"
			@deleted="store.removed"
		/>
		<AccessDeleteDialogComponent
			:open="Boolean(state.deleting)"
			:title="t('Delete User?')"
			:message="t('Are you sure you want to delete this user? This action cannot be undone.')"
			:information-title="t('User Information')"
			:information="[
				{ label: 'Email', value: state.deleting?.user_email },
				{ label: 'User ID', value: state.deleting?.user_id, code: true },
				{
					label: 'Global Proxy Role',
					value: catalog.roles[state.deleting?.user_role ?? '']?.ui_label || state.deleting?.user_role || '-',
				},
				{ label: 'Total Spend', value: money(state.deleting?.spend, 2) },
			]"
			:pending="state.pending"
			@update:open="!$event && (state.deleting = null)"
			@confirm="store.remove"
		/>
	</div>
</template>
