import { monotoneSlopes } from "../../platform/logic/MonotonePathLogic";
import type { SpeedChartGeometry, SpeedMetric } from "../support/SpeedChartModels";

export interface SpeedDensityInput extends Pick<SpeedChartGeometry, "width" | "height" | "left" | "right" | "top" | "bottom"> {
	metric: SpeedMetric;
	maximum: number;
	coordinates: readonly number[];
	/** 每个有效桶按 P1、P10、…、P90、P99 排列，仅中间 98% 的范围参与绘制。 */
	quantiles: readonly (readonly number[] | null | undefined)[];
	project?: (value: number) => number;
	unproject?: (value: number) => number;
}

// 保持每个指标跨卡片的密度标尺相同。带宽使用真实 TPS / 秒，避免长尾压缩或缩放改变主体颜色。
const smoothing = {
	tps: { blur: 5.3, scale: 3.35 },
	ttft: { blur: 0.185, scale: 0.16 },
};

function gaussianCdf(z: number): number {
	if (z <= -4) return 0;
	if (z >= 4) return 1;
	return 0.5 + 0.5 * Math.tanh(0.79788456 * (z + 0.044715 * z * z * z));
}

/**
 * 用均匀分布近似每段的请求密度，经高斯核平滑。以 10% 为单位，两端 P1–P10、P90–P99 各占 0.9 个单位。
 * 上游限速或时间精度会让多个分位点重合，此时整段的质量集中在一点，不能跳过或除以零。
 */
function profile(q: readonly number[], levels: Float64Array, metric: SpeedDensityInput["metric"]): Float32Array {
	const { blur, scale } = smoothing[metric];
	const result = new Float32Array(levels.length);
	for (let i = 0; i < levels.length; i++) {
		const value = levels[i]!;
		if (value < q[0]! - 4 * blur || value > q[10]! + 4 * blur) continue;
		let density = 0;
		let previous = gaussianCdf((value - q[0]!) / blur);
		for (let k = 1; k <= 10; k++) {
			const width = q[k]! - q[k - 1]!;
			const z = (value - q[k]!) / blur;
			const next = gaussianCdf(z);
			const mass = k === 1 || k === 10 ? 0.9 : 1;
			const smoothed = width < 1e-6 * blur ? Math.exp(-0.5 * z * z) / (Math.sqrt(2 * Math.PI) * blur) : (previous - next) / width;
			density += mass * smoothed;
			previous = next;
		}
		result[i] = density * scale;
	}
	return result;
}

function sample(values: Float32Array, position: number): number {
	const i = Math.floor(position),
		t = position - i;
	return (values[i] ?? 0) * (1 - t) + (values[i + 1] ?? 0) * t;
}

interface Slice {
	x: number;
	q: number[];
	density: Float32Array;
	shift: number;
}

function curve(slices: Slice[], getValue: (slice: Slice) => number) {
	const points = slices.map((slice) => ({ x: slice.x, y: getValue(slice) }));
	const slopes = monotoneSlopes(points);
	return (i: number, t: number) => {
		const a = points[i]!,
			b = points[i + 1];
		if (!b) return a.y;
		const delta = b.y - a.y,
			width = b.x - a.x;
		const left = slopes[i]! * width,
			right = slopes[i + 1]! * width;
		return a.y + t * (left + t * (3 * delta - 2 * left - right + t * (left + right - 2 * delta)));
	};
}

interface DensityColumn {
	x: number;
	low: number;
	high: number;
	density: (row: number) => number;
}

function columns(slices: Slice[], start: number, end: number): DensityColumn[] {
	const p1 = curve(slices, (slice) => slice.q[0]!);
	const p99 = curve(slices, (slice) => slice.q[10]!);
	const median = curve(slices, (slice) => slice.q[5]!);
	const shift = curve(slices, (slice) => slice.shift);
	const result: DensityColumn[] = [];
	let i = 0,
		anchor = 0;
	for (let x = Math.floor(start); x < Math.ceil(end); x++) {
		const center = Math.min(end, Math.max(start, x + 0.5));
		while (i + 2 < slices.length && slices[i + 1]!.x < center) i++;
		const a = slices[i]!,
			b = slices[i + 1] ?? a;
		const t = a === b ? 0 : (center - a.x) / (b.x - a.x);
		const offset = shift(i, t);
		const weight = t * t * (3 - 2 * t);
		const mid = median(i, t);
		// 独立插值后的上下界极少数情况下会穿过中位线，尤其当相邻时间桶方差相差很大时。
		let low = Math.min(mid, p1(i, t)),
			high = Math.max(mid, p99(i, t));
		// 窄卡片上一列可能包含整个时间桶，不能因采样落在像素中心而漏掉 P1 和 P99。
		while (anchor < slices.length && slices[anchor]!.x <= x + 1) {
			const q = slices[anchor++]!.q;
			low = Math.min(low, q[0]!);
			high = Math.max(high, q[10]!);
		}
		result.push({
			x,
			low,
			high,
			density: (row) => {
				if (row + 1 <= low || row >= high) return 0;
				return (1 - weight) * sample(a.density, row + a.shift - offset) + weight * sample(b.density, row + b.shift - offset);
			},
		});
	}
	return result;
}

/** 每一段均独立计算，不跨缺少分位点的旧响应或空桶连接。横纵坐标以绘图区左下角为原点。 */
export function speedDensityBands(input: SpeedDensityInput, width: number, height: number): DensityColumn[][] {
	const { coordinates, maximum, metric, quantiles, project = (x) => x, unproject = (x) => x } = input;
	const plotWidth = input.width - input.left - input.right;
	if (plotWidth <= 0 || !(maximum > 0) || width <= 0 || height <= 0) return [];
	const levels = Float64Array.from({ length: height }, (_, i) => unproject(((i + 0.5) / height) * maximum));
	const positions = coordinates.map((x) => ((x - input.left) * width) / plotWidth);
	const result: DensityColumn[][] = [];
	let slices: Slice[] = [];
	function finish(index: number) {
		if (!slices.length) return;
		let start = slices[0]!.x,
			end = slices[slices.length - 1]!.x;
		if (slices.length === 1) {
			// 单个桶没有可连的相邻曲线，但仍有完整的密度分布。限制宽度，防止覆盖邻近缺口。
			const radius = Math.min(
				(6 * width) / plotWidth,
				(start - (positions[index - 1] ?? -Infinity)) / 3,
				((positions[index + 1] ?? Infinity) - end) / 3,
			);
			start -= radius;
			end += radius;
		}
		result.push(columns(slices, Math.max(0, start), Math.min(width, end)));
		slices = [];
	}
	for (let i = 0; i < positions.length; i++) {
		// 响应可能来自 Vue 的响应式数组。每桶只读取一次，避免在逐像素积分时反复经过代理。
		const row = quantiles[i];
		const values = row && Array.from(row);
		const x = positions[i]!;
		if (values?.length !== 11 || !values.every((v, j) => Number.isFinite(v) && v >= 0 && (j === 0 || v >= values[j - 1]!))) {
			finish(i - 1);
			continue;
		}
		const q = values.map((v) => Math.max(0, Math.min(1, project(v) / maximum)) * height);
		const previous = slices.at(-1);
		let shift = 0;
		if (previous) {
			// 以九个内部分位点位移的中位数对齐相邻分布。双峰占比变化时，避免在峰间画出斜向的高密度条。
			const deltas = q
				.slice(1, 10)
				.map((v, k) => v - previous.q[k + 1]!)
				.sort((a, b) => a - b);
			shift = previous.shift + deltas[4]!;
		}
		slices.push({ x, q, shift, density: profile(values, levels, metric) });
	}
	finish(positions.length - 1);
	return result;
}
