<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref, onBeforeUnmount } from "vue";
import { copyText } from "../../../content/logic/ClipboardLogic";
import UiIcon from "../../../platform/ui/UiIcon.vue";
const props = withDefaults(defineProps<{ text: string; label?: string; compact?: boolean; disabled?: boolean }>(), {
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
		:class="{ 'ld-copy--compact': compact }"
		:title="copied ? t('Copied!') : (label ?? t('Copy'))"
		:aria-label="copied ? t('Copied!') : (label ?? t('Copy'))"
		:disabled="disabled"
		@click.stop="copy"
	>
		<UiIcon :name="copied ? 'CheckOutlined' : 'CopyOutlined'" />
	</button>
</template>
<style>
.ld-copy {
	display: inline-flex;
	vertical-align: baseline;
	align-items: center;
	justify-content: center;
	padding: 0;
	border: 0;
	background: none;
	color: #1677ff;
	cursor: pointer;
	font-size: 14px;
	line-height: 1;
}
.ld-copy:disabled {
	color: rgb(0 0 0 / 25%);
	cursor: not-allowed;
}
.ld-copy:hover:not(:disabled) {
	color: #4096ff;
}
.ld-copy--compact {
	width: 21px;
	height: 22px;
	color: var(--ui-text-muted);
}
.ld-copy--compact:hover:not(:disabled) {
	color: var(--ui-primary);
}
</style>
