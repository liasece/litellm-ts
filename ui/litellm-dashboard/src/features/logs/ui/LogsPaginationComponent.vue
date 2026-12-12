<script setup lang="ts">
import UiPagination from "../../platform/ui/UiPagination.vue";
import { LOGS_PAGE_SIZE_OPTIONS } from "../support/LogsConstants";
const props = defineProps<{ currentPage: number; pageSize: number; total: number; totalPages: number; loading: boolean }>();
const emit = defineEmits<{ page: [value: number]; size: [value: number] }>();
function change(page: number, size: number) {
	// Changing the page size already resets the store to page one and starts a request.
	if (size !== props.pageSize) emit("size", size);
	else emit("page", page);
}
</script>
<template>
	<UiPagination
		compact
		show-total
		show-size-changer
		:model-value="currentPage"
		:page-count="totalPages"
		:page-size="pageSize"
		:page-size-options="LOGS_PAGE_SIZE_OPTIONS"
		:total="total"
		:loading="loading"
		@change="change"
	/>
</template>
