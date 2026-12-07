import { buildMonotonePath } from "../../platform/logic/MonotonePathLogic";
import { formatSpeedBucketLabel, formatTtftAxis, type SpeedChartRow } from "./ModelSpeedLogic";
import { speedTimeTicks } from "./SpeedTimeTickLogic";
import type { SpeedBucket } from "../support/SpeedModels";
import type { SpeedAxisTick, SpeedChartGeometry } from "../support/SpeedChartModels";

/** Original fixed [0, max] Recharts scale; its final tick is the actual maximum. */
export function speedValueTicks(maximum: number): number[] {
	const max = maximum > 0 && Number.isFinite(maximum) ? maximum : 1;
	const rough = max / 4,
		power = Math.floor(Math.log10(rough)) + 1,
		magnitude = 10 ** power;
	const increment = power === 1 ? 0.1 : 0.05;
	const step = Math.ceil(Number((Math.ceil(rough / magnitude / increment - 1e-12) * increment * magnitude).toPrecision(15)));
	const values: number[] = [];
	for (let tick = 0; tick < max - 0.99 * step; tick += step) values.push(tick);
	return [...values, max];
} /**
 * Recharts preserveEnd uses the whole SVG boundary, not the plot boundary.
 * The old hidden measurement span is observed at body 16px/24px even though
 * the final SVG labels use 10px (OriginalGeometry.json records both).
 */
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
	maximum: number;
	/** 右轴（TTFT）上限，单位秒；0 或缺失时不画右轴与第二条曲线。 */
	ttftMaximum?: number;
	bucket: SpeedBucket;
	timezone: string;
	measureLabel: (label: string) => { width: number; height: number };
	/** 图形高度；默认沿用桌面的 88px，手机版传入更高的值。 */
	height?: number;
	/** 轴标签字号；默认 10，手机版传 12。 */
	labelSize?: number;
}): SpeedChartGeometry {
	const { rows, width, bucket, timezone, measureLabel } = input;
	const labelSize = input.labelSize ?? 10,
		height = input.height ?? 88,
		scale = labelSize / 10,
		left = 34 + (labelSize - 10) * 2,
		top = 4,
		bottom = 18 + (labelSize - 10) * 2;
	const ttftMaximum =
		input.ttftMaximum !== undefined && input.ttftMaximum > 0 && Number.isFinite(input.ttftMaximum) ? input.ttftMaximum : 0;
	// 标签变宽后按同一比例放大测量结果，避免把放不下的刻度也画上去。
	const measure = (label: string) => {
		const size = measureLabel(label);
		return { width: size.width * scale, height: size.height * scale };
	};
	const plotHeight = height - top - bottom;
	const first = rows[0]?.timestamp ?? 0,
		last = rows[rows.length - 1]?.timestamp ?? first;
	const maximum = input.maximum > 0 && Number.isFinite(input.maximum) ? input.maximum : 1;
	// 右轴刻度用左侧同样的字号与高度限制，按最宽的标签预留右边距：不预留时最右侧的
	// 曲线与刻度会压到图表边缘，窄卡片上还会互相重叠。
	const ttftCandidates =
		ttftMaximum > 0
			? speedValueTicks(ttftMaximum).map((value) => ({
					value,
					coordinate: top + plotHeight * (1 - value / ttftMaximum),
					labelCoordinate: top + plotHeight * (1 - value / ttftMaximum),
					label: formatTtftAxis(value),
				}))
			: [];
	const ttftTicks = visibleTicks(ttftCandidates, height, (tick) => measure(tick.label).height, 5);
	const ttftLabelWidth = Math.max(0, ...ttftTicks.map((tick) => measure(tick.label).width));
	const right = ttftMaximum > 0 ? Math.max(6, ttftLabelWidth + 12) : 6;
	const plotWidth = Math.max(0, width - left - right);
	const x = (value: number) => left + (last === first ? plotWidth / 2 : ((value - first) / (last - first)) * plotWidth);
	const y = (value: number) => top + plotHeight * (1 - value / maximum);
	const yTtft = (value: number) => top + plotHeight * (1 - value / ttftMaximum);
	const points = rows.map((row) => (row.tps === null ? null : { x: x(row.timestamp), y: y(row.tps) }));
	const dots = rows.flatMap((row, index) => (points[index] ? [{ ...points[index]!, row, index }] : []));
	const ttftPoints =
		ttftMaximum > 0
			? rows.map((row) => (row.ttft === null ? null : { x: x(row.timestamp), y: yTtft(row.ttft) }))
			: rows.map(() => null);
	const ttftDots = rows.flatMap((row, index) =>
		ttftPoints[index] && row.ttft !== null ? [{ ...ttftPoints[index]!, row, index, value: row.ttft }] : [],
	);
	const xCandidates = speedTimeTicks(first, last).map((value) => ({
		value,
		coordinate: x(value),
		labelCoordinate: x(value),
		label: formatSpeedBucketLabel(value, bucket, timezone),
	}));
	const yCandidates = speedValueTicks(maximum).map((value) => ({
		value,
		coordinate: y(value),
		labelCoordinate: y(value),
		label: String(Math.round(value)),
	}));
	return {
		width,
		height,
		left,
		right,
		top,
		bottom,
		labelSize,
		path: buildMonotonePath(points),
		coordinates: rows.map((row) => x(row.timestamp)),
		dots,
		xTicks: visibleTicks(xCandidates, width, (tick) => measure(tick.label).width, 28 * scale),
		yTicks: visibleTicks(yCandidates, height, (tick) => measure(tick.label).height, 5),
		ttftTicks,
		ttftMaximum,
		ttftPath: buildMonotonePath(ttftPoints),
		ttftDots,
	};
}
export function speedTooltipPosition(coordinate: number, size: number, start: number, end: number): number {
	const positive = coordinate + 10;
	return Math.max(start, positive + size > end ? coordinate - size - 10 : positive);
}
