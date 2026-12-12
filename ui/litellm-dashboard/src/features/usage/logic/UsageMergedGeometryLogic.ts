import { t } from "@/features/platform/i18n/Locale";
import { isNoDataRow } from "./UsageEmptyDaysLogic";
import { usageBarSize, usageSlotCenters } from "./UsagePlotSlotLogic";
import { equidistantStartTicks, preserveEndTicks, usageAxisScale, usageCategoryMetricSize } from "./UsageAxisScaleLogic";
import { buildMonotonePath, type MonotonePoint } from "../../platform/logic/MonotonePathLogic";
import type { UsageAxisTick, UsageBarShape } from "../support/UsageBarGeometryModels";
import type { UsageMergedBand, UsageMergedGeometry, UsageMergedGeometryInput, UsagePanelLabel } from "../support/UsageMergedGeometryModels";

/** 柱子楼层占「扣掉楼层间距之后」的高度比例，剩下的归流量带。 */
const BAR_SHARE = 0.7;
/** 楼层间距占可分配高度的比例，再夹在上下限之间：太窄两块楼层的刻度会挤在一起，太宽又白扔高度。 */
const GAP_SHARE = 0.09;
const GAP_MIN = 12;
const GAP_MAX = 30;
/** 面板标题立在各自绘图区上方这么高的位置，压不到上面的刻度。 */
const PANEL_LABEL_LIFT = 9;
/**
 * 绘图区上方留给上面那块楼层标题的高度。
 *
 * 标题画在绘图区之外，不给它留位置就会被 SVG 顶边裁掉。10px 的小标题基线落在 `top - 9`，
 * 所以这段留白要同时容纳字号上缘和那 9px 的间隔；卡片自己的图例是 HTML、画在图外面，不占这里。
 */
const PANEL_LABEL_ROOM = 21;
/** 花费楼层矮，三根刻度就够；照搬五根会让刻度文字互相压住。 */
const SPEND_TICKS = 3;
/**
 * 两套刻度的余量。
 *
 * token 只留一点点：柱子贴着顶边看着才满。花费多留一些，因为带子的上边界正好是总额线，
 * 顶到画布边上会被裁掉半条线。
 */
const TOKEN_HEADROOM = 1.02;
const SPEND_HEADROOM = 1.08;
/** 一行刻度文字大致占的高度，用来判断同一根轴上相邻刻度会不会压在一起。 */
const TICK_TEXT_HEIGHT = 20;

const finite = (value: unknown) => (Number.isFinite(Number(value)) ? Number(value) : 0);

/**
 * 堆叠流量带的一段闭合轮廓：上边界顺着走，下边界倒着走回来。
 *
 * `buildMonotonePath` 总是以 `M` 开头，把下边界那个 `M` 换成 `L` 就接上了。上下两条边界
 * 来自同一份累计值，相邻两条带的接缝因此严丝合缝，不会露出背景色。
 *
 * 范围里没有数据的那天两条边界都是 null，路径在那里断开：带子停住而不是落回零线，读者
 * 才不会把「那天没有请求」读成「那天花费是 0」。
 */
function bandPath(upper: readonly (MonotonePoint | null)[], lower: readonly (MonotonePoint | null)[]): string {
	let path = "",
		start = -1;
	for (let index = 0; index <= upper.length; index++) {
		const open = index < upper.length && upper[index] !== null && lower[index] !== null;
		if (open && start < 0) start = index;
		if (open || start < 0) continue;
		const top = upper.slice(start, index) as MonotonePoint[],
			bottom = (lower.slice(start, index) as MonotonePoint[]).reverse();
		path += buildMonotonePath(top, { closeIsolated: false });
		path += buildMonotonePath(bottom, { closeIsolated: false }).replace(/^M/, "L");
		path += "Z";
		start = -1;
	}
	return path;
}

/**
 * 一块楼层自己的刻度文字。
 *
 * 两块楼层各自过滤，不共用整张图的高度：合并之后一共七八条刻度，用整张图当范围筛的话，
 * 上面楼层的最后一条会落到楼层间距里，和下面楼层的第一条撞上。
 */
function floorTicks(
	ticks: readonly number[],
	position: (value: number) => number,
	floorTop: number,
	floorHeight: number,
	text: (value: number) => string,
): { at: number; text: string }[] {
	return preserveEndTicks(
		ticks.map((value) => position(value) - floorTop),
		ticks.map(() => TICK_TEXT_HEIGHT),
		floorHeight,
	).map((tick) => ({ at: floorTop + tick.coordinate, text: text(ticks[tick.index]!) }));
}

/**
 * 「上柱 + 下细带」合并图的几何。
 *
 * Token 柱保持堆叠柱状图的原样，花费在下方的窄楼层里画成按实体分色的平滑流量带，带子上边界
 * 再描一条深色细线表示当日总额。两层各占一块绘图区、共用左侧刻度槽，十亿级的 token 与百
 * 美元级的花费就不会挤在同一根轴上互相压平——这也是必须双纵轴的原因。
 *
 * 返回值仍是 `UsageBarGeometry`：悬停命中、灰带与指针都按 `top`/`plotHeight` 判断指针落在
 * 哪一列，所以把两块楼层合成一段连续的竖直范围，指针落在楼层间距里也算当天。
 */
export function usageMergedGeometry(input: UsageMergedGeometryInput): UsageMergedGeometry {
	const { data, categories, bandCategories, width, height, yAxisWidth, format, bandFormat, measureText } = input;
	const showXAxis = input.showXAxis !== false,
		right = 0,
		top = PANEL_LABEL_ROOM + (input.legendHeight ?? 0),
		bottom = showXAxis ? 30 : 0,
		available = Math.max(0, height - top - bottom),
		gap = Math.min(GAP_MAX, Math.max(GAP_MIN, Math.round(available * GAP_SHARE))),
		floors = Math.max(0, available - gap),
		barsHeight = Math.max(0, Math.round(floors * BAR_SHARE)),
		bandsHeight = Math.max(0, floors - barsHeight),
		bandsTop = top + barsHeight + gap,
		plotHeight = barsHeight + gap + bandsHeight;

	let tokenMax = 0,
		spendMax = 0;
	for (const row of data) {
		let tokens = 0,
			spend = 0;
		for (const key of categories) tokens += Math.max(0, finite(row[key]));
		for (const key of bandCategories) spend += Math.max(0, finite(row[key]));
		tokenMax = Math.max(tokenMax, tokens);
		spendMax = Math.max(spendMax, spend);
	}
	const tokenScale = usageAxisScale(0, tokenMax * TOKEN_HEADROOM, input.tickCount),
		spendScale = usageAxisScale(0, spendMax * SPEND_HEADROOM, Math.min(SPEND_TICKS, input.tickCount ?? SPEND_TICKS)),
		tokenY = (value: number) => top + barsHeight - ((value - tokenScale.min) / (tokenScale.max - tokenScale.min)) * barsHeight,
		spendY = (value: number) => bandsTop + bandsHeight - ((value - spendScale.min) / (spendScale.max - spendScale.min)) * bandsHeight;
	/*
	 * 左槽先量刻度文字，再决定宽度。
	 *
	 * 刻度文案由外部格式化器给出，币种前缀、单位后缀和精度都不由这张图决定；固定 76px 时
	 * 只能容纳短标签，换成 “CNY 499.9275” 就会压到画布左边界之外。量出来再加 14px（刻度
	 * 距左槽 8px、文字再左移 3px，最后留 3px 余量）之后，任何币种都不会被裁掉。
	 * 上限放在卡片宽度的 45%：汇率不可用时标签会变成一整句错误说明，不能让绘图区消失。
	 */
	const widestTick = [...tokenScale.ticks.map(format), ...spendScale.ticks.map(bandFormat)].reduce(
			(widest, label) => Math.max(widest, measureText(label, 12)),
			0,
		),
		left = Math.max(yAxisWidth, Math.min(width * 0.45, Math.ceil(widestTick) + 14)),
		plotWidth = Math.max(0, width - left - right);

	const { band, centers } = usageSlotCenters(left, plotWidth, data.length),
		barWidth = usageBarSize(band, 1);

	/* 一根柱子里只有最上面那段带圆角：整摞看着是一根柱子，而不是一叠方块。柱子从下往上堆，
	   所以先记下每列最高那段，再回填标记。 */
	const bars: UsageBarShape[] = [];
	for (let rowIndex = 0; rowIndex < data.length; rowIndex++) {
		let cumulative = 0,
			topIndex = -1;
		for (let seriesIndex = 0; seriesIndex < categories.length; seriesIndex++) {
			const value = Math.max(0, finite(data[rowIndex]?.[categories[seriesIndex]!]));
			if (value <= 0) continue;
			const from = tokenY(cumulative);
			cumulative += value;
			const to = tokenY(cumulative);
			bars.push({
				row: data[rowIndex]!,
				rowIndex,
				seriesIndex,
				x: centers[rowIndex]! - barWidth / 2,
				y: Math.min(from, to),
				width: barWidth,
				height: Math.abs(to - from),
			});
			topIndex = bars.length - 1;
		}
		if (topIndex >= 0) bars[topIndex]!.roundedTop = true;
	}

	/* 带子的点位取每天槽位中心，首尾各推到绘图区边缘：只留中心点的话，第一天和最后一天会被
	   样条收成尖角，看起来像花费在两端归零。 */
	const xs = centers.slice();
	if (xs.length > 1) {
		xs[0] = left;
		xs[xs.length - 1] = left + plotWidth;
	} else if (xs.length === 1) xs[0] = left + plotWidth / 2;

	const known = data.map((row) => !isNoDataRow(row)),
		running = data.map(() => 0),
		bands: UsageMergedBand[] = bandCategories.map((label, seriesIndex) => {
			const upper = data.map((row, day) => (known[day] ? running[day]! + Math.max(0, finite(row[label])) : null)),
				lower = data.map((_, day) => (known[day] ? running[day]! : null));
			for (let day = 0; day < data.length; day++) if (upper[day] !== null) running[day] = upper[day]!;
			const point = (value: number | null, day: number) => (value === null ? null : { x: xs[day]!, y: spendY(value) });
			return { label, seriesIndex, path: bandPath(upper.map(point), lower.map(point)) };
		});
	// 总额线单独一条：19 个实体时每条带只剩一道细缝，花费的走势全靠它认。
	const totalPath = buildMonotonePath(
		data.map((_, day) => (known[day] ? { x: xs[day]!, y: spendY(running[day]!) } : null)),
		{ closeIsolated: false },
	);

	const yTicks: UsageAxisTick[] = [
		...floorTicks(tokenScale.ticks, tokenY, top, barsHeight, format),
		...floorTicks(spendScale.ticks, spendY, bandsTop, bandsHeight, bandFormat),
	].map((tick) => ({
		x: left - 8,
		y: tick.at,
		text: tick.text,
		transform: "translate(-3, 0)",
		anchor: "end" as const,
		dy: "0.355em",
	}));

	const labels = data.map((row) => String(row.date ?? ""));
	const xTicks: UsageAxisTick[] = showXAxis
		? equidistantStartTicks(
				centers,
				labels.map((text) => measureText(text, usageCategoryMetricSize)),
				left,
				width,
			).map((tick) => ({
				x: tick.coordinate,
				y: top + plotHeight + 10,
				text: labels[tick.index]!,
				transform: "translate(0, 6)",
				anchor: "middle" as const,
				dy: "0.71em",
			}))
		: [];

	const panelLabels: UsagePanelLabel[] = [
		{ text: "TOKENS", x: left, y: top - PANEL_LABEL_LIFT, anchor: "start" },
		{ text: t("SPEND (USD)"), x: left, y: bandsTop - PANEL_LABEL_LIFT, anchor: "start" },
	];

	return {
		width,
		height,
		left,
		right,
		top,
		bottom,
		plotWidth,
		plotHeight,
		horizontal: false,
		ranking: false,
		scale: tokenScale,
		xTicks,
		yTicks,
		rightTicks: [],
		grid: [
			...tokenScale.ticks.map((value) => ({ x1: left, y1: tokenY(value), x2: left + plotWidth, y2: tokenY(value) })),
			{ x1: left, y1: bandsTop, x2: left + plotWidth, y2: bandsTop },
		],
		bars,
		categoryBands: data.map((_, index) => ({
			index,
			x: centers[index]! - band / 2,
			y: top,
			width: band,
			height: plotHeight,
			labelY: top + barsHeight / 2,
		})),
		spendScale,
		barsFloor: { top, height: barsHeight },
		bandsFloor: { top: bandsTop, height: bandsHeight },
		bands,
		totalPath,
		panelLabels,
		positions: centers,
	};
}
