<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import type { UpstreamErrorBody } from "../../logic/LogDetailsUpstreamErrorsLogic";
import { errorBodyText } from "../../logic/LogDetailsDisplayLogic";
import LogDetailsCopyComponent from "./LogDetailsCopyComponent.vue";

defineProps<{ bodies: readonly UpstreamErrorBody[]; expanded?: boolean }>();
</script>

<template>
	<details v-for="(entry, index) in bodies" :key="index" class="ld-error-raw" :open="expanded">
		<summary>
			{{ t("Original upstream error") }} {{ index + 1 }}
			<template v-if="entry.model"> · {{ entry.model }}</template>
			<template v-if="entry.status"> · HTTP {{ entry.status }}</template>
		</summary>
		<LogDetailsCopyComponent :text="errorBodyText(entry.body)" :label="t('Copy error')" />
		<pre>{{ errorBodyText(entry.body) }}</pre>
	</details>
</template>
