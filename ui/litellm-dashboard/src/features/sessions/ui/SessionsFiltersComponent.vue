<script setup lang="ts">
import { computed } from "vue";
import { t } from "../../platform/i18n/Locale";
import UiButton from "../../platform/ui/UiButton.vue";
import UiCheckbox from "../../platform/ui/UiCheckbox.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiHeaderFilterButton from "../../platform/ui/UiHeaderFilterButton.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import { DEFAULT_TIME_RANGE_PRESETS } from "../../platform/ui/useTimeRangeFilter";
import { formatTimeRangeText } from "../../platform/logic/TimeRangeLogic";
import { sessionTimeFilters, sessionTimeSelection } from "../logic/SessionsLocation";
import type { SessionFilters } from "../support/SessionsModels";
import { quickSessionFilters, toggleSessionShortcut } from "../logic/SessionShortcuts";
import type { UiTableColumn } from "../../platform/ui/UiTypes";

const props = defineProps<{
	filters: SessionFilters;
	live: boolean;
	connected: boolean;
	loading: boolean;
	columns: UiTableColumn[];
	hidden: string[];
}>();
const emit = defineEmits<{ change: [value: SessionFilters]; live: [value: boolean]; refresh: []; columns: [keys: string[]] }>();
const range = computed(() => sessionTimeSelection(props.filters));
const timeLabel = computed(() => formatTimeRangeText(range.value, DEFAULT_TIME_RANGE_PRESETS));
const shortcuts = computed(() => quickSessionFilters(props.filters));
function column(key: string, show: boolean) {
	emit("columns", show ? props.hidden.filter((v) => v !== key) : [...props.hidden, key]);
}
</script>
<template>
	<div class="sessions-toolbar">
		<UiHeaderFilterButton :fields="[]" :label="t('Last activity') + ' ' + timeLabel">
			<template #trigger
				><UiLucideIcon name="Calendar" :size="15" /><span class="sessions-date" :title="timeLabel">{{ timeLabel }}</span></template
			>
			<template #default="{ close }"
				><UiTimeRangeFilter
					v-bind="range"
					:presets="DEFAULT_TIME_RANGE_PRESETS"
					:title="t('Last activity')"
					@apply="
						(value) => {
							emit('change', { ...filters, ...sessionTimeFilters(value) });
							close();
						}
					"
					@dismiss="close"
			/></template>
		</UiHeaderFilterButton>
		<div class="sessions-shortcuts">
			<UiButton
				v-for="shortcut in shortcuts"
				:key="shortcut.key"
				:aria-pressed="shortcut.active"
				:class="{ chosen: shortcut.active }"
				@click="emit('change', toggleSessionShortcut(filters, shortcut.key))"
			>
				<template #icon><UiLucideIcon :name="shortcut.icon" :size="14" /></template>{{ shortcut.label }}
			</UiButton>
		</div>
		<div class="sessions-live">
			<span>{{ t("Live Tail") }}</span
			><UiSwitch :model-value="live" :label="t('Live Tail')" @update:model-value="emit('live', $event)" />
			<i
				v-if="live"
				role="img"
				:class="{ online: connected }"
				:title="connected ? t('Live tail connected') : t('Live tail reconnecting')"
				:aria-label="connected ? t('Live tail connected') : t('Live tail reconnecting')"
			/>
		</div>
		<div class="sessions-tools-end">
			<UiHeaderFilterButton :fields="[]" :label="t('Visible columns')">
				<template #trigger><UiLucideIcon name="Settings" :size="15" />{{ t("Visible columns") }}</template>
				<template #default
					><div class="ss-columns ui-filter-panel">
						<div class="ss-columns-heading">
							{{ t("Visible columns")
							}}<UiButton variant="link" size="small" @click="emit('columns', [])">{{ t("Reset") }}</UiButton>
						</div>
						<UiCheckbox
							v-for="c in columns"
							:key="c.key"
							:disabled="c.key === 'session'"
							:model-value="!hidden.includes(c.key)"
							@update:model-value="column(c.key, $event)"
							>{{ c.label }}</UiCheckbox
						>
					</div></template
				></UiHeaderFilterButton
			>
			<UiButton variant="primary" :loading="loading" @click="emit('refresh')"
				><template #icon><UiLucideIcon name="RotateCcw" :size="14" /></template>{{ t("Refresh") }}</UiButton
			>
		</div>
	</div>
</template>
<style scoped>
.sessions-toolbar,
.sessions-live,
.sessions-tools-end,
.sessions-shortcuts {
	display: flex;
	align-items: center;
	gap: 8px;
}
.sessions-toolbar,
.sessions-shortcuts {
	flex-wrap: wrap;
}
.sessions-toolbar {
	background: var(--ui-surface, #fff);
	padding: 10px 12px;
	border: 1px solid var(--ui-border);
	border-bottom: 0;
	border-radius: 8px 8px 0 0;
}
.sessions-live {
	margin-inline: 3px;
	font-size: 13px;
	font-weight: 500;
	white-space: nowrap;
}
.sessions-live i {
	width: 7px;
	height: 7px;
	border-radius: 50%;
	background: #d97706;
}
.sessions-live .online {
	background: #16a34a;
	box-shadow: 0 0 0 3px #16a34a1a;
}
.sessions-tools-end {
	margin-left: auto;
}
.sessions-date {
	max-width: 220px;
	overflow: hidden;
	text-overflow: ellipsis;
	white-space: nowrap;
}
.sessions-shortcuts .chosen {
	color: var(--ui-primary);
	background: #eff6ff;
	border-color: #93b4f5;
}
.ss-columns {
	width: 210px;
	padding: 10px 14px;
	display: grid;
	gap: 9px;
	overflow: auto;
	max-height: min(65vh, 510px);
}
.ss-columns-heading {
	display: flex;
	align-items: center;
	justify-content: space-between;
	font-weight: 600;
}
@media (max-width: 767px) {
	.sessions-toolbar {
		gap: 10px;
		padding: 8px;
		border: 1px solid var(--ui-border);
		border-radius: 8px;
	}
	.sessions-shortcuts {
		order: 3;
		flex-wrap: nowrap;
		overflow: auto;
		padding-bottom: 4px;
		gap: 5px;
		width: 100%;
	}
	.sessions-shortcuts :deep(.ui-button) {
		font-size: 12px;
		padding: 0 8px;
		flex: none;
	}
	.sessions-date {
		max-width: 155px;
	}
	.sessions-tools-end {
		gap: 5px;
	}
	.sessions-tools-end :deep(.ui-button) {
		padding: 0 8px;
		flex: none;
	}
}
</style>
