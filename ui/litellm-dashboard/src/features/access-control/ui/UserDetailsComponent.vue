<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiDrawer from "../../platform/ui/UiDrawer.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import AccessHeroIconComponent from "./AccessHeroIconComponent.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import AccessFieldComponent from "./AccessFieldComponent.vue";
import UserEditFieldsComponent from "./UserEditFieldsComponent.vue";
import { createUserDetailStore } from "../stores/UserDetailStore";
import { rolesWithWriteAccess } from "../../identity/logic/UserRoleLogic";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { budgetDurationOptions } from "../support/TeamFields";
import type { AccessCatalog } from "../support/AccessModels";
const props = defineProps<{ userId: string; catalog: AccessCatalog; role: string; edit?: boolean }>(),
	emit = defineEmits<{ close: []; changed: []; deleted: [] }>();
const store = createUserDetailStore(
		props.userId,
		() => {
			emit("deleted");
			emit("close");
		},
		() => emit("changed"),
	),
	{ state, data, teams } = store,
	money = useMoneyFormatter(),
	copied = ref(false);
state.editing = Boolean(props.edit);
state.tab = props.edit ? "details" : "overview";
const canManage = computed(() => rolesWithWriteAccess.includes(props.role)),
	proxyAdmin = computed(() => props.role === "Admin" || props.role === "proxy_admin"),
	availableTeams = computed(() => state.allTeams.filter((team) => !teams.value.some((current) => current.team_id === team.team_id)));
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
let disposed = false;
async function copy() {
	try {
		await copyText(props.userId);
	} catch {
		return;
	}
	if (disposed) return;
	clearTimeout(copiedTimer);
	copied.value = true;
	copiedTimer = setTimeout(() => {
		copied.value = false;
	}, 2000);
}
function duration(value: string | null | undefined) {
	return budgetDurationOptions.find((option) => option.value === value)?.label || value || t("Not set");
}
onMounted(() => void store.refresh());
onBeforeUnmount(() => {
	disposed = true;
	clearTimeout(copiedTimer);
	store.dispose();
});
</script>
<template>
	<UiDrawer open class="access-user-drawer" :title="data?.user_email || t('User details')" @close="emit('close')"
		><template #title
			><div class="access-drawer-resource-title">
				<div class="access-drawer-resource-identity">
					<div>{{ data?.user_email || t("User details") }}</div>
					<div v-if="data" class="access-drawer-resource-subtitle">{{ data.user_id }}</div>
				</div>
				<div v-if="canManage" class="access-drawer-resource-actions">
					<UiButton
						appearance="tremor"
						variant="primary"
						@click="
							state.tab = 'details';
							state.editing = true;
						"
						>{{ t("Edit") }}</UiButton
					>
				</div>
			</div></template
		><AccessNoticeComponent :error="state.error" :message="state.message" />
		<p v-if="state.loading && !data">{{ t("Loading user data...") }}</p>
		<p v-else-if="!data">{{ t("User not found") }}</p>
		<div v-else class="access-user-detail">
			<header class="access-user-detail-header">
				<div>
					<UiButton appearance="tremor" variant="text" class="access-user-back" @click="emit('close')"
						><template #icon><AccessHeroIconComponent name="ArrowLeft" /></template>{{ t("Back to Users") }}</UiButton
					>
					<h2>{{ data.user_email || t("User") }}</h2>
					<div class="access-user-detail-id">
						<span>{{ data.user_id }}</span
						><UiButton variant="text" size="small" :class="{ copied }" :aria-label="t('Copy user ID')" @click="copy"
							><UiLucideIcon :name="copied ? 'Check' : 'Copy'" :size="12"
						/></UiButton>
					</div>
				</div>
				<div v-if="canManage" class="access-user-detail-actions">
					<UiButton appearance="tremor" class="access-user-delete" @click="state.deleteOpen = true"
						><template #icon><AccessHeroIconComponent name="Trash" /></template>{{ t("Delete User") }}</UiButton
					>
				</div>
			</header>
			<UiTabs
				v-model="state.tab"
				appearance="tremor"
				:items="[
					{ key: 'overview', label: t('Overview') },
					{ key: 'details', label: t('Details') },
				]"
			/>
			<div v-if="state.tab === 'overview'" class="access-overview-grid">
				<UiCard
					><p>{{ t("Spend") }}</p>
					<h3>{{ money(data.spend || 0, 4) }}</h3>
					<p>of {{ data.max_budget !== null ? money(data.max_budget, 4) : t("Unlimited") }}</p></UiCard
				><UiCard
					><header class="access-card-inline-header">
						<p>{{ t("Teams") }}</p>
						<UiButton v-if="proxyAdmin" appearance="tremor" variant="link" size="small" @click="store.openTeam"
							><template #icon><UiLucideIcon name="PlusIcon" :size="12" /></template>{{ t("Add Team") }}</UiButton
						>
					</header>
					<table v-if="teams.length" class="access-budget-table">
						<thead>
							<tr>
								<th>{{ t("Team Name") }}</th>
								<th v-if="proxyAdmin">{{ t("Actions") }}</th>
							</tr>
						</thead>
						<tbody>
							<tr v-for="team in state.teamsExpanded ? teams : teams.slice(0, 20)" :key="team.team_id">
								<td :title="team.team_id">{{ team.team_alias || team.team_id }}</td>
								<td v-if="proxyAdmin" class="access-user-team-actions">
									<button
										type="button"
										class="access-user-team-remove"
										:aria-label="t('Remove from Team')"
										@click="state.removingTeam = team"
									>
										<UiLucideIcon name="Trash" :size="16" />
									</button>
								</td>
							</tr>
						</tbody>
					</table>
					<p v-else>{{ t("No teams") }}</p>
					<UiButton
						v-if="teams.length > 20"
						appearance="tremor"
						variant="link"
						size="small"
						@click="state.teamsExpanded = !state.teamsExpanded"
						>{{ state.teamsExpanded ? t("Show Less") : "+" + (teams.length - 20) + " " + t("more") }}</UiButton
					></UiCard
				><UiCard
					><p>{{ t("Personal Models") }}</p>
					<div class="access-overview-values">
						<template v-if="data.models.length"
							><ModelName
								v-for="model in data.models"
								:key="model"
								class="access-model-item"
								:model="model"
								:size="12"
								:truncate="true"
						/></template>
						<p v-else>{{ t("All proxy models") }}</p>
					</div></UiCard
				>
			</div>
			<UiCard v-else
				><header class="access-card-inline-header">
					<h3>{{ t("User Settings") }}</h3>
					<UiButton
						v-if="!state.editing && canManage"
						appearance="tremor"
						variant="primary"
						@click="
							state.tab = 'details';
							state.editing = true;
						"
						>{{ t("Edit Settings") }}</UiButton
					>
				</header>
				<UserEditFieldsComponent
					v-if="state.editing && canManage"
					:user="data"
					:catalog="catalog"
					:role="role"
					:pending="state.pending"
					@cancel="state.editing = false"
					@submit="store.save"
				/>
				<div v-else class="access-settings-summary">
					<div>
						<p>{{ t("User ID") }}</p>
						<button type="button" class="access-copy-text" @click="copy">
							<code>{{ data.user_id }}</code> {{ copied ? "✓" : "⧉" }}
						</button>
					</div>
					<div>
						<p>{{ t("Email") }}</p>
						{{ data.user_email || t("Not Set") }}
					</div>
					<div>
						<p>{{ t("User Alias") }}</p>
						{{ data.user_alias || t("Not Set") }}
					</div>
					<div>
						<p>{{ t("Global Proxy Role") }}</p>
						{{ data.user_role || t("Not Set") }}
					</div>
					<div>
						<p>{{ t("Created") }}</p>
						{{ data.created_at ? new Date(data.created_at).toLocaleString() : t("Unknown") }}
					</div>
					<div>
						<p>{{ t("Last Updated") }}</p>
						{{ data.updated_at ? new Date(data.updated_at).toLocaleString() : t("Unknown") }}
					</div>
					<div>
						<p>{{ t("Personal Models") }}</p>
						<div class="access-tags">
							<ModelName
								badge="regular"
								v-for="model in data.models"
								:key="model"
								class="access-model-label access-model-item"
								:model="model"
								:size="12"
								:truncate="true"
							/><span v-if="!data.models.length">{{ t("All proxy models") }}</span>
						</div>
					</div>
					<div>
						<p>{{ t("Max Budget") }}</p>
						{{ data.max_budget != null ? money(data.max_budget, 4) : t("Unlimited") }}
					</div>
					<div>
						<p>{{ t("Budget Reset") }}</p>
						{{ duration(data.budget_duration) }}
					</div>
					<div>
						<p>{{ t("Metadata") }}</p>
						<pre>{{ JSON.stringify(data.metadata || {}, null, 2) }}</pre>
					</div>
				</div></UiCard
			><AccessDeleteDialogComponent
				v-model:open="state.deleteOpen"
				:title="t('Delete User?')"
				:message="t('Are you sure you want to delete this user? This action cannot be undone.')"
				:information-title="t('User Information')"
				:information="[
					{ label: 'Email', value: data.user_email },
					{ label: 'User ID', value: data.user_id, code: true },
					{ label: 'Global Proxy Role', value: catalog.roles[data.user_role ?? '']?.ui_label || data.user_role || '-' },
					{ label: 'Total Spend', value: money(data.spend, 2) },
				]"
				:pending="state.pending"
				@confirm="store.remove"
			/><UiDialog
				scroll-mode="overlay"
				:open="state.teamOpen"
				@update:open="!$event && store.closeTeam()"
				:title="t('Add User to Team')"
				:width="600"
				:ok-text="t('Add to Team')"
				:confirm-loading="state.pending"
				@ok="store.addTeam"
				><div class="ui-field-stack">
					<AccessNoticeComponent :error="state.teamError" /><AccessFieldComponent
						:disabled="state.pending || state.loadingTeams"
						v-model="state.selectedTeamId"
						name="add-user-team"
						:label="t('Team')"
						type="select"
						:options="availableTeams.map((team) => ({ value: team.team_id, label: team.team_alias || team.team_id }))"
						:placeholder="t('Select a team')"
					/><AccessFieldComponent
						:disabled="state.pending"
						v-model="state.selectedRole"
						name="add-user-team-role"
						:label="t('Team Role')"
						type="select"
						:options="[
							{ value: 'user', label: t('User') },
							{ value: 'admin', label: 'Admin' },
						]"
					/></div></UiDialog
			><AccessDeleteDialogComponent
				:open="Boolean(state.removingTeam)"
				:title="t('Remove from Team')"
				warning="Removing this user from the team will also delete any keys the user created for this team."
				:message="t('Are you sure you want to remove this user from the team? This action cannot be undone.')"
				:information-title="t('Team Membership')"
				:information="[
					{ label: 'Team', value: state.removingTeam?.team_alias || state.removingTeam?.team_id },
					{ label: 'User ID', value: data.user_id, code: true },
					{ label: 'Email', value: data.user_email },
				]"
				:pending="state.pending"
				@update:open="!$event && (state.removingTeam = null)"
				@confirm="store.removeTeam"
			/></div
	></UiDrawer>
</template>
