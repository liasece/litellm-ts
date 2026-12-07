import type { MonotonePoint } from "../../platform/logic/MonotonePathLogic";
import type { SpeedChartRow } from "../logic/ModelSpeedLogic";
export interface SpeedAxisTick {
	value: number;
	coordinate: number;
	labelCoordinate: number;
	label: string;
}
export interface SpeedChartDot extends MonotonePoint {
	index: number;
	row: SpeedChartRow;
}
/** 右轴曲线的一个采样点：value 是该桶的 TTFT 秒数 */
export interface SpeedChartTtftDot extends MonotonePoint {
	index: number;
	value: number;
	row: SpeedChartRow;
}
export interface SpeedChartGeometry {
	width: number;
	height: number;
	left: number;
	right: number;
	top: number;
	bottom: number;
	/** 轴标签字号；手机版用更大字号，桌面版保持 10。 */
	labelSize: number;
	path: string;
	coordinates: number[];
	dots: SpeedChartDot[];
	xTicks: SpeedAxisTick[];
	yTicks: SpeedAxisTick[];
	/** 右侧 TTFT 轴刻度，单位秒；最大值由 TTFT 上限决定，与左轴 TPS 刻度无关。 */
	ttftTicks: SpeedAxisTick[];
	/** 右轴上限（秒），刻度与第二曲线的纵坐标共用同一个比例。 */
	ttftMaximum: number;
	/** 第二条曲线（TTFT）的路径；没有可测算首字延迟时为空字符串。 */
	ttftPath: string;
	/** 第二条曲线上的点，只含该桶确有 TTFT 样本的时段。 */
	ttftDots: SpeedChartTtftDot[];
}
