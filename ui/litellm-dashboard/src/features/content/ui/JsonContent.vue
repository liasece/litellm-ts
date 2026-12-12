<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref } from "vue";
import JsonTreeNode from "./JsonTreeNode.vue";
import "./JsonContentStyles.css";
withDefaults(defineProps<{ value: unknown; framed?: boolean; expanded?: boolean; emptyText?: string }>(), {
	framed: true,
	expanded: true,
	emptyText: undefined,
});
const root = ref<HTMLElement>();
</script>
<template>
	<span v-if="value === null || value === undefined" class="json-content-empty">{{ emptyText ?? t("No data") }}</span>
	<div v-else class="json-content" :class="{ 'json-content--framed': framed }">
		<div ref="root" role="tree" :aria-label="t('JSON view')" class="json-content__tree">
			<JsonTreeNode :value="value" :depth="0" :last="true" :root-element="root" :initial-expanded="expanded" />
		</div>
	</div>
</template>
