<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import "../styles/UsageChartsStyles.css";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
withDefaults(defineProps<{ isDateChanging?: boolean }>(), { isDateChanging: false });
</script>
<template>
	<div class="usage-chart-loader">
		<div>
			<UiSpinner :size="20" />
			<div>
				<span>{{ isDateChanging ? t("Processing date selection...") : t("Loading chart data...") }}</span
				><small>{{ isDateChanging ? t("This will only take a moment") : t("Fetching your data") }}</small>
			</div>
		</div>
	</div>
</template>
