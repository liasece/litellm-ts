<script setup lang="ts">
import type { UiAppearance } from "../support/UiTypes";
withDefaults(
	defineProps<{
		title?: string;
		appearance?: UiAppearance;
		inset?: "default" | "none" | "dense" | "compact";
		size?: "small" | "default";
	}>(),
	{
		appearance: "tremor",
		title: undefined,
		inset: "default",
		size: "default",
	},
);
</script>

<template>
	<section class="ui-card" :class="['ui-card--' + appearance, 'ui-card--inset-' + inset, { 'ui-card--small': size === 'small' }]">
		<header v-if="title || $slots.title || $slots.extra" class="ui-card__header">
			<h2 class="ui-card__title">
				<slot name="title">{{ title }}</slot>
			</h2>
			<slot name="extra" />
		</header>
		<div class="ui-card__body">
			<slot />
		</div>
	</section>
</template>
