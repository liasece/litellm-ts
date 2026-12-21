import { speedDensityBands, type SpeedDensityInput } from "../logic/SpeedDensityLogic";

// 比较不同卡片时，相同的请求密度应该有相同的色深，避免每张图各自拉满色阶。
function colorRamp(stops: number[]): number[][] {
	const rgb = stops.map((color) => [color >> 16, (color >> 8) & 255, color & 255]);
	return Array.from({ length: 1025 }, (_, index) => {
		const position = (1 - Math.exp((-1.42 * index) / 256)) * (stops.length - 1);
		const i = Math.floor(position);
		return rgb[i]!.map((v, channel) => Math.round(v + (rgb[i + 1]![channel]! - v) * (position - i)));
	});
}
const ramps = {
	tps: colorRamp([0xfff6ef, 0xffdecc, 0xffb49e, 0xfa8578, 0xdf5655]),
	ttft: colorRamp([0xeef7ff, 0xd2e9ff, 0x9bcbff, 0x6ba4f5, 0x4470d1]),
};

export function paintSpeedDensity(canvas: HTMLCanvasElement, input: SpeedDensityInput): void {
	const ratio = Math.max(1, Math.min(window.devicePixelRatio || 1, 2));
	const width = Math.round(input.width * ratio),
		height = Math.round(input.height * ratio);
	const left = Math.round(input.left * ratio),
		top = Math.round(input.top * ratio);
	const plotWidth = width - left - Math.round(input.right * ratio);
	const plotHeight = height - top - Math.round(input.bottom * ratio);
	if (canvas.width !== width) canvas.width = width;
	if (canvas.height !== height) canvas.height = height;
	const ctx = canvas.getContext("2d");
	if (!ctx) return;
	ctx.clearRect(0, 0, width, height);
	const bands = speedDensityBands(input, plotWidth, plotHeight);
	if (!bands.length) return;
	const colors = ramps[input.metric];
	const image = ctx.createImageData(plotWidth, plotHeight);
	for (const band of bands) {
		for (const { x, low, high, density } of band) {
			for (let row = Math.floor(low); row < Math.ceil(high); row++) {
				const edge = Math.min(row + 1 - low, high - row);
				const color = colors[Math.min(1024, Math.round(density(row) * 256))]!;
				const offset = 4 * ((plotHeight - 1 - row) * plotWidth + x);
				image.data[offset] = color[0]!;
				image.data[offset + 1] = color[1]!;
				image.data[offset + 2] = color[2]!;
				image.data[offset + 3] = 255 * Math.min(1, edge) * (0.38 + 0.62 * Math.min(1, edge / (5 * ratio)));
			}
		}
	}
	ctx.putImageData(image, left, top);
	// P1 到 P99 的纵向范围可能不足一个像素，保留边界线使其仍可见。
	ctx.lineWidth = 0.85 * ratio;
	ctx.strokeStyle = input.metric === "tps" ? "rgba(250,133,120,.46)" : "rgba(107,164,245,.46)";
	ctx.beginPath();
	for (const band of bands) {
		for (const bound of ["low", "high"] as const) {
			if (!band.length) continue;
			ctx.moveTo(left + band[0]!.x, top + plotHeight - band[0]![bound]);
			for (const column of band) ctx.lineTo(left + column.x + 0.5, top + plotHeight - column[bound]);
			const end = band[band.length - 1]!;
			ctx.lineTo(left + end.x + 1, top + plotHeight - end[bound]);
		}
	}
	ctx.stroke();
}
