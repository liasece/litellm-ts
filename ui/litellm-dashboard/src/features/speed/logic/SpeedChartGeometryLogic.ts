import { t } from "@/features/platform/i18n/Locale";
import { buildMonotonePath } from "../../platform/logic/MonotonePathLogic";
import { formatSpeedBucketLabel, type SpeedChartRow } from "./ModelSpeedLogic";
import { speedTimeTicks } from "./SpeedTimeTickLogic";
import type { SpeedBucket } from "../support/SpeedModels";
import type { SpeedAxisTick, SpeedChartGeometry, SpeedScale, SpeedMetric } from "../support/SpeedChartModels";

function visibleTicks(candidates: SpeedAxisTick[], limit: number, size: (tick: SpeedAxisTick) => number, gap: number): SpeedAxisTick[] {
	if (!candidates.length) return [];
	const sign = candidates.length > 1 && candidates[1]!.coordinate < candidates[0]!.coordinate ? -1 : 1;
	const start = sign === 1 ? 0 : limit;
	let end = sign === 1 ? limit : 0;
	const visible: SpeedAxisTick[] = [];
	for (let index = candidates.length - 1; index >= 0; index--) {
		const tick = candidates[index]!;
		let coordinate = tick.coordinate;
		if (index !== candidates.length - 1 && (sign * coordinate < sign * start || sign * coordinate > sign * end)) continue;
		const length = size(tick);
		if (index === candidates.length - 1) {
			const overflow = sign * (coordinate + (sign * length) / 2 - end);
			if (overflow > 0) coordinate -= overflow * sign;
		}
		if (sign * (coordinate - (sign * length) / 2 - start) >= 0 && sign * (coordinate + (sign * length) / 2 - end) <= 0) {
			visible.push({ ...tick, labelCoordinate: coordinate });
			end = coordinate - sign * (length / 2 + gap);
		}
	}
	return visible.reverse();
}
export function speedChartGeometry(input: {
	rows: readonly SpeedChartRow[];
	width: number;
	bucket: SpeedBucket;
	timezone: string;
	measureLabel: (label: string) => { width: number; height: number };
	/** 图形高度；默认桌面 150px，手机版传入更高的值。 */
	height?: number;
	/** 轴标签字号；默认 10，手机版传 12。 */
	labelSize?: number;
	/**
	 * 横轴右端时刻（毫秒）。区间包含今天时传「现在」，让最后一个未走完的桶与右边缘
	 * 之间留出它剩余的那段时间；省略或早于最后一个桶时沿用桶起点。
	 */
	axisEnd?: number | null;
}): SpeedChartGeometry {
	const { rows, width, bucket, timezone, measureLabel } = input;
	const labelSize = input.labelSize ?? 10,
		height = input.height ?? 150,
		scale = labelSize / 10,
		left = 43 + (labelSize - 10) * 2,
		top = 8,
		bottom = 18 + (labelSize - 10) * 2;
	// 标签变宽后按同一比例放大测量结果，避免把放不下的刻度也画上去。
	const measure = (label: string) => {
		const size = measureLabel(label);
		return { width: size.width * scale, height: size.height * scale };
	};

	const first = rows[0]?.timestamp ?? 0,
		last = rows[rows.length - 1]?.timestamp ?? first;
	const right = 8;
	const plotWidth = Math.max(0, width - left - right);
	// 轴右端默认是最后一个桶；区间含今天时再延伸到「现在」。不能用桶起点 + 一个桶宽，
	// 那正好是下一个整点，图上会多出一格还没发生的时段。
	const requestedAxisEnd = input.axisEnd != null && Number.isFinite(input.axisEnd) ? input.axisEnd : null;
	const extendsToNow = requestedAxisEnd !== null && requestedAxisEnd > last;
	const axisEnd = extendsToNow ? requestedAxisEnd : last;
	const x = (value: number) => left + (axisEnd === first ? plotWidth / 2 : ((value - first) / (axisEnd - first)) * plotWidth);
	const xCandidates = speedTimeTicks(first, axisEnd).map((value) => ({
		value,
		coordinate: x(value),
		labelCoordinate: x(value),
		label: formatSpeedBucketLabel(value, bucket, timezone),
	}));
	// 右端延伸到现在时补一个末端刻度：整点刻度都落在右侧之前，读者看不到右边缘是哪一刻，
	// 容易把它当成下一个整点。末端刻度带「现在」两字，明确曲线到此刻为止。
	if (extendsToNow && xCandidates[xCandidates.length - 1]?.value !== axisEnd) {
		xCandidates.push({ value: axisEnd, coordinate: x(axisEnd), labelCoordinate: x(axisEnd), label: t("Now") });
	}
	const coordinates = rows.map((row) => x(row.timestamp));
	const gaps: SpeedChartGeometry["gaps"] = [];
	for (let i = 0; i < rows.length; i++) {
		if (rows[i].tps !== null) continue;
		const start = i;
		while (rows[i + 1]?.tps === null) i++;
		const from = start === 0 ? left : (coordinates[start - 1] + coordinates[start]) / 2;
		const to = i === rows.length - 1 ? width - right : (coordinates[i] + coordinates[i + 1]) / 2;
		gaps.push({ x: from, width: Math.max(0, to - from) });
	}
	return {
		width,
		height,
		left,
		right,
		top,
		bottom,
		labelSize,
		coordinates,
		gaps,
		xTicks: visibleTicks(xCandidates, width, (tick) => measure(tick.label).width, 12 * scale),
	};
}

export function metricGeometry(rows: readonly SpeedChartRow[], layout: SpeedChartGeometry, metric: SpeedMetric, scale: SpeedScale) {
	const { height, top, bottom, coordinates } = layout;
	const y = (value: number) => top + (height - top - bottom) * (1 - scale.project(value) / scale.maximum);
	const points = rows.map((row, i) => (row[metric] === null ? null : { x: coordinates[i], y: y(row[metric]) }));
	const isolated = points.flatMap((point, i) => (point && !points[i - 1] && !points[i + 1] ? [point] : []));
	return {
		path: buildMonotonePath(points),
		points,
		isolated,
		ticks: scale.ticks.map((value) => ({ value, y: y(value) })),
		quantiles: rows.map((row) => (metric === "tps" ? row.tpsDistribution?.band : row.ttftDistribution?.band)),
	};
}
