<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { ref, useAttrs, type StyleValue } from "vue";
import UiButton from "./UiButton.vue";
import UiIcon from "./UiIcon.vue";
import { useOverlayDialog } from "./overlay/OverlayLifecycle";

defineOptions({ inheritAttrs: false });
const props = withDefaults(
	defineProps<{
		open: boolean;
		title?: string;
		width?: string | number;
		centered?: boolean;
		closable?: boolean;
		maskClosable?: boolean;
		okText?: string;
		cancelText?: string;
		confirmLoading?: boolean;
		showFooter?: boolean;
		ariaLabel?: string;
		scrollMode?: "overlay" | "content";
	}>(),
	{
		title: undefined,
		ariaLabel: undefined,
		width: 520,
		closable: true,
		maskClosable: true,
		okText: undefined,
		cancelText: undefined,
		showFooter: true,
		scrollMode: "content",
	},
);
const emit = defineEmits<{ "update:open": [open: boolean]; cancel: []; ok: [] }>();
const attrs = useAttrs();
const dialog = ref<HTMLDialogElement>();
const panel = ref<HTMLElement>();
const FOCUSABLE_SELECTOR =
	'a[href], area[href], button, input, select, textarea, iframe, object, embed, [contenteditable="true"], [tabindex]';
/** 原生 dialog 不会把 Tab 环回弹窗，首尾各放一个零尺寸哨兵，把焦点送回真实控件。 */
function panelFocusables(): HTMLElement[] {
	const root = panel.value;
	if (!root) return [];
	return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
		(element) => !element.hasAttribute("disabled") && element.tabIndex >= 0 && element.getClientRects().length > 0,
	);
}
function focusPanelStart(): void {
	(panelFocusables()[0] ?? panel.value)?.focus({ preventScroll: true });
}
function focusPanelEnd(): void {
	(panelFocusables().at(-1) ?? panel.value)?.focus({ preventScroll: true });
}
function close() {
	emit("update:open", false);
	emit("cancel");
}
const { cancel, hasOpened } = useOverlayDialog(
	dialog,
	() => props.open,
	close,
	(outer) => {
		// AntD focuses its start sentinel without moving either of the modal's scroll containers.
		panel.value?.focus({ preventScroll: true });
		if (props.scrollMode !== "overlay") return;
		outer.scrollTop = 0;
		if (panel.value) panel.value.scrollTop = 0;
	},
);
function outerAttrs() {
	return { ...attrs, class: undefined, style: undefined };
}
function panelStyle(): StyleValue {
	return [attrs.style as StyleValue, { width: typeof props.width === "number" ? props.width + "px" : props.width }];
}
function backdrop(event: MouseEvent) {
	if (!props.maskClosable || event.target !== dialog.value) return;
	const bounds = (props.scrollMode === "overlay" ? panel.value : dialog.value)?.getBoundingClientRect();
	if (
		bounds &&
		(event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom)
	)
		close();
}
</script>

<template>
	<Teleport v-if="hasOpened" to="body">
		<dialog
			ref="dialog"
			v-bind="outerAttrs()"
			:class="
				scrollMode === 'overlay'
					? ['ui-dialog-overlay', { 'ui-dialog-overlay--centered': centered }]
					: ['ui-dialog', attrs.class, { 'ui-dialog--centered': centered }]
			"
			:style="scrollMode === 'content' ? panelStyle() : undefined"
			:aria-label="ariaLabel || title"
			@cancel="cancel"
			@click="backdrop"
		>
			<span class="ui-dialog__focus-guard" tabindex="0" aria-hidden="true" @focus="focusPanelEnd"></span>
			<div
				ref="panel"
				:tabindex="-1"
				:class="scrollMode === 'overlay' ? ['ui-dialog', 'ui-dialog--overlay-panel', attrs.class] : undefined"
				:style="scrollMode === 'overlay' ? panelStyle() : undefined"
			>
				<button v-if="closable" type="button" class="ui-overlay-close ui-dialog__close" :aria-label="t('Close')" @click="close">
					<UiIcon name="CloseOutlined" :size="16" />
				</button>
				<header v-if="title || $slots.title" class="ui-dialog__header">
					<h2 class="ui-dialog__title">
						<slot name="title">{{ title }}</slot>
					</h2>
				</header>
				<div class="ui-dialog__body"><slot /></div>
				<footer v-if="showFooter" class="ui-dialog__footer">
					<slot name="footer"
						><UiButton @click="close">{{ cancelText ?? t("Cancel") }}</UiButton
						><UiButton variant="primary" :loading="confirmLoading" @click="emit('ok')">{{ okText ?? t("OK") }}</UiButton></slot
					>
				</footer>
			</div>
			<span class="ui-dialog__focus-guard" tabindex="0" aria-hidden="true" @focus="focusPanelStart"></span>
		</dialog>
	</Teleport>
</template>
