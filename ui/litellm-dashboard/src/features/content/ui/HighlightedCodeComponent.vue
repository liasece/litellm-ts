<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { h, onBeforeUnmount, onMounted, ref, type VNodeChild } from "vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import { copyText } from "../logic/ClipboardLogic";
import type { SyntaxElement, SyntaxNode } from "../support/SyntaxModels";
const props = defineProps<{ code: string; tree: SyntaxElement; replaceText?: (value: string) => string }>();
const copied = ref(false);
let timer: ReturnType<typeof setTimeout> | null = null;
function syntax(node: SyntaxNode): VNodeChild {
	if (typeof node === "string") return props.replaceText ? props.replaceText(node) : node;
	if (!["pre", "code", "span"].includes(node.tag)) return "";
	return h(node.tag, { class: node.attributes.class, style: node.attributes.style }, node.children.map(syntax));
}
const SyntaxTree = () => syntax(props.tree);
async function copy() {
	try {
		await copyText(props.code);
		copied.value = true;
		if (timer !== null) clearTimeout(timer);
		timer = setTimeout(() => {
			copied.value = false;
			timer = null;
		}, 2000);
	} catch {
		/* Code remains selectable. */
	}
}
const frame = ref<HTMLElement>();
const atEnd = ref(false);
let release: (() => void) | undefined;
onMounted(() => {
	const pre = frame.value?.querySelector("pre");
	if (!pre) return;
	pre.tabIndex = 0;
	pre.setAttribute("role", "region");
	pre.setAttribute("aria-label", t("Code sample, scroll horizontally to read full lines"));
	const sync = () => {
		atEnd.value = pre.clientWidth > 0 && pre.scrollLeft + pre.clientWidth >= pre.scrollWidth - 2;
	};
	const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(sync) : undefined;
	observer?.observe(pre);
	pre.addEventListener("scroll", sync, { passive: true });
	release = () => {
		observer?.disconnect();
		pre.removeEventListener("scroll", sync);
	};
	sync();
});
onBeforeUnmount(() => {
	release?.();
	if (timer !== null) clearTimeout(timer);
});
</script>
<template>
	<div ref="frame" class="content-code-block" :class="{ 'content-code-block--at-end': atEnd }">
		<button type="button" :aria-label="t('Copy code')" @click="copy">
			<UiLucideIcon :name="copied ? 'CheckIcon' : 'ClipboardIcon'" :size="16" /></button
		><SyntaxTree />
	</div>
</template>
<style>
.content-code-block {
	position: relative;
	border: 1px solid #e5e7eb;
	border-radius: 8px;
	overflow: hidden;
}
.content-code-block > button {
	display: flex;
	align-items: center;
	justify-content: center;
	position: absolute;
	top: 12px;
	right: 12px;
	z-index: 10;
	padding: 8px;
	border: 0;
	border-radius: 6px;
	background: #f3f4f6;
	color: #4b5563;
	cursor: pointer;
}
.content-code-block > button:hover {
	background: #e5e7eb;
}
@media (max-width: 640px) {
	.content-code-block > button {
		width: 40px;
		height: 40px;
		padding: 12px;
	}
	/* 复制按钮悬浮在代码块右上角，给首行留出空间避免遮住代码。 */
	.content-code-block pre {
		padding-top: 3.5rem !important;
		-webkit-overflow-scrolling: touch;
		overscroll-behavior-x: contain;
	}
	/* 右缘渐隐提示代码可以横向滑动，避免看起来像被切断。 */
	.content-code-block::after {
		content: "";
		position: absolute;
		top: 0;
		right: 0;
		bottom: 0;
		width: 32px;
		border-radius: 0 8px 8px 0;
		background: linear-gradient(to right, rgb(250 250 250 / 0%), #fafafa);
		pointer-events: none;
		transition: opacity 0.15s ease;
	}
	.content-code-block--at-end::after {
		opacity: 0;
	}
}
</style>
