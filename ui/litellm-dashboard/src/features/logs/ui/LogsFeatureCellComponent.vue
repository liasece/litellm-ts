<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, onUpdated, ref, watch } from "vue";
import UiLucideIcon from "../../platform/ui/UiLucideIcon.vue";
import UiTooltip from "../../platform/ui/UiTooltip.vue";
import { appliedFeatures } from "../logic/LogsAppliedFeaturesLogic";
import type { LogEntry } from "../support/LogsModels";
const props = defineProps<{ log: LogEntry }>();
const badges = computed(() => appliedFeatures(props.log));

/**
 * 订阅账号徽标的横滚测量。
 *
 * 普通 Feature 徽标是 22px 高、最小宽 22px；订阅徽标的上限按普通徽标的两倍
 * （44px）收紧，所以账号名几乎总是溢出。必须测量真实溢出距离再让内层文本
 * 平移过去；只靠 CSS 固定小位移看不见滚动，固定大位移又会把短账号名推走。
 * 动画只在溢出时挂载，时长按距离换算成匀速，并提供悬停暂停方便阅读尾部。
 */
const marqueeViewport = ref<HTMLElement | null>(null);
const marqueeDistance = ref(0);
const marqueeDuration = ref(0);
let marqueeObserver: ResizeObserver | null = null;

function measureMarquee(): void {
	const element = marqueeViewport.value;
	if (!element) {
		marqueeDistance.value = 0;
		marqueeDuration.value = 0;
		return;
	}
	const distance = Math.max(0, element.scrollWidth - element.clientWidth);
	marqueeDistance.value = distance;
	// 匀速约 32px/s，但限制在可接受的往返区间内；短溢出也不会闪得太快。
	marqueeDuration.value = distance > 0 ? Math.min(12, Math.max(2.4, distance / 32)) : 0;
}

function scheduleMeasure(): void {
	void nextTick(measureMarquee);
}

function observeMarquee(): void {
	marqueeObserver?.disconnect();
	marqueeObserver = null;
	if (typeof ResizeObserver !== "undefined" && marqueeViewport.value) {
		marqueeObserver = new ResizeObserver(measureMarquee);
		marqueeObserver.observe(marqueeViewport.value);
	}
}

onMounted(() => {
	scheduleMeasure();
	observeMarquee();
});

onUpdated(() => {
	scheduleMeasure();
	observeMarquee();
});

watch(
	badges,
	() => {
		scheduleMeasure();
	},
	{ deep: true },
);

onBeforeUnmount(() => {
	marqueeObserver?.disconnect();
	marqueeObserver = null;
});
</script>

<template>
	<div v-if="badges.length" class="logs-features" data-testid="logs-features">
		<UiTooltip v-for="badge in badges" :key="badge.id" placement="top" popup-class="logs-feature-tip">
			<span
				class="logs-feature"
				:class="'logs-feature--' + badge.tone"
				:data-feature="badge.id"
				:aria-label="badge.label + (badge.detail ? '：' + badge.detail : '')"
			>
				<UiLucideIcon :name="badge.icon" :size="14" :stroke-width="2" />
				<!-- 订阅账号名可能很长：徽标限宽为普通徽标的两倍，内部只横滚账号名本身（去供应商前缀）；完整 detail 仍在悬停气泡与 aria-label 中 -->
				<span
					v-if="badge.id === 'subscription_account' && badge.inlineText"
					ref="marqueeViewport"
					class="logs-feature-marquee"
					:class="{ 'logs-feature-marquee--scrolling': marqueeDistance > 0 }"
					:title="badge.detail"
					:style="{
						'--logs-feature-marquee-distance': marqueeDistance + 'px',
						'--logs-feature-marquee-duration': marqueeDuration + 's',
					}"
				>
					<span class="logs-feature-marquee-text">{{ badge.inlineText }}</span>
				</span>
				<span v-else-if="badge.count > 1" class="logs-feature-count">{{ badge.count }}</span>
			</span>
			<template #content>
				<div class="logs-feature-popover" :aria-label="badge.label">
					<div class="logs-feature-popover-title">
						<UiLucideIcon :name="badge.icon" :size="14" />{{ badge.label }}
						<span v-if="badge.count > 1" class="logs-feature-popover-count">×{{ badge.count }}</span>
					</div>
					<div class="logs-feature-popover-desc">{{ badge.description }}</div>
					<div v-if="badge.detail" class="logs-feature-popover-detail">{{ badge.detail }}</div>
				</div>
			</template>
		</UiTooltip>
	</div>
	<span v-else class="logs-feature-empty">-</span>
</template>
