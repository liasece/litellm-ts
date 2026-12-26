<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import { locale, t } from "../../platform/i18n/Locale";
import UiTable from "../../platform/ui/UiTable.vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiPopover from "../../platform/ui/UiPopover.vue";
import UiTimeRangeFilter from "../../platform/ui/UiTimeRangeFilter.vue";
import { QUICK_SELECT_OPTIONS } from "../../logs/support/LogsConstants";
import type { UiTableActiveFilter } from "../../platform/support/UiTableFilterModels";
import type { UiTableColumn, UiTableRow, UiTableSort } from "../../platform/support/UiTypes";
import { useMoneyFormatter } from "../../formatting/stores/PriceDisplayStore";
import { localLogTime } from "../../logs/logic/LogsPresentationLogic";
import { computeLogsColumnWidths } from "../../logs/logic/LogsTableLayoutLogic";
import CopyId from "../../logs/ui/details/LogDetailsCopyComponent.vue";
import Metric from "../../logs/ui/LogsMetricComponent.vue";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import { shortSessionId, sessionTitle, sessionHealthLabel, elapsedSessionTime } from "../logic/SessionPresentation";
import type { SessionRow, SessionDetailTab, SessionsLocation, SessionFilters } from "../support/SessionsModels";
import { sessionActiveFilters, removeSessionFilter, SESSION_RANGE_COLUMNS } from "../logic/SessionFilters";
import { sessionTimeFilters, sessionTimeSelection } from "../logic/SessionsLocation";
import SessionRange from "./SessionRangeComponent.vue";

const props = defineProps<{ rows: SessionRow[]; loading: boolean; columns: UiTableColumn[]; location: SessionsLocation }>();
const emit = defineEmits<{
	select: [row: SessionRow, tab?: SessionDetailTab];
	sort: [value: UiTableSort];
	filter: [filters: SessionFilters];
	apply: [entries: readonly UiTableActiveFilter[]];
}>();
const money = useMoneyFormatter();
const host = ref<HTMLElement>();
const available = ref(0);
let observer: ResizeObserver | undefined;
function measure() {
	available.value = host.value?.querySelector(".ui-table-scroll")?.clientWidth ?? 0;
}
onMounted(() => {
	measure();
	if (host.value && typeof ResizeObserver !== "undefined") {
		observer = new ResizeObserver(measure);
		observer.observe(host.value.querySelector(".ui-table-scroll") ?? host.value);
	}
});
onBeforeUnmount(() => observer?.disconnect());
// 和请求日志共享列宽分配。剩余空间交给会话标题、模型和归属，数字列宽度保持稳定。
const compact = computed(() => available.value > 0 && available.value < 1670);
const narrowWidths: Record<string, number> = { session: 244, status: 126, clients: 108, models: 150, identity: 135 };
function columnWidth(column: UiTableColumn) {
	if (compact.value && narrowWidths[column.key])
		return narrowWidths[column.key] + (locale.value !== "zh-CN" && column.key === "status" ? 48 : 0);
	return Number(column.width);
}
const layout = computed(() =>
	computeLogsColumnWidths(
		props.columns.map((c) => ({
			id: c.key,
			label: c.label,
			minWidth: columnWidth(c),
			fixedWidth: ["session", "models", "identity"].includes(c.key) ? undefined : columnWidth(c),
		})),
		available.value,
	),
);
const filters = computed(() => props.location.filters);
const active = computed(() => sessionActiveFilters(filters.value));
const time = computed(() => sessionTimeSelection(filters.value));
const numberHeaders = computed(() => props.columns.filter((c) => SESSION_RANGE_COLUMNS[c.key]));
const customSlots = computed(() =>
	props.columns
		.filter((c) => c.filterable)
		.flatMap((c) => ["filter-", "mobile-filter-"].map((prefix) => ({ slot: prefix + c.key, column: c }))),
);
function dismiss(slot: unknown) {
	(slot as { close: () => void }).close();
}
function range(patch: SessionFilters, slot: unknown) {
	emit("filter", { ...filters.value, ...patch });
	dismiss(slot);
}
const rowKey = (row: UiTableRow) => String(row.session_group_type) + ":" + String(row.session_group_id);
const selectedKeys = computed(() => {
	const group = props.location.detail?.group;
	return group ? [group.type + ":" + group.id] : [];
});
const item = (row: UiTableRow) => row as SessionRow;
const count = (n: number) => n.toLocaleString(locale.value);
const health = (row: SessionRow) => row.health.map(sessionHealthLabel).join(" · ");
const clientIcon = (name: string) =>
	name === "Codex" ? "Terminal" : name === "DSH" ? "Bot" : name === "Claude Code" ? "Code" : "MessageSquare";
// 多模型会话优先展示命中的候选，避免选了某个模型却只看到另一个模型名。
function matching(values: string[], chosen?: string[]) {
	return values.find((v) => chosen?.includes(v)) ?? values[0];
}
const client = (r: SessionRow) => matching(r.clients, filters.value.client);
const model = (r: SessionRow) => matching(r.models, filters.value.model_exact);
const alias = (r: SessionRow) => matching(r.aliases, filters.value.key_alias_exact);
const owner = (r: SessionRow) => matching(r.owners, filters.value.user_exact);
const showOwner = (r: SessionRow) => !r.aliases.length || (!filters.value.key_alias_exact?.length && !!filters.value.user_exact?.length);
const identity = (r: SessionRow) => (showOwner(r) ? owner(r) : alias(r));
const identityHint = (r: SessionRow) =>
	[r.aliases.length ? t("Key alias") + " · " + r.aliases.join(", ") : "", r.owners.length ? t("User") + " · " + r.owners.join(", ") : ""]
		.filter(Boolean)
		.join("\n");
function directFilter(key: "model_exact" | "client" | "key_alias_exact" | "user_exact", value: string) {
	const values = filters.value[key] ?? [];
	if (values.includes(value)) emit("filter", removeSessionFilter(filters.value, key, value));
	else
		emit(
			"apply",
			[...values, value].map((v) => ({ key, value: v, text: v, label: key, match: "exact" })),
		);
}
</script>
<template>
	<div ref="host" class="logs-table-host" :class="{ 'ss-compact': compact }">
		<UiTable
			class="logs-table sessions-table"
			:columns="columns"
			:rows="rows"
			:row-key="rowKey"
			:selected-keys="selectedKeys"
			row-clickable
			fixed-layout
			mobile-cards
			card-layout="compact-grid"
			compact
			manual-sort
			:loading="loading"
			:sort-by="location.sort ?? 'last_seen'"
			:sort-order="location.order ?? 'desc'"
			:column-widths="layout.widths"
			:min-width="layout.totalWidth"
			:active-filters="active"
			filter-layout="inset"
			@row-click="(row) => emit('select', item(row))"
			@sort="emit('sort', $event)"
			@filter-change="emit('apply', $event)"
			@remove-filter="(k, v) => emit('filter', removeSessionFilter(filters, k, v))"
			@clear-filters="emit('filter', {})"
		>
			<template v-for="entry in customSlots" :key="entry.slot" #[entry.slot]="slotProps">
				<UiTimeRangeFilter
					v-if="entry.column.key === 'last_seen'"
					v-bind="time"
					:presets="QUICK_SELECT_OPTIONS"
					:title="t('Last activity')"
					@apply="(v) => range(sessionTimeFilters(v), slotProps)"
					@dismiss="dismiss(slotProps)"
				/>
				<SessionRange
					v-else
					:filters="filters"
					:column="entry.column.key"
					:label="entry.column.label"
					@apply="(v) => range(v, slotProps)"
				/>
			</template>
			<template v-for="column in numberHeaders" :key="column.key" #[`header-${column.key}`]
				><span class="ss-number-label">{{ column.label }}</span></template
			>
			<template #empty
				><div class="ss-empty">
					<UiLucideIcon name="Filter" :size="20" />{{ t("No sessions found")
					}}<UiButton v-if="active.length" size="small" @click="emit('filter', {})">{{ t("Clear filters") }}</UiButton>
				</div></template
			>
			<template #cell-session="{ row }">
				<div class="ss-title">
					<button
						type="button"
						class="sessions-link"
						:class="{ 'ss-id': !item(row).title }"
						:title="item(row).title || item(row).session_group_id"
						@click.stop="emit('select', item(row))"
					>
						{{ sessionTitle(item(row)) }}
					</button>
					<span v-if="item(row).legacy" class="ss-legacy" :title="t('Legacy')" :aria-label="t('Legacy')"
						><UiLucideIcon name="CalendarClock" :size="13"
					/></span>
					<span class="ss-copy" :title="item(row).session_group_id"
						><code v-if="item(row).title">{{ shortSessionId(item(row).session_group_id).slice(0, 8) }}</code
						><CopyId compact :text="item(row).session_group_id" :label="t('Copy session ID')"
					/></span>
				</div>
			</template>
			<template #cell-last_seen="{ row }"
				><time
					class="logs-mono ss-time"
					:datetime="item(row).last_seen"
					:title="localLogTime(item(row).first_seen, true) + ' – ' + localLogTime(item(row).last_seen, true)"
					>{{ localLogTime(item(row).last_seen) }}</time
				></template
			>
			<template #cell-status="{ row }">
				<div class="ss-status">
					<span class="ss-state" :class="{ 'ss-online': item(row).active_count }"
						><i />{{ item(row).active_count ? t("Session active") : t("Idle")
						}}<template v-if="item(row).active_count > 1"> ×{{ item(row).active_count }}</template></span
					>
					<UiPopover v-if="item(row).health.length" :content="health(item(row))"
						><button
							class="ss-warning"
							type="button"
							:aria-label="health(item(row))"
							@click.stop="emit('select', item(row), 'requests')"
						>
							<UiLucideIcon name="AlertTriangle" :size="13" />{{
								compact || item(row).health.length > 1 || item(row).active_count > 1
									? item(row).health.length
									: sessionHealthLabel(item(row).health[0])
							}}
						</button></UiPopover
					>
				</div>
			</template>
			<template #cell-clients="{ row }">
				<button
					v-if="item(row).clients.length"
					class="ss-choice"
					type="button"
					:title="item(row).clients.join(' · ')"
					@click.stop="directFilter('client', client(item(row)))"
				>
					<UiLucideIcon :name="clientIcon(client(item(row)))" :size="14" /><span>{{ client(item(row)) }}</span
					><small v-if="item(row).clients.length > 1">+{{ item(row).clients.length - 1 }}</small></button
				><span v-else class="ss-muted">—</span>
			</template>
			<template #cell-models="{ row }">
				<UiPopover v-if="item(row).models.length" :content="item(row).models.join(' · ')"
					><button type="button" class="ss-choice" @click.stop="directFilter('model_exact', model(item(row)))">
						<ModelName :model="model(item(row))" :size="15" truncate /><small v-if="item(row).models.length > 1"
							>+{{ item(row).models.length - 1 }}</small
						>
					</button></UiPopover
				><span v-else class="ss-muted">—</span>
			</template>
			<template #cell-identity="{ row }">
				<UiPopover v-if="identity(item(row))" :content="identityHint(item(row))"
					><button
						class="ss-choice"
						type="button"
						@click.stop="directFilter(showOwner(item(row)) ? 'user_exact' : 'key_alias_exact', identity(item(row)))"
					>
						<span>{{ identity(item(row)) }}</span
						><small v-if="!showOwner(item(row)) && item(row).aliases.length > 1">+{{ item(row).aliases.length - 1 }}</small>
					</button></UiPopover
				><span v-else class="ss-muted">—</span>
			</template>
			<template #cell-request_count="{ row }"
				><button type="button" class="ss-number" :title="t('Requests')" @click.stop="emit('select', item(row), 'requests')">
					<Metric
						compact
						color="blue"
						:value="item(row).request_count"
						:max-value="100"
						:display="count(item(row).request_count)"
					/></button
			></template>
			<template #cell-branch_count="{ row }"
				><button
					v-if="item(row).branch_count"
					type="button"
					class="ss-number logs-mono"
					:class="{ 'ss-multiple': item(row).branch_count > 1 }"
					:title="t('Branch tree')"
					@click.stop="emit('select', item(row), 'branches')"
				>
					<UiLucideIcon v-if="item(row).branch_count > 1" name="GitBranch" :size="13" />{{
						count(item(row).branch_count)
					}}</button
				><span v-else class="ss-muted" :title="item(row).legacy ? t('Legacy') : t('Branches')">—</span></template
			>
			<template #cell-compression_count="{ row }"
				><button
					v-if="item(row).compression_count"
					type="button"
					class="ss-number logs-mono"
					:title="t('Compactions')"
					@click.stop="emit('select', item(row), 'usage')"
				>
					{{ count(item(row).compression_count) }}</button
				><span v-else class="ss-muted">—</span></template
			>
			<template #cell-total_tokens="{ row }"
				><button class="ss-number logs-mono" type="button" :title="t('Usage')" @click.stop="emit('select', item(row), 'usage')">
					{{ count(item(row).total_tokens) }}
				</button></template
			>
			<template #cell-spend="{ row }"
				><button
					class="ss-number logs-mono"
					type="button"
					:class="{ 'ss-muted': !item(row).spend }"
					:title="t('Spend (USD)') + ' · ' + item(row).spend"
					@click.stop="emit('select', item(row), 'usage')"
				>
					{{ money(item(row).spend, "significant") }}
				</button></template
			>
			<template #cell-duration="{ row }"
				><span class="logs-mono">{{ elapsedSessionTime(item(row)) }}</span></template
			>
		</UiTable>
	</div>
</template>
<style scoped src="./SessionsTableStyles.css"></style>
