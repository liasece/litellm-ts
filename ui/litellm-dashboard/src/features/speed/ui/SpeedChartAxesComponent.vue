<script setup lang="ts">
import { computed } from "vue";
import { SPEED_TTFT_COLOR, formatTps, formatTtft } from "../logic/ModelSpeedLogic";
import type { SpeedChartGeometry } from "../support/SpeedChartModels";
const props = defineProps<{
	geometry: SpeedChartGeometry;
	/** 鼠标所在的十字准线位置（已夹在绘图区内）；没有悬停时为 undefined。 */
	cursor?: { x: number; y: number };
	/** 鼠标处在两条纵轴上对应的取值；右轴不可用时 ttft 为 null。 */
	cursorValues?: { tps: number; ttft: number | null };
	/** 准线所在时段的标签：纵向准线对齐到数据点，横轴读数就该是该点的时段。 */
	cursorLabel?: string;
}>();
const coordinate = (value: number) => String(Math.round(value * 1000) / 1000);
function clamp(value: number, min: number, max: number): number {
	return Math.min(Math.max(value, min), Math.max(min, max));
}
// 读数框的定位：纵向贴住准线并与两条纵轴同高，横向贴着各自的轴。位置全部夹在画布内，
// 鼠标靠近边缘时框不会溢出被 viewBox 裁掉。
const boxes = computed(() => {
	const cursor = props.cursor;
	if (!cursor) return undefined;
	const layout = props.geometry;
	const y = clamp(cursor.y, layout.top + 8, layout.height - layout.bottom - 8);
	return {
		y: y - 8,
		tpsX: layout.left + 2,
		ttftX: layout.width - layout.right - 46,
		timeX: clamp(cursor.x - 40, 0, layout.width - 80),
		timeY: layout.height - layout.bottom + 2,
	};
});
</script>
<template>
	<svg
		class="speed-chart-axes"
		:width="geometry.width"
		:height="geometry.height"
		:viewBox="'0 0 ' + geometry.width + ' ' + geometry.height"
		:style="'--speed-axis-font:' + geometry.labelSize + 'px'"
		aria-hidden="true"
	>
		<g stroke="#9ca3af" fill="none">
			<line
				:x1="geometry.left"
				:y1="geometry.height - geometry.bottom"
				:x2="geometry.width - geometry.right"
				:y2="geometry.height - geometry.bottom"
			/>
			<line :x1="geometry.left" :y1="geometry.top" :x2="geometry.left" :y2="geometry.height - geometry.bottom" />
			<line
				v-for="tick in geometry.xTicks"
				:key="'x-' + tick.value"
				:x1="tick.coordinate"
				:x2="tick.coordinate"
				:y1="geometry.height - geometry.bottom + 6"
				:y2="geometry.height - geometry.bottom"
			/>
			<line
				v-for="tick in geometry.yTicks"
				:key="'y-' + tick.value"
				:x1="geometry.left - 6"
				:x2="geometry.left"
				:y1="tick.coordinate"
				:y2="tick.coordinate"
			/>
		</g>
		<g v-if="geometry.ttftMaximum > 0" :stroke="SPEED_TTFT_COLOR" fill="none" opacity="0.75">
			<line
				:x1="geometry.width - geometry.right"
				:y1="geometry.top"
				:x2="geometry.width - geometry.right"
				:y2="geometry.height - geometry.bottom"
			/>
			<line
				v-for="tick in geometry.ttftTicks"
				:key="'ttft-' + tick.value"
				:x1="geometry.width - geometry.right"
				:x2="geometry.width - geometry.right + 6"
				:y1="tick.coordinate"
				:y2="tick.coordinate"
			/>
		</g>
		<g fill="#9ca3af" stroke="none">
			<text
				v-for="tick in geometry.xTicks"
				:key="'x-label-' + tick.value"
				:x="tick.labelCoordinate"
				:y="geometry.height - geometry.bottom + 8"
				text-anchor="middle"
			>
				<tspan :x="tick.labelCoordinate" dy="0.71em">{{ tick.label }}</tspan>
			</text>
			<text
				v-for="tick in geometry.yTicks"
				:key="'y-label-' + tick.value"
				:x="geometry.left - 8"
				:y="tick.labelCoordinate"
				text-anchor="end"
			>
				<tspan :x="geometry.left - 8" dy="0.355em">{{ tick.label }}</tspan>
			</text>
		</g>
		<g :fill="SPEED_TTFT_COLOR" stroke="none">
			<text
				v-for="tick in geometry.ttftTicks"
				:key="'ttft-label-' + tick.value"
				:x="geometry.width - geometry.right + 8"
				:y="tick.labelCoordinate"
				text-anchor="start"
			>
				<tspan :x="geometry.width - geometry.right + 8" dy="0.355em">{{ tick.label }}</tspan>
			</text>
		</g>
		<g v-if="cursor" class="speed-chart-crosshair" stroke="#9ca3af" fill="none" stroke-dasharray="3 3">
			<path
				:d="
					'M' + coordinate(cursor.x) + ',' + geometry.top + 'L' + coordinate(cursor.x) + ',' + (geometry.height - geometry.bottom)
				"
			/>
			<path
				:d="'M' + geometry.left + ',' + coordinate(cursor.y) + 'L' + (geometry.width - geometry.right) + ',' + coordinate(cursor.y)"
			/>
		</g>
		<template v-if="cursor && cursorValues && boxes">
			<!-- 纵向取值：左轴是 TPS，右轴是 TTFT，读数框与横线同高，直接对得上刻度。 -->
			<g stroke="none" class="speed-chart-cursor-labels">
				<rect :x="boxes.tpsX" :y="boxes.y" width="42" height="16" rx="3" fill="#374151" />
				<text :x="boxes.tpsX + 21" :y="boxes.y + 8" text-anchor="middle" fill="#fff" dominant-baseline="central">
					{{ formatTps(cursorValues.tps) }}
				</text>
				<template v-if="cursorValues.ttft !== null">
					<rect :x="boxes.ttftX" :y="boxes.y" width="44" height="16" rx="3" :fill="SPEED_TTFT_COLOR" />
					<text :x="boxes.ttftX + 22" :y="boxes.y + 8" text-anchor="middle" fill="#fff" dominant-baseline="central">
						{{ formatTtft(cursorValues.ttft) }}s
					</text>
				</template>
			</g>
			<!-- 横向取值：贴底轴显示当前时段。 -->
			<g stroke="none" class="speed-chart-cursor-labels">
				<rect :x="boxes.timeX" :y="boxes.timeY" width="80" height="16" rx="3" fill="#374151" />
				<text :x="boxes.timeX + 40" :y="boxes.timeY + 8" text-anchor="middle" fill="#fff" dominant-baseline="central">
					{{ cursorLabel ?? "" }}
				</text>
			</g>
		</template>
	</svg>
</template>
