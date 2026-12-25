<script setup lang="ts">
import { computed } from "vue";
import { t } from "../../platform/i18n/Locale";
import { logStatusView, localLogTime } from "../../logs/logic/LogsPresentationLogic";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import UiTable from "../../platform/ui/UiTable.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import type { UiTableColumn } from "../../platform/support/UiTypes";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import type { SessionDetailData } from "../data/SessionDetailData";
import { eventLabel, inputHitRate, percent, shortBranch } from "../logic/SessionDetailLogic";

const props = defineProps<{ requests: SessionDetailData["requests"]; hasMore: boolean; loading: boolean }>();
defineEmits<{ "open-log": [requestId: string]; more: [] }>();
const money = useMoneyFormatter();
const columns = computed<UiTableColumn[]>(() => [
	{ key: "request_id", label: t("Request ID"), minWidth: 146, sticky: "left" },
	{ key: "start", label: t("Start time"), minWidth: 167 },
	{ key: "status", label: t("Status"), minWidth: 110 },
	{ key: "model", label: t("Model"), minWidth: 160 },
	{ key: "type", label: t("Request type"), minWidth: 135 },
	{ key: "branch", label: t("Branch"), minWidth: 100 },
	{ key: "input", label: t("Input tokens"), align: "right", minWidth: 109 },
	{ key: "output", label: t("Output tokens"), align: "right", minWidth: 119 },
	{ key: "hit", label: t("Input cache hit rate"), align: "right", minWidth: 154 },
	{ key: "cost", label: t("Spend"), align: "right", minWidth: 94 },
]);
const rows = computed(() =>
	props.requests.map((r) => ({
		request_id: r.request_id,
		start: localLogTime(r.startTime),
		status: r.status === "cancelled" ? { label: t("Cancelled"), color: "warning" } : logStatusView(r),
		error: r.error_code,
		model: r.model,
		type: eventLabel(r.session_kind),
		protocol: r.call_type,
		branch: r.branch_id ? shortBranch(r.branch_id) : "—",
		input: r.endTime ? r.prompt_tokens.toLocaleString() : "—",
		output: r.endTime ? r.completion_tokens.toLocaleString() : "—",
		hit: percent(inputHitRate(r)),
		cost: r.endTime ? money(r.spend, 6) : "—",
	})),
);
</script>

<template>
	<UiTable
		:columns="columns"
		:rows="rows"
		row-key="request_id"
		row-clickable
		compact
		mobile-cards
		@row-click="$emit('open-log', String($event.request_id))"
	>
		<template #cell-request_id="{ value }"
			><button
				type="button"
				class="sd-request-id"
				:title="String(value)"
				:aria-label="t('View Log') + ' ' + value"
				@click.stop="$emit('open-log', String(value))"
			>
				{{ value }}
			</button></template
		>
		<template #cell-model="{ value }"><ModelName :model="String(value)" /></template>
		<template #cell-status="{ index }"
			><UiTag :color="rows[index]?.status.color">{{ rows[index]?.status.label }}</UiTag
			><small v-if="rows[index]?.error" class="sd-error">{{ rows[index]?.error }}</small></template
		>
		<template #cell-type="{ index }"
			>{{ rows[index]?.type }}<small class="sd-protocol">{{ rows[index]?.protocol }}</small></template
		>
	</UiTable>
	<div v-if="hasMore" class="sd-load">
		<UiButton :loading="loading" @click="$emit('more')">{{ t("Load earlier") }}</UiButton>
	</div>
</template>
