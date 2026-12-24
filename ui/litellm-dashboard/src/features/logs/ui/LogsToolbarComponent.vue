<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiHeaderFilterButton from "../../platform/ui/UiHeaderFilterButton.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import LogsTimeFilterComponent from "./LogsTimeFilterComponent.vue";
import { LIVE_TAIL_INTERVAL_OPTIONS } from "../support/LogsConstants";
import { formatTimeRangeText } from "../logic/LogsTimeRangeLogic";
import type { LogsTimeRangeSelection } from "../logic/LogsTimeRangeLogic";
const props = defineProps<{
	liveTailIntervalMs: number;
	liveTailEnabled: boolean;
	/** 实时通道是否在线；自适应布局里它只体现在 Live Tail 开关旁的小圆点上。 */
	liveTailConnected: boolean;
	fetching: boolean;
	/** 当前时间窗；工具栏直接展示范围，读者不必先打开表头筛选才能确认自己在看哪一段。 */
	startTime: string;
	endTime: string;
	startUnbounded: boolean;
	endUnbounded: boolean;
	customDate: boolean;
	selectedInterval: { value: number; unit: string };
	/** 当前 Status 筛选值；Failures only 快速筛选据此回显与撤销。 */
	statusFilter?: string;
}>();
const emit = defineEmits<{
	"live-enabled": [value: boolean];
	"live-interval": [value: number];
	"status-filter": [value: string];
	"time-range": [value: LogsTimeRangeSelection];
	refresh: [];
}>();
const timeLabel = computed(() =>
	formatTimeRangeText({
		startTime: props.startTime,
		endTime: props.endTime,
		startUnbounded: props.startUnbounded,
		endUnbounded: props.endUnbounded,
		preset: props.customDate ? null : props.selectedInterval,
	}),
);
const failuresOnly = computed(() => props.statusFilter === "failure");
function inputValue(event: Event): string {
	return (event.target as HTMLSelectElement).value;
}
function applyTimeRange(value: LogsTimeRangeSelection, close: () => void) {
	emit("time-range", value);
	close();
}
/** 一次点击把列表收敛到失败请求；再次点击只撤销 Status，不碰其它筛选。 */
function toggleFailures(): void {
	emit("status-filter", failuresOnly.value ? "" : "failure");
}
</script>
<template>
	<div class="logs-toolbar">
		<div class="logs-toolbar-row">
			<div class="logs-toolbar-options">
				<UiHeaderFilterButton :label="t('Time range') + ' ' + timeLabel" :fields="[]">
					<template #trigger
						><UiIcon name="CalendarOutlined" /><span class="logs-time-button__label" :title="timeLabel">{{
							timeLabel
						}}</span></template
					>
					<template #default="{ close }">
						<LogsTimeFilterComponent
							:start-time="startTime"
							:end-time="endTime"
							:start-unbounded="startUnbounded"
							:end-unbounded="endUnbounded"
							:is-custom-date="customDate"
							:selected-interval="selectedInterval"
							@apply="applyTimeRange($event, close)"
							@dismiss="close"
						/>
					</template>
				</UiHeaderFilterButton>
				<slot name="quick-filters"
					><button
						type="button"
						class="logs-quick-filter"
						:class="{ 'logs-quick-filter--active': failuresOnly }"
						:aria-pressed="failuresOnly"
						:title="t('Show only failed requests')"
						@click="toggleFailures"
					>
						<UiLucideIcon name="AlertTriangle" :size="14" />{{ t("Failures only") }}
					</button></slot
				>
				<div class="logs-live-switch">
					<span>{{ t("Live Tail") }}</span
					><UiSwitch :label="t('Live Tail')" :model-value="liveTailEnabled" @update:model-value="emit('live-enabled', $event)" />
					<!-- 指示灯：绿色=通知通道在线，琥珀色=断线重连中（这段时间靠空闲轮询兜底刷新） -->
					<span
						v-if="liveTailEnabled"
						class="logs-live-dot"
						:class="liveTailConnected ? 'logs-live-dot-online' : 'logs-live-dot-offline'"
						role="img"
						:aria-label="liveTailConnected ? t('Live tail connected') : t('Live tail reconnecting')"
						:title="
							liveTailConnected
								? t('Live tail connected: new requests stream in as they finish')
								: t('Live tail reconnecting: the list keeps refreshing on the idle interval')
						"
					/>
					<select
						v-if="liveTailEnabled"
						:aria-label="t('Live Tail refresh interval')"
						class="logs-native-select logs-live-interval"
						:value="liveTailIntervalMs"
						@change="emit('live-interval', Number(inputValue($event)))"
					>
						<template v-for="option in LIVE_TAIL_INTERVAL_OPTIONS" :key="option.value"
							><option v-if="option.value > 0" :value="option.value">{{ option.label }}</option></template
						>
					</select>
				</div>
			</div>
			<UiButton variant="primary" :aria-label="t('Refresh')" :title="t('Fetch data')" :disabled="fetching" @click="emit('refresh')"
				><template #icon><UiIcon name="SyncOutlined" :class="{ 'logs-spinning': fetching }" /></template
				>{{ fetching ? t("Fetching") : t("Fetch") }}</UiButton
			>
		</div>
	</div>
</template>
