<script setup lang="ts">
import { computed } from "vue";
import { locale, t } from "../../platform/i18n/Locale";
import UiTable from "../../platform/ui/UiTable.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import type { UiTableColumn, UiTableRow } from "../../platform/ui/UiTypes";
import { useMoneyFormatter } from "../../platform/stores/PriceDisplayStore";
import { localLogTime } from "../../logs/logic/LogsPresentationLogic";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { shortSessionId, sessionTitle, sessionHealthLabel, elapsedSessionTime } from "../logic/SessionPresentation";
import type { SessionRow } from "../support/SessionsModels";
import type { SessionGroupRef } from "../../logs/support/LogsModels";

const props = defineProps<{ rows: SessionRow[]; loading: boolean; selected?: SessionGroupRef }>();
const emit = defineEmits<{ select: [row: SessionRow] }>();
const money = useMoneyFormatter();
const rowKey = (row: UiTableRow) => String(row.session_group_type) + ":" + String(row.session_group_id);
const selectedKeys = computed(() => (props.selected ? [props.selected.type + ":" + props.selected.id] : []));
const columns = computed<UiTableColumn[]>(() => {
	const zh = locale.value === "zh-CN";
	return [
		{ key: "session", label: t("Session"), minWidth: 238, sticky: "left" },
		{ key: "clients", label: t("Client"), minWidth: 99 },
		{ key: "models", label: t("Model"), minWidth: 154 },
		{ key: "request_count", label: t("Requests"), align: "right", minWidth: zh ? 58 : 79 },
		{ key: "branch_count", label: t("Branches"), align: "right", minWidth: zh ? 58 : 79 },
		{ key: "compression_count", label: t("Compactions"), align: "right", minWidth: zh ? 58 : 102 },
		{ key: "total_tokens", label: t("Tokens"), align: "right", minWidth: 91 },
		{ key: "spend", label: t("Spend"), align: "right", minWidth: 95 },
		{ key: "duration", label: t("Duration"), align: "right", minWidth: 83 },
		{ key: "last_seen", label: t("Last activity") + " ↓", minWidth: zh ? 101 : 114 },
		{ key: "status", label: t("Status"), minWidth: zh ? 95 : 128 },
	];
});
const compact = new Intl.NumberFormat("en-US", { notation: "compact", maximumSignificantDigits: 4 });
const item = (row: UiTableRow) => row as SessionRow;
function formatCount(value: number) {
	return value.toLocaleString(locale.value);
}
function tokens(value: number) {
	return value >= 100000 ? compact.format(value) : formatCount(value);
}
function clientIcon(name: string) {
	return name === "Codex" ? "Terminal" : name === "DSH" ? "Bot" : name === "Claude Code" ? "Code" : "MessageSquare";
}
</script>

<template>
	<UiTable
		class="sessions-table"
		:columns="columns"
		:rows="rows"
		:row-key="rowKey"
		:selected-keys="selectedKeys"
		row-clickable
		fixed-layout
		mobile-cards
		compact
		:loading="loading"
		:empty-text="t('No sessions found')"
		@row-click="(row) => emit('select', item(row))"
	>
		<template #cell-session="{ row }">
			<div class="sessions-identity">
				<button type="button" class="sessions-link" @click.stop="emit('select', item(row))">{{ sessionTitle(item(row)) }}</button>
				<div class="sessions-meta">
					<code v-if="item(row).title" :title="item(row).session_group_id">{{ shortSessionId(item(row).session_group_id) }}</code>
					<span v-else>{{ t("No title") }}</span>
					<span v-if="item(row).legacy" class="sessions-legacy">{{ t("Legacy") }}</span>
				</div>
			</div>
		</template>
		<template #cell-clients="{ row }">
			<span v-if="item(row).clients.length" class="sessions-stack" :title="item(row).clients.join(' · ')"
				><UiLucideIcon :name="clientIcon(item(row).clients[0])" :size="13" /><span class="sessions-truncate">{{
					item(row).clients[0]
				}}</span
				><small v-if="item(row).clients.length > 1">+{{ item(row).clients.length - 1 }}</small></span
			><span v-else class="sessions-muted">—</span>
		</template>
		<template #cell-models="{ row }">
			<span v-if="item(row).models.length" class="sessions-stack" :title="item(row).models.join(' · ')"
				><ModelName :model="item(row).models[0]" :size="15" truncate /><small v-if="item(row).models.length > 1"
					>+{{ item(row).models.length - 1 }}</small
				></span
			><span v-else class="sessions-muted">—</span>
		</template>
		<template #cell-request_count="{ row }"
			><span class="sessions-value">{{ formatCount(item(row).request_count) }}</span></template
		>
		<template #cell-branch_count="{ row }"
			><span :class="{ 'sessions-muted': !item(row).branch_count, 'sessions-multiple': item(row).branch_count > 1 }">{{
				formatCount(item(row).branch_count)
			}}</span></template
		>
		<template #cell-compression_count="{ row }"
			><span :class="{ 'sessions-muted': !item(row).compression_count }">{{
				formatCount(item(row).compression_count)
			}}</span></template
		>
		<template #cell-total_tokens="{ row }"
			><span :title="formatCount(item(row).total_tokens)">{{ tokens(item(row).total_tokens) }}</span></template
		>
		<template #cell-spend="{ row }"
			><span class="sessions-value">{{ money(item(row).spend, "significant") }}</span></template
		>
		<template #cell-duration="{ row }">{{ elapsedSessionTime(item(row)) }}</template>
		<template #cell-last_seen="{ row }">
			<time class="sessions-time" :datetime="item(row).last_seen" :title="localLogTime(item(row).last_seen, true)"
				>{{ localLogTime(item(row).last_seen).slice(-8) }}<span>{{ localLogTime(item(row).last_seen).slice(0, -9) }}</span></time
			>
		</template>
		<template #cell-status="{ row }">
			<div class="sessions-status">
				<span :class="{ 'is-active': item(row).active_count > 0 }"
					><i />{{ item(row).active_count ? t("Session active") : t("Idle")
					}}<template v-if="item(row).active_count"> · {{ item(row).active_count }}</template></span
				>
				<span v-if="item(row).health.length" class="sessions-warning" :title="item(row).health.map(sessionHealthLabel).join(' · ')"
					><UiLucideIcon name="AlertTriangle" :size="12" />{{ sessionHealthLabel(item(row).health[0])
					}}<template v-if="item(row).health.length > 1"> +{{ item(row).health.length - 1 }}</template></span
				>
			</div>
		</template>
	</UiTable>
</template>
<style scoped>
.sessions-table :deep(.ui-table th),
.sessions-table :deep(.ui-table td) {
	padding-inline: 8px;
}
.sessions-table :deep(.ui-table td) {
	height: 54px;
}
.sessions-table :deep(.ui-table th:first-child),
.sessions-table :deep(.ui-table td:first-child) {
	padding-left: 14px;
}
.sessions-link,
.sessions-truncate {
	display: block;
	overflow: hidden;
	white-space: nowrap;
	text-overflow: ellipsis;
	min-width: 0;
	max-width: 100%;
}
.sessions-link {
	border: 0;
	background: none;
	color: var(--ui-text);
	font: inherit;
	font-weight: 600;
	text-align: left;
	padding: 0;
	cursor: pointer;
}
.sessions-table :deep(tr:hover) .sessions-link,
.sessions-link:focus-visible {
	color: var(--ui-primary);
}
.sessions-meta,
.sessions-stack,
.sessions-status span {
	display: flex;
	align-items: center;
	gap: 5px;
	min-width: 0;
}
.sessions-meta,
.sessions-time span,
.sessions-status span {
	font-size: 11.5px;
	line-height: 17px;
	color: var(--ui-text-muted);
}
.sessions-meta code {
	font-family: var(--ui-font-mono);
	font-size: 11px;
}
.sessions-legacy,
.sessions-stack small {
	border-radius: 4px;
	padding: 0 4px;
	background: var(--ui-surface-muted);
	color: var(--ui-text-muted);
	font-size: 11px;
	flex: none;
}
.sessions-muted {
	color: var(--ui-text-disabled);
}
.sessions-stack {
	font-size: 12px;
}
.sessions-stack > svg {
	color: var(--ui-text-muted);
}
.sessions-stack :deep(.model-name) {
	min-width: 0;
}
.sessions-time {
	display: flex;
	flex-direction: column;
	font-size: 12.5px;
}
.sessions-status span i {
	display: inline-block;
	width: 6px;
	height: 6px;
	border-radius: 50%;
	background: #a4b1c6;
}
.sessions-status span.is-active {
	color: #047857;
	font-weight: 600;
}
.sessions-status span.is-active i {
	background: #10a37f;
	box-shadow: 0 0 0 3px #10a37f1b;
}
.sessions-status span.sessions-warning {
	color: #a65405;
	gap: 3px;
	font-size: 11.5px;
}
.sessions-value {
	font-weight: 550;
	color: var(--ui-text);
}
.sessions-multiple {
	font-weight: 600;
	color: var(--ui-primary);
}
@media (max-width: 640px) {
	.sessions-table :deep(.ui-table--cards .ui-table__row) {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		padding: 9px;
		gap: 8px 10px;
	}
	.sessions-table :deep(.ui-table--cards .ui-table__row td) {
		display: flex;
		flex-direction: column;
		height: auto;
		min-width: 0;
		padding: 0;
		gap: 0;
		overflow: hidden;
	}
	.sessions-table :deep(.ui-table--cards .ui-table__row td:first-child) {
		grid-column: span 2;
	}
	.sessions-table :deep(.ui-table--cards .ui-table__row td:nth-child(10)) {
		grid-column: 3;
		grid-row: 2;
	}
	.sessions-table :deep(.ui-table--cards .ui-table__row td:last-child) {
		grid-column: 3;
		grid-row: 1;
	}
	.sessions-table :deep(.ui-table--cards .ui-table__row td:first-child)::before,
	.sessions-table :deep(.ui-table--cards .ui-table__row td:last-child)::before {
		display: none;
	}
	.sessions-identity,
	.sessions-stack {
		width: 100%;
	}
	.sessions-time {
		font-size: 12px;
	}
}
</style>
