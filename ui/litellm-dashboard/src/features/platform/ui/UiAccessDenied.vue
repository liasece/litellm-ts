<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiPageHeader from "./UiPageHeader.vue";
withDefaults(defineProps<{ message?: string }>(), { message: undefined });
</script>

<template>
	<UiPageHeader :title="t('Access Denied')">
		<template #description>{{ message ?? t("Ask your proxy admin for access to this page") }}</template>
	</UiPageHeader>
</template>
