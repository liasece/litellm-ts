<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed, ref, watch } from "vue";
import { useAuthenticationStore } from "../../identity/stores/AuthenticationStore";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiDrawer from "../../platform/ui/UiDrawer.vue";
import { loadKeyDirectory } from "../data/KeyCatalogData";
import { canModifyVirtualKey } from "../logic/KeyPermissionLogic";
import { emptyKeyCatalog, type KeyCatalog, type VirtualKey } from "../support/VirtualKeyModels";
import KeyDetailContent from "./KeyDetailContentComponent.vue";
const open = defineModel<boolean>("open", { required: true });
const props = defineProps<{
	keyData: VirtualKey | null;
	catalog?: KeyCatalog;
	teamId?: string;
	backButtonText?: string;
	embedded?: boolean;
}>();
const emit = defineEmits<{ updated: [response: Record<string, unknown>]; deleted: [token: string]; close: [] }>();
const auth = useAuthenticationStore();
const details = ref<InstanceType<typeof KeyDetailContent>>();
const ownCatalog = ref(emptyKeyCatalog());
const catalog = computed(() => props.catalog ?? ownCatalog.value);
const canModify = computed(
	() =>
		props.keyData &&
		canModifyVirtualKey(
			props.keyData,
			auth.userRole.value,
			auth.state.session?.user_id || "",
			catalog.value.teams,
			auth.state.session?.can_modify_keys === true,
		),
);
watch(
	open,
	async (value, _, cleanup) => {
		if (!value || props.catalog) return;
		const request = new AbortController();
		cleanup(() => request.abort());
		try {
			const directory = await loadKeyDirectory(request.signal);
			if (!request.signal.aborted) ownCatalog.value = directory;
		} catch (error) {
			if (!request.signal.aborted) throw error;
		}
	},
	{ immediate: true },
);
function close() {
	open.value = false;
	emit("close");
}
function deleted(token: string) {
	emit("deleted", token);
	close();
}
</script>
<template>
	<section v-if="embedded && open">
		<KeyDetailContent
			v-if="keyData"
			ref="details"
			:key-data="keyData"
			:catalog="catalog"
			:team-id="teamId"
			:back-button-text="backButtonText"
			@updated="emit('updated', $event)"
			@deleted="deleted"
			@close="close"
		/><UiAlert v-else type="error">{{ t("Key not found") }}</UiAlert>
	</section>
	<UiDrawer
		v-else
		v-model:open="open"
		:title="t('Virtual Key:') + ' ' + (keyData?.key_alias || t('Virtual Key'))"
		class="vk-detail-drawer"
		@close="emit('close')"
	>
		<template #title
			><div class="vk-drawer-heading">
				<div>
					<h2>{{ t("Virtual Key:") }} {{ keyData?.key_alias || t("Virtual Key") }}</h2>
					<p>{{ keyData?.token_id || keyData?.token }}</p>
				</div>
				<UiButton v-if="canModify" appearance="tremor" variant="primary" @click="details?.edit()">{{ t("Edit") }}</UiButton>
			</div></template
		>
		<KeyDetailContent
			v-if="open && keyData"
			ref="details"
			:key-data="keyData"
			:catalog="catalog"
			:team-id="teamId"
			@updated="emit('updated', $event)"
			@deleted="deleted"
		/><UiAlert v-else-if="open" type="error">{{ t("Key not found") }}</UiAlert>
	</UiDrawer>
</template>
