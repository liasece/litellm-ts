<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref, watch } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiCheckbox from "../../platform/ui/UiCheckbox.vue";
import AccessFieldComponent from "./AccessFieldComponent.vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import { all_admin_roles } from "../../identity/logic/UserRoleLogic";
import { createUserDraft, buildUserUpdatePayload } from "../logic/UserDraftLogic";
import { budgetDurationOptions } from "../support/TeamFields";
import type { AccessCatalog, AccessRecord, AccessUser } from "../support/AccessModels";
const props = defineProps<{ user?: AccessUser | null; catalog: AccessCatalog; role: string; pending?: boolean }>();
const emit = defineEmits<{ cancel: []; submit: [value: AccessRecord] }>();
const draft = ref<AccessRecord>(createUserDraft(props.user ?? undefined)),
	unlimited = ref(props.user?.max_budget == null),
	error = ref("");
watch(
	() => props.user?.user_id,
	() => {
		const value = props.user;
		draft.value = createUserDraft(value ?? undefined);
		unlimited.value = value?.max_budget == null;
		error.value = "";
	},
);
function submit() {
	error.value = "";
	if (!unlimited.value && draft.value.max_budget == null) {
		error.value = t("Please enter a budget or select Unlimited Budget");
		return;
	}
	try {
		emit("submit", buildUserUpdatePayload(draft.value, unlimited.value));
	} catch (reason) {
		error.value = reason instanceof Error ? reason.message : t("Invalid metadata");
	}
}
</script>
<template>
	<form class="access-user-edit-form ui-field-stack" @submit.prevent="submit">
		<AccessNoticeComponent :error="error" /><AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.user_id"
			name="edit-user-id"
			:label="t('User ID')"
			disabled
		/><AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.user_email"
			name="edit-user-email"
			:label="t('Email')"
		/><AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.user_alias"
			name="edit-user-alias"
			:label="t('User Alias')"
			:placeholder="t('Type...')"
		/><AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.user_role"
			name="edit-user-role"
			:label="t('Global Proxy Role')"
			placeholder=""
			:searchable="false"
			:clearable="false"
			show-option-description
			type="select"
			:options="
				Object.entries(catalog.roles).map(([value, role]) => ({ value, label: role.ui_label, description: role.description }))
			"
			><template #label
				>{{ t("Global Proxy Role") }}
				<UiTooltip
					:title="
						t(
							'This is the role that the user will globally on the proxy. This role is independent of any team/org specific roles.',
						)
					"
					><UiIcon name="InfoCircleOutlined" /></UiTooltip></template></AccessFieldComponent
		><AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.models"
			name="edit-user-models"
			:label="t('Personal Models')"
			type="select"
			multiple
			:disabled="!all_admin_roles.includes(role)"
			:options="[
				{ value: 'all-proxy-models', label: t('All Proxy Models') },
				{ value: 'no-default-models', label: t('No Default Models') },
				...catalog.models,
			]"
			:placeholder="t('Select models')"
			:searchable="false"
			:clearable="false"
			><template #label
				>{{ t("Personal Models") }}
				<UiTooltip
					:title="
						t(
							'Select which models this user can access outside of team-scope. Choose \'All Proxy Models\' to grant access to all models available on the proxy.',
						)
					"
					><UiIcon name="InfoCircleOutlined" class="access-user-model-info" /></UiTooltip></template
		></AccessFieldComponent>
		<div class="access-budget-label">
			<span>{{ t("Max Budget (USD)") }}</span
			><UiCheckbox v-model="unlimited" :label="t('Unlimited Budget')" @update:model-value="$event && (draft.max_budget = null)">{{
				t("Unlimited Budget")
			}}</UiCheckbox>
		</div>
		<AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.max_budget"
			name="edit-user-budget"
			:precision="2"
			:placeholder="t('Enter a numerical value')"
			type="number"
			:step="0.01"
			:disabled="unlimited"
		/><AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.budget_duration"
			name="edit-user-duration"
			:label="t('Reset Budget')"
			:searchable="false"
			:clearable="false"
			type="select"
			:options="budgetDurationOptions"
			:placeholder="t('n/a')"
		/><AccessFieldComponent
			input-appearance="tremor"
			v-model="draft.metadata"
			name="edit-user-metadata"
			:label="t('Metadata')"
			type="textarea"
			:placeholder="t('Enter metadata as JSON')"
		/>
		<footer class="access-form-footer">
			<UiButton appearance="tremor" :disabled="pending" @click="emit('cancel')">{{ t("Cancel") }}</UiButton
			><UiButton appearance="tremor" variant="primary" type="submit" :loading="pending">{{ t("Save Changes") }}</UiButton>
		</footer>
	</form>
</template>
