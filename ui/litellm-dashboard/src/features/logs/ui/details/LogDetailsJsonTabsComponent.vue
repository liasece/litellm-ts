<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiTabs from "../../../platform/ui/UiTabs.vue";
import JsonContent from "../../../content/ui/JsonContent.vue";
import LogDetailsCopyComponent from "./LogDetailsCopyComponent.vue";
import { safeJsonStringify } from "../../logic/PrettyMessagesBlocksLogic";
withDefaults(defineProps<{ modelValue: string; request: unknown; response: unknown; hasResponse: boolean }>(), { modelValue: "request" });
defineEmits<{ "update:modelValue": [value: string] }>();
const tabs = [
	{
		key: "request",
		get label() {
			return t("Request");
		},
	},
	{
		key: "response",
		get label() {
			return t("Response");
		},
	},
];
</script>
<template>
	<UiTabs :model-value="modelValue" :items="tabs" @update:model-value="$emit('update:modelValue', $event)"
		><template #extra
			><LogDetailsCopyComponent
				:text="safeJsonStringify(modelValue === 'request' ? request : response, true)"
				:label="t('Copy JSON')"
				:disabled="modelValue === 'response' && !hasResponse" /></template
	></UiTabs>
	<div class="ld-json-body">
		<JsonContent
			v-if="modelValue === 'request' ? Boolean(request) : hasResponse"
			:value="modelValue === 'request' ? request : response"
		/>
		<div v-else class="ld-no-data">{{ modelValue === "request" ? t("Request") : t("Response") }} {{ t("data not available") }}</div>
	</div>
</template>
