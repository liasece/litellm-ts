<script setup lang="ts">
import { ref } from "vue";
import { t } from "../../platform/i18n/Locale";
import UiInput from "../../platform/ui/UiInput.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import type { SessionFilters } from "../support/SessionsModels";
import { SESSION_RANGE_COLUMNS, sessionRangePatch } from "../logic/SessionFilters";
const props = defineProps<{ column: string; label: string; filters: SessionFilters }>();
const emit = defineEmits<{ apply: [patch: SessionFilters] }>();
const key = SESSION_RANGE_COLUMNS[props.column];
const min = ref(props.filters[`min_${key}`] ?? ""),
	max = ref(props.filters[`max_${key}`] ?? "");
const error = ref(false);
const mode = key === "duration" || key === "spend" ? "decimal" : "numeric";
function submit(low: string, high: string) {
	const patch = sessionRangePatch(props.column, low, high);
	error.value = !patch;
	if (patch) emit("apply", patch);
}
</script>
<template>
	<form class="ui-filter-panel ss-range" @submit.prevent="submit(min, max)">
		<strong>{{ key === "spend" ? t("Spend (USD)") : key === "duration" ? t("Duration (seconds)") : label }}</strong>
		<div class="ss-bounds">
			<label>{{ t("Min") }}<UiInput v-model="min" :inputmode="mode" :placeholder="t('Min')" @input="error = false" /></label>
			<label>{{ t("Max") }}<UiInput v-model="max" :inputmode="mode" :placeholder="t('Max')" @input="error = false" /></label>
		</div>
		<span v-if="error" role="alert">{{ t("Enter a valid range.") }}</span>
		<footer>
			<UiButton size="small" variant="text" @click="submit('', '')">{{ t("Clear") }}</UiButton
			><UiButton type="submit" size="small" variant="primary">{{ t("Apply") }}</UiButton>
		</footer>
	</form>
</template>
<style scoped>
.ss-range {
	padding: 14px;
	width: min(300px, calc(100vw - 32px));
	display: grid;
	gap: 12px;
	font-size: 13px;
}
.ss-bounds {
	display: grid;
	grid-template-columns: 1fr 1fr;
	gap: 10px;
}
label {
	display: grid;
	min-width: 0;
	gap: 5px;
	color: var(--ui-text-secondary);
}
footer {
	display: flex;
	justify-content: space-between;
}
[role="alert"] {
	color: #b91c1c;
}
</style>
