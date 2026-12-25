<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiTable from "../../platform/ui/UiTable.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import type { UiTableColumn, UiTableRow } from "../../platform/support/UiTypes";
import { privacyBreakdownLabel, privacyBreakdownNote, privacyCount, privacyKindTone, privacyShare } from "../logic/PrivacyLogic";
import type { PrivacyBreakdownRow } from "../support/PrivacyModels";
defineOptions({ name: "PrivacyBreakdownComponent" });
const props = defineProps<{ dimension: "client" | "provider" | "kind"; rows: readonly PrivacyBreakdownRow[]; emptyText: string }>();
const total = computed(() => props.rows.reduce((sum, row) => sum + row.occurrences, 0));
const columns = computed<readonly UiTableColumn[]>(() => [
	{
		key: "name",
		label: props.dimension === "client" ? t("Client") : props.dimension === "provider" ? t("Provider") : t("Type"),
		width: "38%",
	},
	{ key: "occurrences", label: t("Occurrences"), width: "20%", align: "right" },
	{ key: "detail", label: t("Details"), width: "42%", align: "right" },
]);
const tableRows = computed<readonly UiTableRow[]>(() =>
	props.rows.map((row) => ({
		id: row.name,
		name: privacyBreakdownLabel(props.dimension, row.name),
		occurrences: privacyCount(row.occurrences),
		detail: privacyBreakdownNote(props.dimension, row) + " · " + privacyShare(row.occurrences, total.value),
	})),
);
</script>
<template>
	<UiTable class="privacy-breakdown" :columns="columns" :rows="tableRows" row-key="id" :empty-text="emptyText" compact>
		<template #cell-name="{ row }">
			<UiTag v-if="dimension === 'kind'" :color="privacyKindTone(String(row.id))">{{ row.name }}</UiTag>
			<template v-else>{{ row.name }}</template>
		</template>
	</UiTable>
</template>
