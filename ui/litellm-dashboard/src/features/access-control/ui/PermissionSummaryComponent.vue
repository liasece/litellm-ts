<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import KeyPermissionSummaryComponent from "../../virtual-keys/ui/KeyPermissionSummaryComponent.vue";
import "../../virtual-keys/ui/styles/VirtualKeyDetails.css";
import type { AccessRecord } from "../support/AccessModels";
withDefaults(defineProps<{ permission?: AccessRecord | null; inline?: boolean }>(), { permission: null });
</script>
<template>
	<div class="access-permission-summary" :class="{ 'access-permission-summary--inline': inline }">
		<header>
			<h3>{{ t("Object Permissions") }}</h3>
			<p v-if="!inline">{{ t("Access control entries stored on this object") }}</p>
		</header>
		<KeyPermissionSummaryComponent :key-data="{ object_permission: permission }" />
	</div>
</template>
