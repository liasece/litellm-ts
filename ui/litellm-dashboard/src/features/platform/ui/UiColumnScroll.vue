<script setup lang="ts">
import { ref, watch } from "vue";
import { t } from "../i18n/Locale";
import UiLucideIcon from "./UiLucideIcon.vue";

const props = defineProps<{ viewport: number; limit: number; scroller: HTMLElement | undefined }>();
// Keep pixel-by-pixel updates local. Rendering the parent also evaluates all body slots.
const left = ref(0);
watch(
	[() => props.scroller, () => props.limit],
	([element, limit], _, cleanup) => {
		if (!element) return;
		function sync() {
			left.value = Math.max(0, Math.min(limit, element?.scrollLeft ?? 0));
		}
		sync();
		element.addEventListener("scroll", sync, { passive: true });
		cleanup(() => element.removeEventListener("scroll", sync));
	},
	{ immediate: true, flush: "post" },
);

function step(direction: number) {
	// Keep part of the previous viewport visible as a reference when comparing adjacent columns.
	props.scroller?.scrollTo({ left: left.value + direction * Math.round(props.viewport * 0.75) });
}
function seek(event: Event) {
	if (event.target instanceof HTMLInputElement) props.scroller?.scrollTo({ left: event.target.valueAsNumber });
}
</script>

<template>
	<div class="ui-column-scroll">
		<button type="button" :disabled="left <= 0" :title="t('Previous columns')" :aria-label="t('Previous columns')" @click="step(-1)">
			<UiLucideIcon name="ChevronRight" :size="14" />
		</button>
		<input
			type="range"
			min="0"
			:max="limit"
			:value="left"
			:aria-label="t('Scroll columns')"
			:style="{ '--thumb-width': (100 * viewport) / (viewport + limit) + '%' }"
			@input="seek"
		/>
		<button type="button" :disabled="left >= limit - 1" :title="t('Next columns')" :aria-label="t('Next columns')" @click="step(1)">
			<UiLucideIcon name="ChevronRight" :size="14" />
		</button>
	</div>
</template>

<style scoped>
.ui-column-scroll {
	display: flex;
	align-items: center;
	gap: 4px;
	padding: 0 3px;
	background: var(--ui-table-head);
}
button {
	display: grid;
	place-items: center;
	width: 26px;
	height: 22px;
	border-radius: 5px;
	color: var(--ui-text-secondary);
}
button:first-child svg {
	transform: rotate(180deg);
}
button:disabled {
	opacity: 0.4;
}
button:hover:not(:disabled) {
	color: var(--ui-primary);
	background: var(--ui-selection);
}
input {
	appearance: none;
	flex: 1;
	min-width: 0;
	height: 20px;
	background: linear-gradient(var(--ui-border-subtle), var(--ui-border-subtle)) center/100% 4px no-repeat;
	cursor: pointer;
	--thumb-color: #abbcd5;
}
input:hover,
input:focus-visible {
	--thumb-color: var(--ui-primary);
}
input::-webkit-slider-thumb {
	appearance: none;
	background: var(--thumb-color);
	width: max(24px, var(--thumb-width));
	height: 5px;
	border-radius: 4px;
}
input::-moz-range-thumb {
	background: var(--thumb-color);
	width: max(24px, var(--thumb-width));
	height: 5px;
	border: 0;
	border-radius: 4px;
}
@media (pointer: coarse), (max-width: 767px) {
	button {
		width: 38px;
		height: 36px;
	}
	input {
		height: 32px;
	}
}
</style>
