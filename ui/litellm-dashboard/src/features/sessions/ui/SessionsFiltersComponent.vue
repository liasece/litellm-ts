<script setup lang="ts">
import { computed } from "vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import LogsToolbarComponent from "../../logs/ui/LogsToolbarComponent.vue";
import { ALL_TIME_INTERVAL } from "../../logs/support/LogsConstants";
import { sessionTimeFilters, sessionTimeSelection } from "../logic/SessionsLocation";
import { quickSessionFilters, toggleSessionShortcut } from "../logic/SessionShortcuts";
import type { SessionFilters } from "../support/SessionsModels";
const props = defineProps<{ filters: SessionFilters; live: boolean; connected: boolean; loading: boolean; interval: number }>();
const emit = defineEmits<{ change: [filters: SessionFilters]; live: [enabled: boolean]; interval: [ms: number]; refresh: [] }>();
const range = computed(() => sessionTimeSelection(props.filters));
const shortcuts = computed(() => quickSessionFilters(props.filters));
</script>
<template>
	<LogsToolbarComponent
		:live-tail-interval-ms="interval"
		:live-tail-enabled="live"
		:live-tail-connected="connected"
		:fetching="loading"
		:start-time="range.startTime"
		:end-time="range.endTime"
		:start-unbounded="range.startUnbounded"
		:end-unbounded="range.endUnbounded"
		:custom-date="!range.preset"
		:selected-interval="range.preset ?? ALL_TIME_INTERVAL"
		@live-enabled="emit('live', $event)"
		@live-interval="emit('interval', $event)"
		@time-range="emit('change', { ...filters, ...sessionTimeFilters($event) })"
		@refresh="emit('refresh')"
	>
		<template #quick-filters>
			<button
				v-for="shortcut in shortcuts"
				:key="shortcut.key"
				type="button"
				class="logs-quick-filter"
				:class="{ 'logs-quick-filter--active': shortcut.active }"
				:aria-pressed="shortcut.active"
				@click="emit('change', toggleSessionShortcut(filters, shortcut.key))"
			>
				<UiLucideIcon :name="shortcut.icon" :size="14" />{{ shortcut.label }}
			</button>
		</template>
	</LogsToolbarComponent>
</template>
