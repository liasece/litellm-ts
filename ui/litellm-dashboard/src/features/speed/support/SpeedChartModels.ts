export type SpeedMetric = "tps" | "ttft";
export interface SpeedScale {
	maximum: number;
	logarithmic: boolean;
	project: (value: number) => number;
	unproject: (value: number) => number;
	ticks: number[];
}
export type SpeedScales = Record<SpeedMetric, SpeedScale>;
export interface SpeedAxisTick {
	value: number;
	coordinate: number;
	labelCoordinate: number;
	label: string;
}
export interface SpeedChartGeometry {
	width: number;
	height: number;
	left: number;
	right: number;
	top: number;
	bottom: number;
	labelSize: number;
	coordinates: number[];
	xTicks: SpeedAxisTick[];
	gaps: { x: number; width: number }[];
}
