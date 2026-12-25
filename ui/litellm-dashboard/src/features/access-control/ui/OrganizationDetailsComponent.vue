<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiCard from "../../platform/ui/UiCard.vue";
import UiTabs from "../../platform/ui/UiTabs.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import AccessHeroIconComponent from "./AccessHeroIconComponent.vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import MembersTableComponent from "./MembersTableComponent.vue";
import MemberDialogComponent from "./MemberDialogComponent.vue";
import OrganizationFieldsComponent from "./OrganizationFieldsComponent.vue";
import PermissionSummaryComponent from "./PermissionSummaryComponent.vue";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { createOrganizationDetailStore } from "../stores/OrganizationDetailStore";
import { organizationDraft } from "../logic/ResourceDraftLogic";
import type { AccessCatalog } from "../support/AccessModels";
const props = defineProps<{ organizationId: string; catalog: AccessCatalog; edit?: boolean; canEdit: boolean }>(),
	emit = defineEmits<{ back: []; changed: [] }>();
const store = createOrganizationDetailStore(props.organizationId, () => emit("changed")),
	{ state, data } = store,
	tab = ref(props.edit ? "settings" : "overview"),
	draft = ref(organizationDraft()),
	error = ref(""),
	money = useMoneyFormatter();
state.editing = Boolean(props.edit && props.canEdit);
watch([() => state.editing, () => data.value?.organization_id], () => {
	draft.value = organizationDraft(data.value ?? undefined);
	error.value = "";
});
function addMember() {
	state.memberOpen = true;
}
function save() {
	if (!props.canEdit) return;
	if (!draft.value.organization_alias) {
		error.value = t("Please input an organization name");
		return;
	}
	void store.save(draft.value);
}
async function copyId() {
	if (data.value) await copyText(data.value.organization_id).catch(() => undefined);
}
onMounted(() => void store.refresh());
onBeforeUnmount(store.dispose);
</script>
<template>
	<p v-if="state.loading && !data">{{ t("Loading...") }}</p>
	<div v-else-if="!data">
		<AccessNoticeComponent :error="state.error || t('Organization not found')" />
		<UiButton @click="emit('back')">{{ t("Back to Organizations") }}</UiButton>
		<UiButton @click="store.refresh">{{ t("Retry") }}</UiButton>
	</div>
	<div v-else class="access-organization-detail">
		<AccessNoticeComponent :error="state.error || error" :message="state.message" />
		<header class="access-org-detail-header">
			<button type="button" class="access-org-back" @click="emit('back')">
				<AccessHeroIconComponent name="ArrowLeft" :size="16" /><span>{{ t("Back to Organizations") }}</span>
			</button>
			<h2 class="access-org-title">{{ data.organization_alias }}</h2>
			<p class="access-org-id">
				<span class="access-org-id-value">{{ data.organization_id }}</span
				><button type="button" class="access-org-copy" :aria-label="t('Copy organization ID')" @click="copyId">
					<UiIcon name="CopyOutlined" :size="14" />
				</button>
			</p>
		</header>
		<UiTabs
			v-model="tab"
			:items="[
				{ key: 'overview', label: t('Overview') },
				{ key: 'members', label: t('Members') },
				{ key: 'settings', label: t('Settings') },
			]"
		/>
		<div v-if="tab === 'overview'" class="access-overview-grid">
			<UiCard
				><p>{{ t("Organization Details") }}</p>
				<div class="access-overview-values">
					<p>{{ t("Created:") }} {{ data.created_at ? new Date(data.created_at).toLocaleDateString() : "" }}</p>
					<p>{{ t("Updated:") }} {{ data.updated_at ? new Date(String(data.updated_at)).toLocaleDateString() : "" }}</p>
					<p>{{ t("Created By:") }} {{ data.created_by }}</p>
				</div></UiCard
			><UiCard
				><p>{{ t("Budget Status") }}</p>
				<div class="access-overview-values">
					<h3>{{ money(data.spend, 4) }}</h3>
					<p v-if="data.litellm_budget_table">
						of
						{{ data.litellm_budget_table.max_budget == null ? t("Unlimited") : money(data.litellm_budget_table.max_budget, 4) }}
					</p>
					<p v-if="data.litellm_budget_table?.budget_duration" class="access-muted">
						{{ t("Reset:") }} {{ data.litellm_budget_table.budget_duration }}
					</p>
				</div></UiCard
			><UiCard
				><p>{{ t("Rate Limits") }}</p>
				<div v-if="!data.litellm_budget_table">—</div>
				<div v-else class="access-overview-values">
					<p>{{ t("TPM:") }} {{ data.litellm_budget_table.tpm_limit ?? t("Unlimited") }}</p>
					<p>{{ t("RPM:") }} {{ data.litellm_budget_table.rpm_limit ?? t("Unlimited") }}</p>
					<p v-if="data.litellm_budget_table.max_parallel_requests != null">
						{{ t("Max Parallel Requests:") }} {{ data.litellm_budget_table.max_parallel_requests }}
					</p>
				</div></UiCard
			><UiCard
				><p>{{ t("Models") }}</p>
				<div class="access-tags">
					<UiTag v-for="model in data.models" :key="model" appearance="tremor" color="red"
						><ModelName class="access-model-item" :model="model" :size="12" :truncate="true" /></UiTag
					><UiTag v-if="!data.models.length" appearance="tremor" color="red">{{ t("All proxy models") }}</UiTag>
				</div></UiCard
			><UiCard
				><p>{{ t("Teams") }}</p>
				<div class="access-tags">
					<UiTag v-for="team in data.teams" :key="team.team_id" appearance="tremor" color="red">{{
						catalog.teams.find((value) => value.team_id === team.team_id)?.team_alias || team.team_id
					}}</UiTag>
				</div></UiCard
			><PermissionSummaryComponent :permission="data.object_permission" />
		</div>
		<MembersTableComponent
			v-else-if="tab === 'members'"
			:members="data.members"
			:can-edit="canEdit"
			organization
			@add="addMember"
			@delete="store.deleteMember"
		/><UiCard v-else class="access-team-settings"
			><header>
				<h3>{{ t("Organization Settings") }}</h3>
				<UiButton v-if="canEdit && !state.editing" appearance="tremor" variant="primary" @click="state.editing = true">{{
					t("Edit Settings")
				}}</UiButton>
			</header>
			<form v-if="state.editing && canEdit" @submit.prevent="save">
				<OrganizationFieldsComponent v-model="draft" :catalog="catalog" editing />
				<footer class="access-sticky-footer">
					<UiButton appearance="tremor" :disabled="state.pending" @click="state.editing = false">{{ t("Cancel") }}</UiButton
					><UiButton appearance="tremor" variant="primary" type="submit" :loading="state.pending">{{
						t("Save Changes")
					}}</UiButton>
				</footer>
			</form>
			<div v-else class="access-settings-summary">
				<div>
					<p>{{ t("Organization Name") }}</p>
					{{ data.organization_alias }}
				</div>
				<div>
					<p>{{ t("Organization ID") }}</p>
					<code>{{ data.organization_id }}</code>
				</div>
				<div>
					<p>{{ t("Created At") }}</p>
					{{ data.created_at ? new Date(data.created_at).toLocaleString() : "" }}
				</div>
				<div>
					<p>{{ t("Models") }}</p>
					<div class="access-tags">
						<ModelName
							v-for="model in data.models"
							:key="model"
							class="access-model-item"
							:model="model"
							:size="12"
							:truncate="true"
						/>
					</div>
				</div>
				<div v-if="data.litellm_budget_table">
					<p>{{ t("Rate Limits") }}</p>
					<div>{{ t("TPM:") }} {{ data.litellm_budget_table.tpm_limit ?? t("Unlimited") }}</div>
					<div>{{ t("RPM:") }} {{ data.litellm_budget_table.rpm_limit ?? t("Unlimited") }}</div>
				</div>
				<div v-if="data.litellm_budget_table">
					<p>{{ t("Budget") }}</p>
					<div>
						{{ t("Max:") }}
						{{ data.litellm_budget_table.max_budget != null ? money(data.litellm_budget_table.max_budget, 4) : t("No Limit") }}
					</div>
					<div>{{ t("Reset:") }} {{ data.litellm_budget_table.budget_duration || t("Never") }}</div>
				</div>
				<PermissionSummaryComponent :permission="data.object_permission" inline /></div></UiCard
		><MemberDialogComponent v-model:open="state.memberOpen" :pending="state.pending" organization @submit="store.member" />
	</div>
</template>
