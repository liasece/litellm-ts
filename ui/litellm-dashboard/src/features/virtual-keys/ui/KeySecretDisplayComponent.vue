<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { onBeforeUnmount, ref } from "vue";
import { copyText } from "../../content/logic/ClipboardLogic";
import UiButton from "../../platform/ui/UiButton.vue";
const props = defineProps<{ value: string }>();
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | null = null;
async function copy() {
	try {
		await copyText(props.value);
	} catch {
		return;
	}
	copied.value = true;
	if (timer) clearTimeout(timer);
	timer = setTimeout(() => {
		copied.value = false;
	}, 2000);
}
onBeforeUnmount(() => {
	if (timer) clearTimeout(timer);
});
</script>
<template>
	<div class="vk-secret-display">
		<h2 class="vk-tremor-title">{{ t("Save your Key") }}</h2>
		<p>
			{{ t("Please save this secret key somewhere safe and accessible. For security reasons,") }}
			<b>{{ t("you will not be able to view it again") }}</b>
			{{ t("through your LiteLLM account. If you lose this secret key, you will need to generate a new one.") }}
		</p>
		<p class="vk-secret-label">{{ t("Virtual Key:") }}</p>
		<div class="vk-secret-value">
			<pre>{{ value }}</pre>
		</div>
		<UiButton variant="primary" @click="copy">{{ copied ? t("Copied!") : t("Copy Virtual Key") }}</UiButton>
	</div>
</template>
