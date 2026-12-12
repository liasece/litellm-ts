<script setup lang="ts">
import { computed } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import { dashboardHref } from "../../application/logic/NavigationLogic";
import { getServerRootPath } from "../../platform/api/HttpApiClient";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import PriceDisplaySettings from "./PriceDisplaySettingsComponent.vue";
import "./AdminSettingsStyles.css";

const users = computed(() => dashboardHref("users", getServerRootPath().replace(/\/+$/, "") + "/ui"));
</script>
<template>
	<div class="admin-settings-page">
		<h1>{{ t("Admin Settings") }}</h1>
		<PriceDisplaySettings />
		<section class="admin-access">
			<div>
				<h2>{{ t("Admin Access") }}</h2>
				<p>{{ t("Go to 'Internal Users' page to add other admins.") }}</p>
			</div>
			<RouterLink :to="users" class="ui-button">{{ t("Internal Users") }}<UiLucideIcon name="ArrowRight" :size="15" /></RouterLink>
		</section>
	</div>
</template>
