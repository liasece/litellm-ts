<script setup lang="ts">
import UiInput from "../../platform/ui/UiInput.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import LogsInProgressBadgeComponent from "./LogsInProgressBadgeComponent.vue";

defineProps<{ search: string; label: string; settingsLabel: string; count?: number; countDescription?: string }>();
const emit = defineEmits<{ search: [value: string | number | null]; submit: []; settings: [] }>();
</script>
<template>
	<div class="logs-heading">
		<UiInput
			type="search"
			class="logs-lookup"
			autocomplete="off"
			clearable
			:placeholder="label"
			:aria-label="label"
			:model-value="search"
			@update:model-value="emit('search', $event)"
			@keydown.enter="emit('submit')"
		>
			<template #prefix><UiIcon name="SearchOutlined" /></template>
		</UiInput>
		<LogsInProgressBadgeComponent v-if="count !== undefined" :count="count" :count-description="countDescription" />
		<UiButton :title="settingsLabel" :aria-label="settingsLabel" @click="emit('settings')"
			><template #icon><UiIcon name="SettingOutlined" /></template
		></UiButton>
	</div>
</template>
