<script setup lang="ts">
import { ref } from "vue";
import { t } from "../../platform/i18n/Locale";
import UiDialog from "../../platform/ui/UiDialog.vue";
import UiCheckbox from "../../platform/ui/UiCheckbox.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import type { UiTableColumn } from "../../platform/support/UiTypes";
import "../../logs/ui/LogsSettingsStyles.css";
const props = defineProps<{ columns: UiTableColumn[]; hidden: string[] }>();
const emit = defineEmits<{ close: []; save: [keys: string[]] }>();
const draft = ref([...props.hidden]);
function column(key: string, visible: boolean) {
	draft.value = visible ? draft.value.filter((k) => k !== key) : [...draft.value, key];
}
</script>
<template>
	<UiDialog
		open
		:title="t('Visible columns')"
		class="logs-settings-dialog"
		scroll-mode="overlay"
		@update:open="emit('close')"
		@ok="emit('save', draft)"
	>
		<div class="logs-extra-columns">
			<UiCheckbox
				v-for="c in columns"
				:key="c.key"
				:disabled="c.key === 'session'"
				:model-value="!draft.includes(c.key)"
				@update:model-value="column(c.key, $event)"
				>{{ c.label }}</UiCheckbox
			>
		</div>
		<template #footer>
			<UiButton variant="text" @click="draft = []">{{ t("Reset") }}</UiButton>
			<UiButton @click="emit('close')">{{ t("Cancel") }}</UiButton
			><UiButton variant="primary" @click="emit('save', draft)">{{ t("Save Settings") }}</UiButton>
		</template>
	</UiDialog>
</template>
