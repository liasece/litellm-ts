<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import type { MessagePart, ToolCall } from "../../support/PrettyMessagesModels";
import { computed } from "vue";
import { safeJsonStringify } from "../../logic/PrettyMessagesBlocksLogic";
import PrivacyPlaceholderText from "../../../content/ui/PrivacyPlaceholderText.vue";
const props = withDefaults(defineProps<{ tool: ToolCall; compact?: boolean; badge?: string; result?: MessagePart }>(), {
	compact: false,
	badge: undefined,
	result: undefined,
});
const resultText = computed(() =>
	props.result
		? props.result.text || (props.result.data !== undefined ? safeJsonStringify(props.result.data, true) : t("(empty output)"))
		: "",
);
</script>
<template>
	<div class="pretty-tool" :class="{ 'pretty-tool--compact': compact }">
		<div class="pretty-tool__badge">{{ badge ?? t("Function call") }}</div>
		<strong class="pretty-tool__name">{{ tool.name }}</strong>
		<div v-for="(value, key) in tool.arguments" :key="key" class="pretty-tool__argument">
			<span class="ld-secondary">{{ key }}: </span><PrivacyPlaceholderText :text="safeJsonStringify(value)" />
		</div>
		<div
			v-if="result"
			class="pretty-tool__result"
			:class="{ 'pretty-tool__result--error': result.isError }"
			:data-tool-output-for="tool.id"
		>
			<div class="pretty-tool__result-heading">
				<span>{{ t("Tool output") }}</span
				><span v-if="result.status">{{ result.status }}</span>
			</div>
			<slot name="result">
				<pre><PrivacyPlaceholderText :text="resultText" /></pre>
			</slot>
		</div>
	</div>
</template>
