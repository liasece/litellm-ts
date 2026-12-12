<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiLucideIcon from "../../../platform/ui/UiLucideIcon.vue";
import type { UsageQuotaMetrics } from "../support/ApplicationUsageModels";
import { usageTone } from "../logic/ApplicationUsageLogic";
defineProps<{ kind: "users" | "teams"; total: number | null; used: number; remaining: number | null; metrics: UsageQuotaMetrics }>();
</script>
<template>
	<section :class="['application-usage-quota', 'tone-' + usageTone(metrics)]">
		<header>
			<UiLucideIcon :name="kind === 'users' ? 'Users' : 'UserCheck'" :size="12" /><strong>{{
				kind === "users" ? t("Users") : t("Teams")
			}}</strong
			><span :class="'tone-' + usageTone(metrics)">{{
				total === null ? t("No limit") : metrics.isOverLimit ? t("Over limit") : metrics.isNearLimit ? t("Near limit") : t("OK")
			}}</span>
		</header>
		<div>
			<span>{{ t("Used:") }}</span
			><strong>{{ used }}{{ total === null ? "" : "/" + total }}</strong>
		</div>
		<div v-if="total !== null">
			<span>{{ t("Remaining:") }}</span
			><strong :class="'quota-text-' + usageTone(metrics)">{{ remaining }}</strong>
		</div>
		<div v-if="total !== null">
			<span>{{ t("Usage:") }}</span
			><strong>{{ Math.round(metrics.usagePercentage) }}%</strong>
		</div>
		<div v-if="total !== null" class="application-usage-progress">
			<div :class="usageTone(metrics)" :style="{ width: Math.min(metrics.usagePercentage, 100) + '%' }" />
		</div>
	</section>
</template>
