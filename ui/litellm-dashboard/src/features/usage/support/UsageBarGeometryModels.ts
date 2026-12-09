import type { ChartRow } from "../logic/UsageChartLogic";
export interface UsageAxisTick {
	x: number;
	markX?: number;
	y: number;
	text: string;
	transform?: string;
	anchor: "middle" | "end" | "start";
	dy: string;
}
export interface UsageBarShape {
	row: ChartRow;
	rowIndex: number;
	seriesIndex: number;
	x: number;
	y: number;
	width: number;
	height: number;
	/** 这一摞柱子里最上面那段。只有它带圆角，整摞看起来才像一根柱子而不是一叠方块。 */
	roundedTop?: boolean;
}
/** 一个类目在绘图区占的槽位；“无数据”的日期按这个槽位画灰带。 */
export interface UsageCategoryBand {
	index: number;
	x: number;
	y: number;
	width: number;
	height: number;
	/** 灰带跨了好几个面板时，“No data”写在哪个高度上。 */
	labelY?: number;
}
/**
 * 悬停命中所需要的绘图区范围。
 *
 * 指针只关心“鼠标落在哪一列、哪一段高度里”，不关心这张图画的是柱子还是折线，所以命中逻辑
 * 收这一份最小投影，柱状图与合并图各自提供自己的实现。
 */
export interface UsagePlotBox {
	left: number;
	top: number;
	plotWidth: number;
	plotHeight: number;
	horizontal: boolean;
}
export interface UsageBarGeometry extends UsagePlotBox {
	width: number;
	height: number;
	right: number;
	bottom: number;
	ranking: boolean;
	scale: { min: number; max: number; step: number; ticks: number[] };
	xTicks: UsageAxisTick[];
	yTicks: UsageAxisTick[];
	rightTicks: UsageAxisTick[];
	grid: { x1: number; y1: number; x2: number; y2: number }[];
	bars: UsageBarShape[];
	categoryBands: UsageCategoryBand[];
}
export interface UsageBarGeometryInput {
	data: readonly ChartRow[];
	index: string;
	categories: string[];
	width: number;
	height: number;
	yAxisWidth: number;
	horizontal?: boolean;
	ranking?: boolean;
	stack?: boolean;
	legendHeight?: number;
	showXAxis: boolean;
	rightAxisWidth?: number;
	xAxisLabelAngle?: number;
	/** 纵轴目标刻度条数；默认五条。被挤到半高的面板要减少刻度，否则刻度文字会互相压住。 */
	tickCount?: number;
	format: (value: number) => string;
	measureText: (text: string, fontSize: number) => number;
}
