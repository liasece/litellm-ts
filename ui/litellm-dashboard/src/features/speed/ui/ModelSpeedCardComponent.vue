<script setup lang="ts">
import { t } from "@/features/platform/i18n/Locale";
import { computed } from "vue";
import { formatNumberWithCommas } from "../../formatting/logic/NumberFormattingLogic";
import { getProviderLogoAndName, modelSupplier } from "../../providers/logic/ProviderIdentityLogic";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import ProviderLogoComponent from "../../providers/ui/ProviderLogoComponent.vue";
import { buildSpeedChartRows, formatTps, formatTtft } from "../logic/ModelSpeedLogic";
import type { SpeedScales } from "../support/SpeedChartModels";
import type { SpeedBucket, SpeedModelSeries } from "../support/SpeedModels";
import ModelSpeedChartComponent from "./ModelSpeedChartComponent.vue";
const props = defineProps<{
	model: SpeedModelSeries;
	buckets: string[];
	bucket: SpeedBucket;
	timezone: string;
	scales: SpeedScales;
	bands: boolean;
	saturationTps: number;
	/** 横轴右端时刻（毫秒）：区间含今天时是「现在」，null 表示沿用最后一个桶。 */
	axisEnd?: number | null;
}>();
const rows = computed(() => buildSpeedChartRows(props.model.points, props.buckets, props.bucket, props.timezone));
// 后端已把历史 cliproxy 行归一成真实订阅供应商；这里再走一遍 modelSupplier，
// 兼容旧响应或缓存里的原始 provider，保证与 Logs 列表同一套身份识别。
const supplier = computed(() => modelSupplier(props.model.model, props.model.provider));
const provider = computed(() => (supplier.value ? getProviderLogoAndName(supplier.value) : null));
const title = computed(() => (provider.value ? props.model.model + " · " + provider.value.displayName : props.model.model));
</script>
<template>
	<div class="speed-card" data-testid="model-speed-card">
		<div class="speed-card-header">
			<div class="speed-card-name">
				<div class="speed-card-title" :title="title">
					<ModelName class="speed-card-model" :model="model.model" :provider="model.provider" :size="22" :truncate="true" />
				</div>
				<p class="speed-card-meta">
					<span v-if="provider" class="speed-card-provider" :title="provider.displayName + ' · ' + model.provider">
						<ProviderLogoComponent
							:provider="provider.displayName"
							:logo="provider.logo"
							alt=""
							image-class="speed-card-provider-logo"
							fallback-class="speed-card-provider-logo"
						/>
						<span class="speed-card-provider-name">{{ provider.displayName }}</span>
					</span>
					<span v-if="provider" class="speed-card-meta-separator" aria-hidden="true">·</span>
					<span class="speed-card-requests">{{ formatNumberWithCommas(model.requests) }} {{ t("usable requests") }}</span>
				</p>
			</div>
			<div class="speed-card-metric">
				<div>{{ formatTps(model.p50_tps) }}</div>
				<div>{{ t("Median TPS") }}</div>
			</div>
		</div>
		<ModelSpeedChartComponent
			class="speed-chart-slot"
			:rows="rows"
			:bucket="bucket"
			:timezone="timezone"
			:scales="scales"
			:bands="bands"
			:saturation-tps="saturationTps"
			:axis-end="axisEnd ?? null"
		/>
		<div class="speed-card-footer">
			{{ t("Average") }} {{ formatTps(model.avg_tps) }} {{ t("TPS · avg TTFT") }} {{ formatTtft(model.avg_ttft) }}
			{{ t("s · all calls") }} {{ formatNumberWithCommas(model.calls) }}
		</div>
	</div>
</template>
