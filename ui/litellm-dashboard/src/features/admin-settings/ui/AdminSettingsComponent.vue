<script setup lang="ts">
import UiPageHeader from "../../platform/ui/UiPageHeader.vue";
import { computed } from "vue";
import { t } from "@/features/platform/i18n/Locale";
import { dashboardHref } from "../../application/logic/NavigationLogic";
import { getServerRootPath } from "../../platform/support/ApiEnvironmentSupport";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import PriceDisplaySettings from "./PriceDisplaySettingsComponent.vue";
import "./AdminSettingsStyles.css";

const users = computed(() => dashboardHref("users", getServerRootPath().replace(/\/+$/, "") + "/ui"));
</script>
<template>
	<div class="ui-page-stack admin-settings-page">
		<UiPageHeader :title="t('Admin Settings')" />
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
