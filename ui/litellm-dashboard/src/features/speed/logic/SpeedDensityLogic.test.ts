import { describe, expect, it } from "vitest";
import { speedDensityBands, type SpeedDensityInput } from "./SpeedDensityLogic";

const base: SpeedDensityInput = {
	metric: "tps",
	maximum: 200,
	width: 101,
	height: 200,
	left: 0,
	top: 0,
	right: 0,
	bottom: 0,
	coordinates: [0, 101],
	quantiles: [],
};

describe("Speed 分位色带", () => {
	it("相同数值跨度时，两端各占 9% 的区间比内侧 10% 区间密度低，平滑不越出 P1 和 P99", () => {
		const q = Array.from({ length: 11 }, (_, i) => 50 + i * 50);
		const [band] = speedDensityBands({ ...base, maximum: 600, quantiles: [q, q] }, 101, 600);
		const { low, high, density } = band![50]!;
		expect(low).toBe(50);
		expect(high).toBe(550);
		expect(density(49)).toBe(0);
		expect(density(550)).toBe(0);
		expect(density(75) / density(275)).toBeCloseTo(0.9, 5);
		expect(density(525) / density(275)).toBeCloseTo(0.9, 5);
	});
	it("快慢两组占比变化时，组间空隙不会变成第三个密集区", () => {
		const quantiles = [
			[10, 20, 22, 24, 26, 28, 30, 100, 102, 104, 110],
			[10, 20, 22, 24, 100, 102, 104, 106, 108, 109, 110],
		];
		const [band] = speedDensityBands({ ...base, quantiles }, 101, 200);
		for (const { density } of band!) {
			expect(density(24)).toBeGreaterThan(density(65));
			expect(density(104)).toBeGreaterThan(density(65));
		}
	});
	it("仅用真实 TTFT 估算密度，压缩长尾仍保留 P99，重复分位点不会丢失", () => {
		const q = [0, 2, 2, 2, 2, 2, 2, 2, 2, 2, 600];
		const compressed = {
			...base,
			metric: "ttft" as const,
			maximum: 20,
			quantiles: [q, q],
			project: (v: number) => (v <= 10 ? v : 10 + (v - 10) / 59),
			unproject: (v: number) => (v <= 10 ? v : 10 + (v - 10) * 59),
		};
		const [band] = speedDensityBands(compressed, 101, 200);
		const { low, high, density } = band![50]!;
		expect(low).toBe(0);
		expect(high).toBe(200);
		expect(Number.isFinite(density(20))).toBe(true);
		expect(density(20)).toBeGreaterThan(density(60));
		expect(density(150)).toBeCloseTo(density(60), 6);
	});
	it("缺失与残缺分位都中断色带，单独的有效桶保留各自范围", () => {
		const q = Array<number>(11).fill(100);
		const bands = speedDensityBands({ ...base, coordinates: [0, 30, 70, 101], quantiles: [q, null, [10, 20], q] }, 101, 200);
		expect(bands).toHaveLength(2);
		expect(bands[0]!.at(-1)!.x).toBeLessThan(30);
		expect(bands[1]![0]!.x).toBeGreaterThan(70);
		for (const column of bands.flat()) {
			expect(column.low).toBe(100);
			expect(column.high).toBe(100);
		}
	});
	it("窄卡片时间点比画布列更密时不遗漏单桶的 P1 和 P99", () => {
		const q = Array<number>(11).fill(100);
		const spike = [1, ...q.slice(1, 10), 197];
		const [band] = speedDensityBands({ ...base, coordinates: [0, 49, 50, 51, 101], quantiles: [q, q, spike, q, q] }, 2, 200);
		expect(Math.min(...band!.map((c) => c.low))).toBe(1);
		expect(Math.max(...band!.map((c) => c.high))).toBe(197);
	});
});
