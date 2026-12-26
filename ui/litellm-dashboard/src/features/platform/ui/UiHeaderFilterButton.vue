<script setup lang="ts">
import { readViewport, useOpenViewport } from "@/features/platform/logic/Viewport";
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import UiTableFilterPanel from "./UiTableFilterPanel.vue";
import { computeFloatingPanelPosition } from "./UiFloatingPanelLogic";
import type { UiTableActiveFilter, UiTableFilterField } from "../support/UiTableFilterModels";

const props = withDefaults(
	defineProps<{ buttonText?: string; label: string; fields: readonly UiTableFilterField[]; active?: readonly UiTableActiveFilter[] }>(),
	{ active: () => [], buttonText: undefined },
);
const emit = defineEmits<{ change: [entries: UiTableActiveFilter[]] }>();

const button = ref<HTMLButtonElement>();
const panel = ref<HTMLElement>();
const open = ref(false);
const session = ref(0);
const target = ref<HTMLElement | string>("body");
const position = ref<{ top: number; left: number; maxHeight?: number }>({ top: 0, left: 0 });
const activeCount = computed(() => props.active.filter((filter) => filter.value).length);
/**
 * 多选字段的候选值通常远多于面板高度（例如模型列表），面板改为贴着触发器向下撑满，
 * 列表在面板内滚动；单选和文本字段保持原来的自适应高度。
 */
const fill = computed(() => props.fields.some((field) => field.control.kind !== "text" && field.control.multiple === true));

useOpenViewport(open, measure);
function measure(): void {
	const trigger = button.value;
	if (!trigger) return;
	position.value = computeFloatingPanelPosition(
		trigger.getBoundingClientRect(),
		{ width: panel.value?.offsetWidth ?? 288, height: panel.value?.offsetHeight ?? 280 },
		readViewport(),
		{ gap: 6, margin: 8, fill: fill.value, minHeight: 200 },
	);
}

// 应用筛选后标签可能换行并推低表头，浮层要跟随新的触发器位置。
watch(
	() => props.active,
	() => {
		if (open.value) measure();
	},
	{ flush: "post" },
);

async function show(): Promise<void> {
	target.value = button.value?.closest("dialog") ?? document.body;
	open.value = true;
	session.value += 1;
	await nextTick();
	if (!open.value) return;
	measure();
	if (panel.value && !panel.value.contains(document.activeElement))
		panel.value.querySelector<HTMLElement>("input:not([disabled]), button:not([disabled])")?.focus({ preventScroll: true });
	window.requestAnimationFrame(measure);
	document.addEventListener("pointerdown", outside, true);
	document.addEventListener("keydown", escape, true);

	document.addEventListener("scroll", scrolled, true);
}

function hide(refocus = false): void {
	if (!open.value) return;
	open.value = false;
	document.removeEventListener("pointerdown", outside, true);
	document.removeEventListener("keydown", escape, true);

	document.removeEventListener("scroll", scrolled, true);
	if (refocus) button.value?.focus();
}

function toggle(): void {
	if (open.value) hide();
	else void show();
}

function outside(event: Event): void {
	const node = event.target;
	if (!(node instanceof Node)) return;
	if (panel.value?.contains(node) || button.value?.contains(node)) return;
	hide();
}

function escape(event: KeyboardEvent): void {
	if (event.key !== "Escape" || !open.value) return;
	event.stopPropagation();
	hide(true);
}

/** 面板使用视口坐标；表格滚动后锚点不可靠，直接收起。 */
function scrolled(event: Event): void {
	const node = event.target;
	if (node instanceof Node && panel.value?.contains(node)) return;
	hide();
}

/**
 * 面板提交（点选即应用）后只向外发条件，不收起面板：
 * 多选可继续勾选、同面板多字段可继续设置，列表随每次提交刷新。
 * 关闭交给点击外部、Escape 或滚动；自定义面板仍走 close()。
 */
function change(entries: UiTableActiveFilter[]): void {
	emit("change", entries);
}

/** 自定义筛选面板（如时间范围）的关闭入口。 */
function close(): void {
	hide(true);
}

onBeforeUnmount(() => hide());
</script>

<template>
	<button
		ref="button"
		type="button"
		:class="
			$slots.trigger
				? 'ui-button ui-button--default ui-button--middle'
				: { 'ui-header-filter': true, 'ui-header-filter--labelled': !!buttonText, 'ui-header-filter--active': activeCount > 0 }
		"
		:aria-label="label + ' ' + t('filters')"
		:aria-expanded="open"
		aria-haspopup="dialog"
		@click.stop="toggle"
	>
		<slot name="trigger"
			><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
				<path stroke-linecap="round" stroke-linejoin="round" d="M4 5h16l-6.5 7.5V19l-3 1.5v-8L4 5z" /></svg
		></slot>
		<span v-if="buttonText" class="ui-header-filter__text">{{ buttonText }}</span>
		<span v-if="activeCount > 1" class="ui-header-filter__count" aria-hidden="true">{{ activeCount }}</span>
	</button>
	<Teleport :to="target">
		<div
			v-if="open"
			ref="panel"
			class="ui-filter-popover"
			:class="{
				'ui-filter-popover--fill': fill,
				'ui-filter-popover--compact': fill && position.maxHeight !== undefined && position.maxHeight < 200,
			}"
			role="dialog"
			:aria-label="label + ' ' + t('filters')"
			:style="{
				top: position.top + 'px',
				left: position.left + 'px',
				height: fill && position.maxHeight ? position.maxHeight + 'px' : undefined,
			}"
		>
			<!-- 默认面板保持原行为；有 range 等非标量筛选时，由列插槽接管面板内容。 -->
			<slot :close="close" :session="session">
				<UiTableFilterPanel :key="session" :label="label" :fields="fields" :active="active" @commit="change" @cancel="hide(true)" />
			</slot>
		</div>
	</Teleport>
</template>
