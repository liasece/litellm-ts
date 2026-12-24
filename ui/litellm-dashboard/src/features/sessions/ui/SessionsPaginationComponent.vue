<script setup lang="ts">
import { t } from "../../platform/i18n/Locale";
import UiPagination from "../../platform/ui/UiPagination.vue";
import { SESSION_SIZES } from "../support/SessionsModels";

defineProps<{
	count: number;
	hasPrevious: boolean;
	hasNext: boolean;
	depth: number;
	unknownPage?: boolean;
	pageSize: number;
	loading: boolean;
}>();
const emit = defineEmits<{ previous: []; next: []; first: []; size: [value: number] }>();
</script>
<template>
	<UiPagination
		compact
		show-total
		show-size-changer
		:cursor="{ hasPrevious, hasNext, unknownPage }"
		:model-value="depth + 1"
		:page-size="pageSize"
		:page-size-options="SESSION_SIZES"
		:loading="loading"
		@previous="emit('previous')"
		@next="emit('next')"
		@first="emit('first')"
		@update:page-size="emit('size', $event)"
	>
		<template #total>{{ loading ? t("Loading...") : t("{count} sessions on this page", { count }) }}</template>
	</UiPagination>
</template>
