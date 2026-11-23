<script setup lang="ts">
import { computed } from "vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import { QUICK_SELECT_OPTIONS } from "../support/LogsConstants";
import type { LogsTimeRangeSelection } from "../logic/LogsTimeRangeLogic";

const props = defineProps<{
	startTime: string;
	endTime: string;
	startUnbounded: boolean;
	endUnbounded: boolean;
	isCustomDate: boolean;
	selectedInterval: { value: number; unit: string };
}>();
const emit = defineEmits<{ apply: [value: LogsTimeRangeSelection]; dismiss: [] }>();

const preset = computed(() => (props.isCustomDate ? null : { ...props.selectedInterval }));
</script>

<template>
	<UiTimeRangeFilter
		:start-time="startTime"
		:end-time="endTime"
		:start-unbounded="startUnbounded"
		:end-unbounded="endUnbounded"
		:preset="preset"
		:presets="QUICK_SELECT_OPTIONS"
		@apply="emit('apply', $event)"
		@dismiss="emit('dismiss')"
	/>
</template>
