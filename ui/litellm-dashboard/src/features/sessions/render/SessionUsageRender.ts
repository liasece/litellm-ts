import type { SessionUsagePoint } from "../data/SessionDetailData";
import { inputHitRate } from "../logic/SessionDetailLogic";

export const usageEventColors = {
	model_switch: "#3152be",
	compact: "#743eb4",
	prune: "#a35224",
	continuation: "#148b85",
	resume: "#087593",
	retry: "#bc384f",
	fork: "#576176",
};
export const eventKinds = Object.keys(usageEventColors) as (keyof typeof usageEventColors)[];

/** 每个桶占同样宽度，线段、事件和指针定位都按桶中心对齐。 */
export function usageIndexAt(ratio: number, size: number) {
	return Math.min(size - 1, Math.max(0, Math.floor(ratio * size)));
}
function line(values: (number | null)[], max: number) {
	const width = 1000 / Math.max(1, values.length);
	let stroke = "",
		area = "";
	let start = -1;
	for (let i = 0; i < values.length; i++) {
		const value = values[i];
		if (value == null) continue;
		const x = (i + 0.5) * width,
			y = max === 0 ? 100 : 100 - (value * 100) / max;
		if (start === -1) {
			start = x;
			stroke += "M" + x + " " + y;
			area += "M" + x + " 100L" + x + " " + y;
		} else {
			stroke += "L" + x + " " + y;
			area += "L" + x + " " + y;
		}
		if (values[i + 1] == null) {
			area += "L" + x + " 100Z";
			// 缓存分母为空时断开曲线，孤立的有效采样保留一个短线标记。
			if (x === start) stroke += "h0.01";
			start = -1;
		}
	}
	return { stroke, area };
}
export function usageGeometry(points: readonly SessionUsagePoint[]) {
	const context = points.map((p) => p.context_tokens);
	const spending = points.map((p) => p.spend);
	const contextMax = Math.max(0, ...context);
	const spendMax = Math.max(0, ...spending);
	const rates = points.map(inputHitRate);
	return {
		contextMax,
		spendMax,
		context: line(context, contextMax),
		cache: line(rates, 100),
		cost: line(spending, spendMax),
		markers: eventKinds.flatMap((kind) => {
			const indexes = points.flatMap((p, i) => (p.events.includes(kind) ? [i] : []));
			return indexes.length ? [{ kind, indexes, color: usageEventColors[kind] }] : [];
		}),
	};
}
