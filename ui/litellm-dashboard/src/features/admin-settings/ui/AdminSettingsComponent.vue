<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import PriceDisplaySettings from "./PriceDisplaySettingsComponent.vue";
import "./AdminSettingsStyles.css";
</script>
<template>
	<div class="admin-settings-page">
		<h4>{{ t("Admin Access") }}</h4>
		<p>{{ t("Go to 'Internal Users' page to add other admins.") }}</p>
		<PriceDisplaySettings />
	</div>
</template>
