<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import "../styles/ModelSelectionOverflowStyles.css";
defineProps<{ options: readonly { value: string | number }[]; count: number }>();
</script>
<template>
	<UiTooltip :title="options.map((option) => option.value).join(', ')" popup-class="access-model-overflow-tooltip"
		><span>+{{ count }} {{ t("more") }}</span></UiTooltip
	>
</template>
