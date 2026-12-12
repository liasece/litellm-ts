<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import UiIcon from "../../platform/ui/UiIcon.vue";
import UiTag from "../../platform/ui/UiTag.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { healthFailureReason } from "../logic/ModelHealthErrorLogic";
import type { ModelHealthStatus } from "../support/ModelModels";
const props = defineProps<{ status?: ModelHealthStatus; modelId: string }>();
defineEmits<{ check: [] }>();
/**
 * 失败原因来自 store 记录的最近一次检查。徽标只放得下状态词，列表里点完检查失败后
 * 原因原本没有入口可看，所以在不健康状态下悬停（或键盘聚焦）时展开说明。
 */
const reason = computed(() => healthFailureReason(props.status));
</script>
<template>
	<div class="model-health-badge">
		<UiTooltip placement="top" popup-class="model-health-tooltip">
			<UiTag
				appearance="tremor"
				:color="
					status?.loading ? 'blue' : status?.status === 'healthy' ? 'emerald' : status?.status === 'unhealthy' ? 'red' : 'gray'
				"
				:tabindex="reason ? 0 : undefined"
			>
				{{
					status?.loading || status?.status === "checking"
						? t("Checking")
						: status?.status === "healthy"
							? t("Healthy")
							: status?.status === "unhealthy"
								? t("Unhealthy")
								: t("Not checked")
				}}
			</UiTag>
			<template v-if="reason" #content
				><p class="model-health-tooltip__title">{{ t("Health check failed") }}</p>
				<pre class="model-health-tooltip__reason">{{ reason }}</pre>
			</template>
		</UiTooltip>
		<button
			class="model-icon-button model-health-refresh"
			:aria-label="t('Refresh health status')"
			:disabled="status?.loading"
			@click.stop="$emit('check')"
		>
			<UiIcon name="SyncOutlined" :size="12.4" :spin="status?.loading" />
		</button>
	</div>
</template>
