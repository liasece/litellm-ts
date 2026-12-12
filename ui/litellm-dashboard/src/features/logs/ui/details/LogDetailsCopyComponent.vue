<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref, onBeforeUnmount } from "vue";
import { copyText } from "../../../content/logic/ClipboardLogic";
import UiIcon from "../../../platform/ui/UiIcon.vue";
const props = withDefaults(defineProps<{ text: string; label?: string; disabled?: boolean }>(), {
	label: undefined,
	disabled: false,
});
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | undefined;
async function copy() {
	try {
		await copyText(props.text);
		copied.value = true;
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => (copied.value = false), 3000);
	} catch {
		copied.value = false;
	}
}
onBeforeUnmount(() => {
	if (timer) clearTimeout(timer);
});
</script>
<template>
	<button
		type="button"
		class="ld-copy"
		:title="copied ? t('Copied!') : (label ?? t('Copy'))"
		:aria-label="copied ? t('Copied!') : (label ?? t('Copy'))"
		:disabled="disabled"
		@click.stop="copy"
	>
		<UiIcon :name="copied ? 'CheckOutlined' : 'CopyOutlined'" />
	</button>
</template>
