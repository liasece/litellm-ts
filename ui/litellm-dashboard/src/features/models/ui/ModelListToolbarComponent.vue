<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { MAX_COMPARE_DEPLOYMENTS, compareReady } from "../logic/ModelCompareLogic";
import type { ModelHealthCounts, ModelHealthFilter } from "../logic/ModelListFilterLogic";
import { modelDisplayName } from "../logic/ModelDataLogic";
import { modelString, type DisplayProxyModel } from "../support/ModelModels";

const props = withDefaults(
	defineProps<{
		/** 由服务端检索的当前关键字；输入即检索，空串表示不过滤。 */
		search: string;
		healthFilter: ModelHealthFilter;
		healthCounts: ModelHealthCounts;
		compareMode: boolean;
		compareModels: readonly DisplayProxyModel[];
		loadingAll: boolean;
	}>(),
	{ compareModels: () => [] },
);
const emit = defineEmits<{
	search: [value: string];
	healthFilter: [value: ModelHealthFilter];
	toggleCompare: [];
	compare: [];
	clearComparison: [];
	removeCompare: [id: string];
	all: [];
	settings: [];
}>();

const healthOptions = computed(() => [
	{ value: "all", label: t("Health on page ({count})", { count: props.healthCounts.total }) },
	{ value: "healthy", label: `${t("Healthy")} (${props.healthCounts.healthy})` },
	{ value: "unhealthy", label: `${t("Unhealthy")} (${props.healthCounts.unhealthy})` },
	{ value: "checking", label: `${t("Checking")} (${props.healthCounts.checking})` },
	{ value: "unknown", label: `${t("Not checked")} (${props.healthCounts.unknown})` },
]);
const compareLimitHint = computed(() => t("Compare up to {count} deployments at a time", { count: MAX_COMPARE_DEPLOYMENTS }));
const canCompare = computed(() => compareReady(props.compareModels.map(compareKey)));

function onSearch(value: string | number | null): void {
	emit("search", typeof value === "string" ? value : "");
}
function onHealthFilter(value: unknown): void {
	const next = typeof value === "string" ? value : "all";
	if (next === "all" || next === "healthy" || next === "unhealthy" || next === "checking" || next === "unknown")
		emit("healthFilter", next);
}
function compareKey(model: DisplayProxyModel): string {
	return modelString(model.model_info.id) || model.model_name;
}
</script>

<template>
	<div class="model-toolbar">
		<div class="model-toolbar__row">
			<div class="model-toolbar__search">
				<UiInput
					type="search"
					clearable
					:model-value="search"
					:aria-label="t('Search deployments')"
					:placeholder="t('Search deployments…')"
					@update:model-value="onSearch"
				>
					<template #prefix><UiIcon name="SearchOutlined" :size="14" /></template>
				</UiInput>
			</div>
			<div class="model-toolbar__health">
				<UiSelect
					:model-value="healthFilter"
					:options="healthOptions"
					:aria-label="t('Health filter')"
					@update:model-value="onHealthFilter"
				/>
			</div>
			<div class="model-toolbar__actions">
				<UiButton :loading="loadingAll" @click="emit('all')">{{ t("Run All Checks") }}</UiButton>
				<UiTooltip :title="compareMode ? t('Clear comparison') : compareLimitHint">
					<UiButton
						:variant="compareMode ? 'primary' : 'default'"
						:aria-pressed="compareMode"
						:aria-label="t('Compare deployments')"
						@click="emit('toggleCompare')"
					>
						<template #icon><UiIcon name="SwapOutlined" /></template>{{ t("Compare") }}
					</UiButton>
				</UiTooltip>
				<UiButton :aria-label="t('Model settings')" :title="t('Model Settings')" @click="emit('settings')">
					<template #icon><UiIcon name="SettingOutlined" /></template>
				</UiButton>
			</div>
		</div>
		<div v-if="compareMode" class="model-compare-strip" role="region" :aria-label="t('Compare deployments')">
			<span class="model-compare-strip__label">{{ t("Compare deployments") }}</span>
			<span v-if="!compareModels.length" class="model-compare-strip__empty">{{
				t("Select at least two deployments to compare")
			}}</span>
			<span v-for="model in compareModels" :key="compareKey(model)" class="model-compare-strip__chip">
				<span class="model-compare-strip__name" :title="modelDisplayName(model)">{{ modelDisplayName(model) }}</span>
				<button
					type="button"
					class="model-compare-strip__remove"
					:aria-label="t('Remove from comparison') + ': ' + modelDisplayName(model)"
					@click="emit('removeCompare', compareKey(model))"
				>
					<UiIcon name="CloseOutlined" :size="10" />
				</button>
			</span>
			<span class="model-compare-strip__spacer" />
			<UiButton variant="text" size="small" @click="emit('clearComparison')">{{ t("Clear comparison") }}</UiButton>
			<UiButton
				variant="primary"
				:disabled="!canCompare"
				:title="canCompare ? undefined : t('Select at least two deployments to compare')"
				@click="emit('compare')"
			>
				{{ t("Compare") }}{{ canCompare ? " (" + compareModels.length + ")" : "" }}
			</UiButton>
		</div>
	</div>
</template>
