<script setup lang="ts">
import { computed, ref, watch, onBeforeUnmount } from "vue";
import { t, type Message } from "../../platform/i18n/Locale";
import UiButton from "../../platform/ui/UiButton.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiHeaderFilterButton from "../../platform/ui/UiHeaderFilterButton.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import UiActiveFilters from "../../platform/ui/UiActiveFilters.vue";
import { DEFAULT_TIME_RANGE_PRESETS } from "../../platform/ui/useTimeRangeFilter";
import { formatTimeRangeText } from "../../platform/logic/TimeRangeLogic";
import type { UiTableActiveFilter } from "../../platform/ui/UiTableFilterModels";
import { looksLikeSecret, sessionTimeFilters, sessionTimeSelection, validBound } from "../logic/SessionsLocation";
import { sessionHealthLabel } from "../logic/SessionPresentation";
import {
	SESSION_CLIENTS,
	SESSION_HEALTH,
	SESSION_RANGES,
	SESSION_TEXT_FILTERS,
	type SessionFilters,
	type SessionRange,
} from "../support/SessionsModels";

const props = defineProps<{ filters: SessionFilters }>();
const emit = defineEmits<{ change: [value: SessionFilters] }>();
const advanced = ref(false);
const draft = ref<SessionFilters>({});
const search = ref("");
const warning = ref<Message>();
let pending: ReturnType<typeof setTimeout> | undefined;
watch(
	() => props.filters.q,
	(q) => {
		search.value = q ?? "";
		clearTimeout(pending);
	},
	{ immediate: true },
);
function toggleAdvanced() {
	advanced.value = !advanced.value;
	if (advanced.value) draft.value = { ...props.filters };
	warning.value = undefined;
}
onBeforeUnmount(() => clearTimeout(pending));
const clients = computed(() => [{ value: "", label: t("All clients") }, ...SESSION_CLIENTS.map((value) => ({ value, label: value }))]);
const health = computed(() => [
	{ value: "", label: t("All health states") },
	...SESSION_HEALTH.map((value) => ({ value, label: sessionHealthLabel(value) })),
]);
const statuses = computed(() => [
	{ value: "", label: t("All") },
	{ value: "active", label: t("Session active") },
	{ value: "idle", label: t("Idle") },
]);
const range = computed(() => sessionTimeSelection(props.filters));
const textLabels: Record<(typeof SESSION_TEXT_FILTERS)[number], Message> = {
	model: "Model",
	key_alias: "Key alias",
	user: "User",
	team_id: "Team ID",
};
const rangeLabels: Record<SessionRange, Message> = { requests: "Requests", branches: "Branches", spend: "Spend (USD)" };
const chips = computed<UiTableActiveFilter[]>(() => {
	const entries: UiTableActiveFilter[] = [];
	function add(key: string, label: string, value: string | undefined) {
		if (value) entries.push({ key, label, value, text: value, match: "exact" });
	}
	for (const key of SESSION_TEXT_FILTERS) add(key, t(textLabels[key]), props.filters[key]);
	for (const key of SESSION_RANGES) {
		const min = props.filters[`min_${key}`],
			max = props.filters[`max_${key}`];
		if (min || max) add(key, t(rangeLabels[key]), (min ?? "0") + " – " + (max ?? "∞"));
	}
	return entries;
});
function patch(changes: SessionFilters) {
	clearTimeout(pending);
	if (looksLikeSecret(search.value)) {
		warning.value = "Enter a key alias, never a secret key.";
		return;
	}
	warning.value = undefined;
	emit("change", { ...props.filters, q: search.value.trim(), ...changes });
}
function updateSearch(value: string | number | null) {
	search.value = String(value ?? "");
	clearTimeout(pending);
	pending = setTimeout(() => patch({}), 300);
}
function submit() {
	const changes: SessionFilters = {};
	for (const key of SESSION_TEXT_FILTERS) {
		const value = draft.value[key]?.trim();
		if (value && looksLikeSecret(value)) {
			warning.value = "Enter a key alias, never a secret key.";
			return;
		}
		changes[key] = value;
	}
	for (const key of SESSION_RANGES) {
		const min = draft.value[`min_${key}`]?.trim(),
			max = draft.value[`max_${key}`]?.trim();
		if (
			(min && !validBound(min, key === "spend")) ||
			(max && !validBound(max, key === "spend")) ||
			(min && max && Number(min) > Number(max))
		) {
			warning.value = "Enter a valid range.";
			return;
		}
		changes[`min_${key}`] = min;
		changes[`max_${key}`] = max;
	}
	warning.value = undefined;
	advanced.value = false;
	patch(changes);
}
function remove(key: string) {
	if (SESSION_RANGES.some((value) => value === key)) patch({ ["min_" + key]: undefined, ["max_" + key]: undefined });
	else patch({ [key]: undefined });
}
function clear() {
	clearTimeout(pending);
	search.value = "";
	draft.value = {};
	warning.value = undefined;
	emit("change", {});
}
const active = computed(() => Object.values(props.filters).some(Boolean));
</script>
<template>
	<div class="sessions-filters">
		<div class="sessions-tools">
			<UiInput
				class="sessions-search"
				:model-value="search"
				clearable
				:placeholder="t('Search by session ID')"
				:aria-label="t('Search by session ID')"
				@update:model-value="updateSearch"
				@keydown.enter="patch({})"
				><template #prefix><UiLucideIcon name="Search" :size="15" /></template
			></UiInput>
			<div class="sessions-modes" role="group" :aria-label="t('Session activity')">
				<button
					v-for="option of statuses"
					:key="option.value"
					type="button"
					:aria-pressed="(filters.status ?? '') === option.value"
					@click="patch({ status: option.value })"
				>
					{{ option.label }}
				</button>
			</div>
			<UiSelect
				class="sessions-client"
				:aria-label="t('Client')"
				:options="clients"
				:model-value="filters.client ?? ''"
				@change="(value) => patch({ client: String(value ?? '') })"
			/>
			<UiSelect
				class="sessions-health"
				:aria-label="t('Health')"
				:options="health"
				:model-value="filters.health ?? ''"
				@change="(value) => patch({ health: String(value ?? '') })"
			/>
			<UiHeaderFilterButton :fields="[]" :label="t('Last activity')">
				<template #trigger
					><UiLucideIcon name="Calendar" :size="15" />{{ formatTimeRangeText(range, DEFAULT_TIME_RANGE_PRESETS) }}</template
				>
				<template #default="{ close }">
					<UiTimeRangeFilter
						v-bind="range"
						:presets="DEFAULT_TIME_RANGE_PRESETS"
						:title="t('Last activity')"
						@apply="
							(value) => {
								patch(sessionTimeFilters(value));
								close();
							}
						"
						@dismiss="close"
					/>
				</template>
			</UiHeaderFilterButton>
			<UiButton :aria-expanded="advanced" :variant="advanced ? 'primary' : 'default'" @click="toggleAdvanced"
				><template #icon><UiLucideIcon name="Filter" :size="15" /></template>{{ t("More filters")
				}}{{ chips.length ? " · " + chips.length : "" }}</UiButton
			>
			<UiButton v-if="active" variant="link" size="small" @click="clear">{{ t("Reset") }}</UiButton>
		</div>
		<form v-if="advanced" class="sessions-advanced" :aria-label="t('Session filters')" @submit.prevent="submit">
			<label v-for="key of SESSION_TEXT_FILTERS" :key="key">
				<span>{{ t(textLabels[key]) }}</span>
				<UiInput
					v-model="draft[key]"
					clearable
					autocomplete="off"
					:placeholder="key === 'team_id' ? t('Team ID') : t('Contains text')"
					:aria-label="t(textLabels[key])"
				/>
			</label>
			<div v-for="key of SESSION_RANGES" :key="key" class="sessions-range">
				<span>{{ t(rangeLabels[key]) }}</span>
				<div>
					<UiInput
						v-model="draft[`min_${key}`]"
						:inputmode="key === 'spend' ? 'decimal' : 'numeric'"
						:placeholder="t('Min')"
						:aria-label="t(rangeLabels[key]) + ' ' + t('Min')"
					/><span>–</span>
					<UiInput
						v-model="draft[`max_${key}`]"
						:inputmode="key === 'spend' ? 'decimal' : 'numeric'"
						:placeholder="t('Max')"
						:aria-label="t(rangeLabels[key]) + ' ' + t('Max')"
					/>
				</div>
			</div>
			<div class="sessions-submit">
				<UiButton @click="draft = {}">{{ t("Clear") }}</UiButton
				><UiButton type="submit" variant="primary">{{ t("Apply filters") }}</UiButton>
			</div>
		</form>
		<div v-if="warning" class="sessions-warning" role="alert">{{ t(warning) }}</div>
		<UiActiveFilters v-if="chips.length && !advanced" :filters="chips" @remove="remove" @clear="clear" />
	</div>
</template>
<style scoped>
.sessions-filters {
	min-width: 0;
}
.sessions-tools,
.sessions-submit,
.sessions-range > div {
	display: flex;
	align-items: center;
	gap: 8px;
}
.sessions-tools {
	flex-wrap: wrap;
}
.sessions-search {
	flex: 1 1 200px;
	min-width: 140px;
	max-width: 400px;
}
.sessions-tools :deep(.sessions-client) {
	width: 142px;
}
.sessions-tools :deep(.sessions-health) {
	width: 164px;
}
.sessions-modes {
	display: inline-flex;
	align-items: center;
	gap: 2px;
	padding: 2px;
	background: #e6ebf3;
	border-radius: 8px;
	height: 32px;
}
.sessions-modes button {
	background: none;
	border: 0;
	border-radius: 6px;
	padding: 0 12px;
	color: var(--ui-text-secondary);
	cursor: pointer;
	font-size: 13px;
	line-height: 28px;
	white-space: nowrap;
}
.sessions-modes button[aria-pressed="true"] {
	background: var(--ui-surface);
	color: var(--ui-primary);
	font-weight: 600;
	box-shadow: 0 1px 3px #1e407025;
}
.sessions-advanced {
	display: grid;
	grid-template-columns: repeat(4, minmax(0, 1fr));
	gap: 12px 16px;
	padding: 14px 16px 16px;
	border-radius: var(--ui-panel-radius);
	background: var(--ui-surface);
	border: 1px solid var(--ui-border-subtle);
	margin-top: 10px;
}
.sessions-advanced label,
.sessions-range {
	display: flex;
	flex-direction: column;
	gap: 6px;
	font-size: 12px;
	color: var(--ui-text-secondary);
	min-width: 0;
}
.sessions-range > div > * {
	min-width: 0;
}
.sessions-submit {
	align-self: end;
	justify-content: end;
}
.sessions-warning {
	color: var(--ui-danger);
	font-size: 13px;
	margin-top: 8px;
}
.sessions-tools :deep(.ui-button) {
	gap: 6px;
	max-width: 100%;
	font-size: 13px;
}
@media (max-width: 1150px) {
	.sessions-advanced {
		grid-template-columns: repeat(2, minmax(0, 1fr));
	}
}
@media (max-width: 640px) {
	.sessions-search {
		flex-basis: 100%;
		max-width: none;
	}
	.sessions-advanced {
		grid-template-columns: minmax(0, 1fr);
	}
	.sessions-tools :deep(.sessions-client),
	.sessions-tools :deep(.sessions-health) {
		flex: 1 1 130px;
		min-width: 0;
	}
	.sessions-modes {
		flex: 1 1 100%;
	}
	.sessions-modes button {
		flex: 1;
		padding-inline: 8px;
	}
}
</style>
