<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiDrawer from "../../platform/ui/UiDrawer.vue";
import UiTable from "../../platform/ui/UiTable.vue";
import type { UiTableColumn } from "../../platform/support/UiTypes";
import ProviderIdentityComponent from "../../providers/ui/ProviderIdentityComponent.vue";
import { activeRequestColumns } from "../../logs/support/LogsColumnModels";
import type { LogEntry } from "../../logs/support/LogsModels";
import LogsTableRowComponent from "../../logs/ui/LogsTableRowComponent.vue";
import { activeRequestsForAccount, type ActiveRequestsTarget } from "../logic/ActiveRequestLogic";
import { useCompactViewport } from "../../platform/logic/CompactViewport";

/**
 * 账号的在途请求侧边窗口。
 *
 * 卡片上只留一个「In progress · N」按钮，列表放进侧边窗口：额度卡片本来就窄，把表格内联
 * 进去会让每张卡片都长出一块表格，页面看起来没有层次。窗口比卡片宽得多，因此桌面上保留了
 * 调用类型列，手机上只留模型与已耗时；行仍然是日志列表的同一套单元格，点行去 Logs 看完整
 * 报文，能力没有减少。
 *
 * 行随 `state.activeRequests` 每 2 秒刷新，请求结束后自己消失，不需要手动刷新窗口。
 */
const props = defineProps<{ target: ActiveRequestsTarget | null; requests: readonly LogEntry[] }>();
const emit = defineEmits<{ close: []; select: [log: LogEntry] }>();

const compact = useCompactViewport();
/** 手机宽度放不下全部列，列集随之收窄；窗口标题与行内容不变。 */
const columns = computed(() => activeRequestColumns(compact.value));
const tableColumns = computed<readonly UiTableColumn[]>(() =>
	columns.value.map((column) => ({ key: column.id, label: column.label, width: column.fixedWidth ?? column.minWidth })),
);
const minWidth = computed(() => columns.value.reduce((total, column) => total + (column.fixedWidth ?? column.minWidth), 0));
const open = computed(() => props.target !== null);
const identity = computed(() => props.target?.identity ?? "");
const rows = computed(() => (props.target ? activeRequestsForAccount(props.requests, props.target.account.auth_index) : []));
/** 行来自通用表格，无法在这里静态展开；只在边界收窄一次。 */
function rowLog(row: Record<string, unknown>): LogEntry {
	return row as unknown as LogEntry;
}
</script>
<template>
	<UiDrawer
		:open="open"
		:aria-label="t('Requests in progress on') + ' ' + identity"
		width="clamp(560px, 62vw, 920px)"
		@close="emit('close')"
	>
		<template #title>
			<span class="cp-requests-title">
				<ProviderIdentityComponent v-if="target" :provider="target.account.provider" />
				<span class="cp-requests-title__name">{{ identity }}</span>
				<span class="cp-requests-title__count">{{ rows.length }} {{ t("in progress") }}</span>
			</span>
		</template>
		<div class="cp-requests">
			<p class="cp-secondary cp-xs cp-requests__hint">
				{{ t("Requests this account is serving right now. Open a row to inspect the full request in Logs.") }}
			</p>
			<UiTable v-if="rows.length" :columns="tableColumns" :rows="rows" row-key="request_id" fixed-layout :min-width="minWidth">
				<template #row="{ row }">
					<LogsTableRowComponent :log="rowLog(row)" :columns="columns" live @select="emit('select', $event)" />
				</template>
			</UiTable>
			<UiAlert v-else :title="t('No requests in progress')" class="cp-alert-with-description">{{
				t("This account finished everything it was running. New requests show up here within a couple of seconds.")
			}}</UiAlert>
		</div>
	</UiDrawer>
</template>
