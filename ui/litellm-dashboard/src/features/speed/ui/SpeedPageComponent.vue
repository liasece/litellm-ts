<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from "vue";
import UiSelect from "../../platform/ui/UiSelect.vue";
import UiInput from "../../platform/ui/UiInput.vue";
import UiAlert from "../../platform/ui/UiAlert.vue";
import UiSpinner from "../../platform/ui/UiSpinner.vue";
import UiInputNumber from "../../platform/ui/UiInputNumber.vue";
import SpeedEmptyStateComponent from "./SpeedEmptyStateComponent.vue";
import { formatNumberWithCommas } from "../../formatting/logic/NumberFormattingLogic";
import { getProviderLogoAndName, modelSupplier } from "../../providers/logic/ProviderIdentityLogic";
import ModelName from "../../providers/ui/ModelNameComponent.vue";
import {
	filterSpeedModels,
	formatTtft,
	resolveSpeedAxisMax,
	resolveSpeedTtftMax,
	SPEED_RANGE_OPTIONS,
	sortSpeedModels,
	speedChartAxisEnd,
	speedModelKey,
	speedStrokeColor,
} from "../logic/ModelSpeedLogic";
import { createModelSpeedStore } from "../stores/ModelSpeedStore";
import ModelSpeedCardComponent from "./ModelSpeedCardComponent.vue";
import "./SpeedStyles.css";
const store = createModelSpeedStore(),
	state = store.state;
// 「现在」要跟着走：computed 不会因为时间流逝重新求值，页面开着不动时右端会停在打开
// 那一刻，半小时后看起来就像「最右侧是上一段时间」。用一个每分钟推进的时钟驱动它。
const clock = ref(Date.now()),
	models = computed(() => sortSpeedModels(filterSpeedModels(state.data?.models ?? [], state.query))),
	// 区间包含今天时，图中最后一个桶还没走完；横轴右端取此刻，避免画到下一个整点。
	axisEnd = computed(() => speedChartAxisEnd(state.data?.end_date ?? "", state.data?.timezone ?? state.timezone, new Date(clock.value))),
	axisMax = computed(() => resolveSpeedAxisMax(models.value)),
	ttftMax = computed(() => resolveSpeedTtftMax(models.value)),
	without = computed(() =>
		(state.data?.models_without_speed ?? []).map((entry) => {
			const supplier = modelSupplier(entry.model, entry.provider);
			return { ...entry, supplier: supplier, supplierLabel: supplier ? getProviderLogoAndName(supplier).displayName : "" };
		}),
	),
	count = computed(() => state.data?.models.length ?? 0);
function withoutTitle(entry: { model: string; supplierLabel: string; calls: number }): string {
	const identity = entry.supplierLabel ? entry.model + " · " + entry.supplierLabel : entry.model;
	return identity + " · " + entry.calls + " 次调用";
}
const saturationDraft = ref<number | null>(state.saturationTps),
	gradient = computed(
		() =>
			"linear-gradient(90deg, " +
			speedStrokeColor(0, state.saturationTps) +
			", " +
			speedStrokeColor(state.saturationTps / 2, state.saturationTps) +
			", " +
			speedStrokeColor(state.saturationTps, state.saturationTps) +
			")",
	);
function changeSaturation(value: number | null) {
	saturationDraft.value = value;
	if (value !== null) store.setSaturationTps(value);
}
function commitSaturation() {
	store.setSaturationTps(saturationDraft.value);
	saturationDraft.value = state.saturationTps;
}
let clockTimer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
	store.initialize();
	clockTimer = setInterval(() => {
		if (document.visibilityState === "visible") clock.value = Date.now();
	}, 60000);
});
onBeforeUnmount(() => {
	if (clockTimer !== undefined) clearInterval(clockTimer);
	store.dispose();
});
</script>
<template>
	<div class="speed-page">
		<div class="speed-header">
			<div>
				<h1>Speed</h1>
				<p>
					输出 TPS = 输出 token 数 ÷（总耗时 − TTFT），与 Logs 页「TPS → Output」同一口径。
					按<strong>实际执行请求的上游模型与供应商</strong>归组： 发生 fallback 时算在真正执行的模型上，而不是客户端请求的模型名；
					同一个上游模型由不同供应商执行时分开显示，卡片上标注实际供应商并配图标。 只统计输出不少于
					{{ state.data?.min_output_tokens ?? 20 }} 个 token、且 TTFT 之后仍有可测量生成窗口的调用；TTFT
					与总耗时相等、或生成窗口不足总耗时 1% 或不足 {{ state.data?.min_generation_window_ms ?? 300 }} 毫秒的请求
					（如非流式、上游缓冲整段回答）不计入。曲线上的点与卡片右上角都取逐请求 TPS 的中位数，避免少数长请求把整体印象拉偏；
					悬停提示与卡片底部仍给出 token 加权的平均值（Σ输出 token ÷ Σ生成秒数）作对照，它不是各请求 TPS
					的算术平均。每个时间段至少要有
					{{ state.data?.min_bucket_requests ?? 3 }} 个请求才作为数据点，样本不足的时段留空、曲线在那里断开。 纵轴固定从 0
					起，曲线越红表示越快；颜色在设定的上限处饱和（默认 250 TPS）。右侧蓝色轴是同一批请求的首字延迟中位数（TTFT = 首字时刻 −
					请求到达），单位秒，越低越快，它与 TPS 共用左图的时段但不共用比例：TTFT 同样取中位数，按请求数汇总。
				</p>
			</div>
			<div class="speed-header-controls">
				<div class="speed-saturation" title="颜色达到纯红的速度上限，保存在当前浏览器">
					<span>颜色上限</span>
					<UiInputNumber
						:model-value="saturationDraft"
						:min="1"
						:max="10000"
						:step="10"
						:precision="0"
						aria-label="颜色饱和上限 TPS"
						@update:model-value="changeSaturation"
						@blur="commitSaturation"
						@press-enter="commitSaturation"
					/>
					<span>TPS</span>
				</div>
				<UiSelect
					:model-value="state.rangeDays"
					:options="SPEED_RANGE_OPTIONS"
					aria-label="统计区间"
					@update:model-value="store.setRange(Number($event))"
				/>
			</div>
		</div>
		<UiAlert v-if="state.error" type="error" title="加载模型速度失败">{{ state.error.message || "请稍后重试" }}</UiAlert>
		<div v-if="state.loading && !state.data" class="speed-loading">
			<UiSpinner />
			<p>正在加载模型速度…</p>
		</div>
		<template v-if="state.data"
			><div class="speed-summary">
				<span
					>{{ state.range.startDate }} 至 {{ state.range.endDate }}（{{ state.timezone }}，{{
						state.data.bucket === "hour" ? "按小时聚合" : "按天聚合"
					}}）</span
				><span class="speed-separator">|</span><span>{{ formatNumberWithCommas(count) }} 个模型/供应商组合有可测算的输出速度</span
				><template v-if="without.length"
					><span class="speed-separator">|</span
					><span>另有 {{ formatNumberWithCommas(without.length) }} 个模型/供应商组合有调用但没有可测算输出</span></template
				><template v-if="count"
					><span class="speed-separator">|</span
					><span class="speed-legend"
						><span>越红越快</span><span aria-hidden="true" :style="{ background: gradient }" /><span
							>0 / {{ state.saturationTps }} TPS</span
						></span
					><template v-if="ttftMax > 0"
						><span class="speed-separator">|</span
						><span class="speed-legend speed-legend-ttft"
							><span>蓝线 TTFT</span><span aria-hidden="true" class="speed-legend-ttft-swatch" /><span
								>0 / {{ formatTtft(ttftMax) }} s</span
							></span
						></template
					></template
				>
			</div>
			<UiInput
				v-if="count"
				v-model="state.query"
				clearable
				aria-label="搜索模型或供应商"
				class="speed-search"
				placeholder="搜索模型或供应商"
			/>
			<div v-if="models.length" class="speed-grid">
				<ModelSpeedCardComponent
					v-for="model in models"
					:key="speedModelKey(model)"
					:model="model"
					:buckets="state.data.buckets"
					:bucket="state.data.bucket"
					:timezone="state.data.timezone"
					:y-max="axisMax"
					:ttft-max="ttftMax"
					:saturation-tps="state.saturationTps"
					:axis-end="axisEnd"
				/>
			</div>
			<SpeedEmptyStateComponent
				v-else
				:description="count ? '没有匹配「' + state.query.trim() + '」的模型或供应商' : '所选区间内没有可测算的输出速度数据'"
			/>
			<div v-if="without.length" class="speed-without">
				<div>有调用但没有可测算输出速度的模型/供应商组合</div>
				<p>
					这些模型/供应商组合在区间内只有不可测算的调用（例如图片生成、检索工具、失败请求，输出不足
					{{ state.data.min_output_tokens ?? 20 }} 个 token，或首字之后的生成窗口短于
					{{ state.data.min_generation_window_ms ?? 300 }} 毫秒），或者每个时段的样本都少于
					{{ state.data.min_bucket_requests ?? 3 }} 个请求；因此没有 TPS 曲线。列出它们是为了说明「为什么这里有模型却没有图」。
				</p>
				<div class="speed-without-models">
					<ModelName
						v-for="entry in without"
						:key="speedModelKey(entry)"
						class="speed-without-model"
						:model="entry.model"
						:provider="entry.supplier"
						:size="14"
						:title="withoutTitle(entry)"
					>
						<span class="speed-without-name">{{ entry.model }}</span>
						<span v-if="entry.supplierLabel" class="speed-without-provider">· {{ entry.supplierLabel }}</span>
						<span class="speed-without-calls">({{ formatNumberWithCommas(entry.calls) }})</span>
					</ModelName>
				</div>
			</div>
		</template>
	</div>
</template>
