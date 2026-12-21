import { speedDistribution } from "./ModelSpeedLogic";
import type { SpeedMetric, SpeedScale, SpeedScales } from "../support/SpeedChartModels";
import type { SpeedModelSeries } from "../support/SpeedModels";

function identity(value: number) {
	return value;
}

function scaleFor(models: readonly SpeedModelSeries[], metric: SpeedMetric, bands: boolean): SpeedScale {
	const medians: number[] = [];
	let peak = 0;
	for (const model of models)
		for (const point of model.points) {
			const median = metric === "tps" ? point.p50_tps : point.p50_ttft;
			if (median == null || !Number.isFinite(median)) continue;
			medians.push(median);
			const upper = bands ? speedDistribution(point, metric)?.band?.[10] : undefined;
			peak = Math.max(peak, median, upper ?? 0);
		}
	medians.sort((a, b) => a - b);
	// 小样本时 P99 仍可能接近最大值。只在显示范围远高于多数时段的中位数时压缩长尾。
	const typical = medians[Math.floor((medians.length - 1) * 0.9)] ?? 0;
	const logarithmic = bands && typical > 0 && peak > 3 * typical;
	const unit = typical / 10;
	const project = logarithmic ? (value: number) => Math.log1p(value / unit) : identity;
	const unproject = logarithmic ? (value: number) => Math.expm1(value) * unit : identity;
	const magnitude = 10 ** Math.floor(Math.log10(peak || 1));
	const step = magnitude / 10;
	const top = Math.ceil((peak || 1) / (4 * step)) * 4 * step;
	const maximum = project(top);
	// 刻度位置按实际标签值回算，避免取整后指针读数与轴标签不一致。
	const ticks = Array.from({ length: 5 }, (_, i) => Number(unproject((maximum * i) / 4).toPrecision(2)));
	return { maximum, logarithmic, project, unproject, ticks };
}

/** 同一筛选结果中的所有卡片使用相同的两套刻度。 */
export function speedScales(models: readonly SpeedModelSeries[], bands: boolean): SpeedScales {
	return { tps: scaleFor(models, "tps", bands), ttft: scaleFor(models, "ttft", bands) };
}
