import type { UsageAxisTick, UsageBarGeometry, UsageBarGeometryInput } from "./UsageBarGeometryModels";

/** 一块楼层的竖直占位。合并图上下两块各有一把自己的刻度。 */
export interface UsageFloor {
	top: number;
	height: number;
}

/** 一条堆叠流量带：一个实体在整段时间里的闭合轮廓。 */
export interface UsageMergedBand {
	label: string;
	seriesIndex: number;
	/** SVG 路径。范围里没有数据的那些天断开，不会落回零线。 */
	path: string;
}

/** 面板标题：`TOKENS` 立在柱子上方，`SPEND (USD)` 立在带子上方。 */
export interface UsagePanelLabel {
	text: string;
	x: number;
	y: number;
	anchor: "start" | "middle" | "end";
}

/**
 * 合并图的几何。
 *
 * 除了 `UsageBarGeometry` 那套悬停与坐标轴要用的字段，还多带两样东西：上面那块楼层的 token
 * 刻度（`scale`/`yTicks`，与柱状图同义）和下面那块楼层的花费刻度（`spendScale` 及带子路径）。
 * 拆成两个字段而不是把刻度混进一条轴，是因为两块楼层的量级差三四个数量级，混在一起会互相
 * 压平；坐标轴组件按 `panelLabels` 分别写标题，读者才知道哪根刻度说的是 token、哪根说的是钱。
 */
export interface UsageMergedGeometry extends UsageBarGeometry {
	spendScale: { min: number; max: number; step: number; ticks: number[] };
	barsFloor: UsageFloor;
	bandsFloor: UsageFloor;
	bands: UsageMergedBand[];
	/** 当日总额的走势线，压在带子上边界。 */
	totalPath: string;
	panelLabels: UsagePanelLabel[];
	/** 每天的槽位中心；悬停与十字线用它定位，不用再按宽度反推。 */
	positions: number[];
}

export interface UsageMergedGeometryInput extends Omit<UsageBarGeometryInput, "ranking" | "horizontal" | "stack"> {
	/** 下面那块楼层按这个字段集合分色，通常是花费。 */
	bandCategories: string[];
	/** 下方楼层的刻度文案；上面那块仍用继承来的 `format`。 */
	bandFormat: (value: number) => string;
	/** 日期列名，通常就是 `date`。 */
	index: string;
}

export type { UsageAxisTick };
