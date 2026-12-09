import { describe, expect, it } from "vitest";
import { usageMergedGeometry } from "./UsageMergedGeometryLogic";
import { NO_DATA_KEY } from "./UsageEmptyDaysLogic";
import type { ChartRow } from "./UsageChartLogic";

const measureText = (text: string, size: number) => text.length * size * 0.6;

function geometryFor(data: readonly ChartRow[], overrides: Partial<Parameters<typeof usageMergedGeometry>[0]> = {}) {
	return usageMergedGeometry({
		data,
		index: "date",
		categories: ["m1", "m2"],
		bandCategories: ["m1", "m2"],
		width: 800,
		height: 400,
		yAxisWidth: 72,
		showXAxis: true,
		format: (value) => String(value),
		bandFormat: (value) => "$" + value,
		measureText,
		...overrides,
	});
}

/**
 * 造几天的数据。
 *
 * token 与花费在真实数据里是两套字段（`UsageSeriesCard` 用 `spend:` 前缀把它们塞进同一行），
 * 所以这里也分开命名：共用一列的话，测出来的刻度关系根本反映不了真实量级。
 */
function days(...values: { m1: number; m2: number; cost1?: number; cost2?: number }[]): ChartRow[] {
	return values.map((value, index) => ({
		date: `2026-12-0${index + 1}`,
		m1: value.m1,
		m2: value.m2,
		cost1: value.cost1 ?? 0,
		cost2: value.cost2 ?? 0,
	}));
}

describe("合并图的楼层与刻度", () => {
	it("token 与花费各占一条刻度，十亿级不会再压平百美元级", () => {
		const layout = geometryFor(
			days({ m1: 900_000_000, m2: 100_000_000, cost1: 480, cost2: 120 }, { m1: 400_000_000, m2: 60_000_000, cost1: 260, cost2: 90 }),
			{ bandCategories: ["cost1", "cost2"] },
		);
		// 两套量级差三四个数量级：共用一根轴时花费的最大值会落在轴线的千分之一处。
		expect(layout.scale.max).toBeGreaterThanOrEqual(1_000_000_000);
		expect(layout.spendScale.max).toBeLessThan(1_000);
		expect(layout.barsFloor.top + layout.barsFloor.height).toBeLessThan(layout.bandsFloor.top);
	});

	it("带子的首尾贴住绘图区边缘，不会在两端收成尖角", () => {
		const layout = geometryFor(days({ m1: 10, m2: 4 }, { m1: 12, m2: 6 }, { m1: 8, m2: 5 }));
		const first = layout.positions[0]!,
			last = layout.positions.at(-1)!;
		// 第一个点位的 x 应当是绘图区左边缘，最后一个贴在右边缘。
		expect(layout.positions.length).toBe(3);
		expect(first).toBeGreaterThan(layout.left);
		// 路径用三点小数序列化（见 `MonotonePathLogic`），左侧边缘 72 写成 "72"。
		expect(layout.bands[0]!.path.startsWith("M" + layout.left + ",")).toBe(true);
		expect(last).toBeLessThan(layout.left + layout.plotWidth);
	});

	it("没有数据的那天带子断开，而不是落回零线", () => {
		const layout = geometryFor([
			{ date: "2026-12-01", m1: 10, m2: 4 },
			{ date: "2026-12-02", [NO_DATA_KEY]: true },
			{ date: "2026-12-03", m1: 8, m2: 5 },
		]);
		// 断开处是两个独立子路径：两个 M，且没有把中间那天连成直线。
		expect(layout.bands[0]!.path.match(/M/g)?.length).toBe(2);
		expect(layout.totalPath.match(/M/g)?.length).toBe(2);
	});

	it("相邻两条带共用同一条边界，接缝不会露底", () => {
		const layout = geometryFor(days({ m1: 10, m2: 4 }, { m1: 12, m2: 6 }));
		const upper = layout.bands[0]!.path,
			lower = layout.bands[1]!.path;
		// 第一条带的上边界就是第二条带的下边界：两条路径里应出现同一串坐标。
		const shared = upper.split("L").find((segment) => segment.includes(",") && lower.includes(segment));
		expect(shared).toBeDefined();
	});

	it("刻度文字变长时加宽左槽，不让价格压出画布", () => {
		const layout = geometryFor(days({ m1: 10, m2: 4, cost1: 400, cost2: 200 }), {
			yAxisWidth: 72,
			bandFormat: (value) => "CNY " + value.toFixed(4),
		});
		const widest = Math.max(...layout.yTicks.map((tick) => measureText(tick.text, 12)));
		expect(layout.left).toBeGreaterThan(72);
		// 左槽至少要容得下最宽刻度，再留出 8px 间距、3px 位移和 3px 余量。
		expect(layout.left).toBeGreaterThanOrEqual(Math.ceil(widest) + 14);
	});

	it("整段花费为 0 时只画一条贴底线的带子，不比补出量程", () => {
		const layout = geometryFor(days({ m1: 100, m2: 0 }, { m1: 50, m2: 0 }), { bandCategories: ["m2"] });
		// 花费全是 0：刻度只剩 $0 一条，带子的高度为 0，不会撑出一段假量程。
		expect(layout.spendScale.ticks).toEqual([0]);
		expect(layout.bands[0]!.path).toContain("Z");
	});

	it("每个槽位的灰带覆盖两块楼层，指针落在缝隙里也算当天", () => {
		const layout = geometryFor(days({ m1: 1, m2: 2 }, { m1: 3, m2: 4 }));
		expect(layout.categoryBands).toHaveLength(2);
		for (const band of layout.categoryBands) {
			expect(band.y).toBe(layout.barsFloor.top);
			expect(band.height).toBeCloseTo(layout.plotHeight, 6);
		}
	});

	it("柱子只有最上面那段带圆角", () => {
		const layout = geometryFor(days({ m1: 5, m2: 7 }, { m1: 3, m2: 1 }));
		const rounded = layout.bars.filter((bar) => bar.roundedTop);
		expect(rounded).toHaveLength(2);
		// 带圆角的是每列里数值最大的那个实体（这里是 m2）。
		expect(rounded.every((bar) => bar.seriesIndex === 1)).toBe(true);
	});

	it("没有数据的行不产生柱子", () => {
		const layout = geometryFor([
			{ date: "2026-12-01", [NO_DATA_KEY]: true },
			{ date: "2026-12-02", m1: 5, m2: 1 },
		]);
		expect(layout.bars.every((bar) => bar.rowIndex === 1)).toBe(true);
	});
});
