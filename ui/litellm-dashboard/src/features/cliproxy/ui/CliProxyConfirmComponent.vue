<script setup lang="ts">
import { computeFloatingPanelPosition } from "@/features/platform/ui/UiFloatingPanelLogic";
import { readViewport, useOpenViewport } from "@/features/platform/logic/Viewport";
import { t } from "@/features/platform/i18n/Locale";
import { computed, nextTick, onBeforeUnmount, ref } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
const props = defineProps<{ title: string; description: string; disabled?: boolean }>();
const emit = defineEmits<{ confirm: [] }>();
const open = ref(false);
const anchor = ref<HTMLElement | null>(null);
const panel = ref<HTMLElement | null>(null);
const position = ref({ top: 0, left: 0 });
const panelStyle = computed(() => ({ top: position.value.top + "px", left: position.value.left + "px" }));
function close() {
	open.value = false;
	document.removeEventListener("pointerdown", outside);
	document.removeEventListener("keydown", keyboard);

	window.removeEventListener("scroll", place, true);
}
useOpenViewport(open, place);
function place() {
	const rect = anchor.value?.getBoundingClientRect();
	if (!rect) return;
	const viewport = readViewport();
	position.value = computeFloatingPanelPosition(
		rect,
		{ width: Math.min(300, viewport.width - 24), height: panel.value?.offsetHeight ?? 150 },
		viewport,
		{ align: "end", gap: 12, margin: 12 },
	);
}
function outside(event: PointerEvent) {
	if (!panel.value?.contains(event.target as Node) && !anchor.value?.contains(event.target as Node)) close();
}
function keyboard(event: KeyboardEvent) {
	if (event.key === "Escape") {
		close();
		anchor.value?.querySelector("button")?.focus();
	}
}
async function toggle() {
	if (props.disabled) return;
	if (open.value) return close();
	open.value = true;
	await nextTick();
	if (!open.value) return;
	place();
	document.addEventListener("pointerdown", outside);
	document.addEventListener("keydown", keyboard);

	window.addEventListener("scroll", place, true);
}
onBeforeUnmount(close);
</script>
<template>
	<span ref="anchor" class="cp-confirm-anchor" @click="toggle"><slot /></span>
	<Teleport to="body">
		<div v-if="open" ref="panel" role="alertdialog" :aria-label="title" class="cp-confirm-popover" :style="panelStyle">
			<div class="cp-confirm-title">
				<span class="cp-confirm-question" aria-hidden="true">?</span><strong>{{ title }}</strong>
			</div>
			<p>{{ description }}</p>
			<div class="cp-confirm-actions">
				<UiButton size="small" @click="close">{{ t("Cancel") }}</UiButton
				><UiButton
					size="small"
					variant="primary"
					@click="
						close();
						emit('confirm');
					"
					>{{ t("OK") }}</UiButton
				>
			</div>
		</div>
	</Teleport>
</template>
