<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { onBeforeUnmount, watch } from "vue";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiFormField from "../../platform/ui/UiFormField.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import AccessNoticeComponent from "./AccessNoticeComponent.vue";
import { createMemberEditorStore } from "../stores/MemberEditorStore";
import type { AccessMember } from "../support/AccessModels";
const props = defineProps<{ open: boolean; organization?: boolean; pending?: boolean }>();
const emit = defineEmits<{ "update:open": [value: boolean]; submit: [member: AccessMember] }>();
const store = createMemberEditorStore(),
	{ state } = store;
const roles = props.organization
	? [
			{
				value: "org_admin",
				get label() {
					return t("org_admin - Can add and remove members, and change their roles.");
				},
			},
			{
				value: "internal_user",
				get label() {
					return t("internal_user - Can view/create keys for themselves within organization.");
				},
			},
			{
				value: "internal_user_viewer",
				get label() {
					return t("internal_user_viewer - Can only view their keys within organization.");
				},
			},
		]
	: [
			{
				value: "admin",
				get label() {
					return t("admin - Admin role. Can create team keys, add members, and manage settings.");
				},
			},
			{
				value: "user",
				get label() {
					return t("user - User role. Can view team info, but not manage it.");
				},
			},
		];
watch(
	() => props.open,
	() => store.reset(undefined, props.organization ? "internal_user" : "user"),
	{ immediate: true },
);
onBeforeUnmount(store.dispose);
function submit() {
	if (!state.draft.user_id || props.pending) return;
	state.error = "";
	if (!state.draft.role) {
		state.error = t("Please select a role!");
		return;
	}
	emit(
		"submit",
		Object.fromEntries(
			Object.entries(state.draft).map(([name, value]) => [name, typeof value === "string" ? value.trim() : value]),
		) as AccessMember,
	);
}
</script>
<template>
	<UiDialog
		scroll-mode="overlay"
		class="access-member-add-dialog"
		:open="open"
		:title="organization ? t('Add Organization Member') : t('Add Team Member')"
		:width="800"
		:show-footer="false"
		:mask-closable="!pending"
		@update:open="emit('update:open', $event)"
		><AccessNoticeComponent :error="state.error" />
		<form class="access-member-form" @submit.prevent="submit">
			<UiFormField :label="t('Email')" for="member-search-email" horizontal
				><UiSelect
					id="member-search-email"
					:model-value="state.draft.user_id"
					:options="
						state.field === 'user_email'
							? state.options.map((user) => ({
									value: user.user_id,
									label: user.user_email || user.user_id,
								}))
							: []
					"
					searchable
					:filterable="false"
					:loading="state.loading && state.field === 'user_email'"
					:disabled="pending"
					clearable
					:placeholder="t('Search by email')"
					@search="store.search($event, 'user_email')"
					@update:model-value="store.select"
					><template #value>{{ state.draft.user_email || state.draft.user_id }}</template></UiSelect
				></UiFormField
			>
			<p class="access-member-or">{{ t("OR") }}</p>
			<UiFormField :label="t('User ID')" for="member-search-id" horizontal
				><UiSelect
					id="member-search-id"
					:model-value="state.draft.user_id"
					:options="state.field === 'user_id' ? state.options.map((user) => ({ value: user.user_id, label: user.user_id })) : []"
					searchable
					:filterable="false"
					:loading="state.loading && state.field === 'user_id'"
					:disabled="pending"
					clearable
					:placeholder="t('Search by user ID')"
					@search="store.search($event, 'user_id')"
					@update:model-value="store.select"
			/></UiFormField>
			<UiFormField :label="t('Member Role')" for="member-role" required horizontal
				><UiSelect id="member-role" :disabled="pending" v-model="state.draft.role" :options="roles"
			/></UiFormField>
			<footer class="access-form-footer">
				<UiButton :disabled="pending" @click="emit('update:open', false)">{{ t("Cancel") }}</UiButton
				><UiButton variant="primary" type="submit" :loading="pending" :disabled="!state.draft.user_id"
					><template #icon><UiIcon name="UserAddOutlined" /></template>{{ t("Add Member") }}</UiButton
				>
			</footer>
		</form></UiDialog
	>
</template>
