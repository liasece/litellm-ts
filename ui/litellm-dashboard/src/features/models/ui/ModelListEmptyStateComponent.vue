<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiButton from "../../platform/ui/UiButton.vue";
import UiEmptyState from "../../platform/ui/UiEmptyState.vue";

/**
 * 空结果不是一个终点：读者要么清掉筛选，要么回到第一页，要么换一个范围。
 * 错误与空数据分开表达，错误给重试，空数据给恢复条件，避免“没有数据”把请求失败也吞掉。
 */
const props = defineProps<{
	error?: string;
	hasFilters: boolean;
	page: number;
	healthFilterActive: boolean;
	canAdd?: boolean;
}>();
const emit = defineEmits<{ retry: []; clearFilters: []; firstPage: []; clearHealthFilter: []; add: [] }>();
function description(): string {
	if (props.error) return props.error;
	if (props.healthFilterActive) return t("No deployments on this page match the health filter");
	if (props.hasFilters) return t("No deployments match the current filters");
	return t("No models available");
}
</script>

<template>
	<UiEmptyState compact :description="description()">
		<div class="model-empty-actions">
			<UiButton v-if="error" @click="emit('retry')">{{ t("Retry") }}</UiButton>
			<UiButton v-else @click="emit('retry')">{{ t("Refresh") }}</UiButton>
			<UiButton v-if="healthFilterActive" @click="emit('clearHealthFilter')">{{ t("Clear health filter") }}</UiButton>
			<UiButton v-if="hasFilters" variant="primary" @click="emit('clearFilters')">{{ t("Clear filters") }}</UiButton>
			<UiButton v-if="page > 1" @click="emit('firstPage')">{{ t("First page") }}</UiButton>
			<UiButton v-if="canAdd && !hasFilters && !healthFilterActive" variant="primary" @click="emit('add')">{{
				t("Add Model")
			}}</UiButton>
		</div>
	</UiEmptyState>
</template>
