<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
withDefaults(defineProps<{ message?: string }>(), { message: undefined });
</script>

<template>
	<div class="ui-access-denied">
		<h1>{{ t("Access Denied") }}</h1>
		<p>{{ message ?? t("Ask your proxy admin for access to this page") }}</p>
	</div>
</template>
