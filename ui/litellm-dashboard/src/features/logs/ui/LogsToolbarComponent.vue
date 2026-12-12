<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import UiButton from "../../platform/ui/UiButton.vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiSwitch from "../../platform/ui/UiSwitch.vue";
import { LIVE_TAIL_INTERVAL_OPTIONS } from "../support/LogsConstants";
defineProps<{
	liveTailIntervalMs: number;
	liveTailEnabled: boolean;
	/** 实时通道是否在线；自适应布局里它只体现在 Live Tail 开关旁的小圆点上。 */
	liveTailConnected: boolean;
	fetching: boolean;
}>();
const emit = defineEmits<{
	"live-enabled": [value: boolean];
	"live-interval": [value: number];
	refresh: [];
}>();
function inputValue(event: Event): string {
	return (event.target as HTMLSelectElement).value;
}
</script>
<template>
	<div class="logs-toolbar">
		<div class="logs-toolbar-row">
			<div class="logs-toolbar-options">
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
				<UiButton :aria-label="t('Refresh')" :title="t('Fetch data')" :disabled="fetching" @click="emit('refresh')"
					><template #icon><UiIcon name="SyncOutlined" :class="{ 'logs-spinning': fetching }" /></template
					>{{ fetching ? t("Fetching") : t("Fetch") }}</UiButton
				>
			</div>
		</div>
	</div>
</template>
