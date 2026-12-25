<script setup lang="ts">
import { useSlots } from "vue";
import UiSpinner from "./UiSpinner.vue";
import type { UiAppearance, UiControlSize } from "../support/UiTypes";

withDefaults(
	defineProps<{
		variant?: "default" | "primary" | "text" | "link" | "danger";
		size?: UiControlSize;
		appearance?: UiAppearance;
		loading?: boolean;
		disabled?: boolean;
		danger?: boolean;
		block?: boolean;
		type?: "button" | "submit" | "reset";
	}>(),
	{ variant: "default", size: "middle", appearance: "antd", type: "button" },
);
const slots = useSlots();
</script>

<template>
	<button
		:type="type"
		class="ui-button"
		:class="[
			'ui-button--' + variant,
			'ui-button--' + size,
			'ui-button--' + appearance,
			{
				'ui-button--danger': danger,
				'ui-button--block': block,
				'ui-button--icon-only': !slots.default && Boolean(slots.icon || loading),
			},
		]"
		:disabled="disabled || loading"
		:aria-busy="loading || undefined"
	>
		<span
			v-if="appearance === 'tremor' && (loading || slots.icon)"
			class="ui-button__tremor-icon"
			:class="{ 'ui-button__tremor-icon--with-label': Boolean(slots.default) }"
		>
			<UiSpinner v-if="loading" :size="size === 'small' ? 16 : size === 'large' ? 24 : 20" />
			<slot v-else name="icon" />
		</span>
		<template v-else>
			<span v-if="loading || slots.icon" class="ui-button__icon">
				<UiSpinner v-if="loading" :size="14" />
				<slot v-else name="icon" />
			</span>
		</template>
		<span v-if="$slots.default" class="ui-button__label"><slot /></span>
	</button>
</template>
