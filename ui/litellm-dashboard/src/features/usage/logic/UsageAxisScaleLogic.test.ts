import { describe, expect, it } from "vitest";
import { usageAxisScale } from "./UsageAxisScaleLogic";

describe("图表纵轴刻度", () => {
	it("整张图全是 0 时只留 $0 一条基线", () => {
		// 免费模型的花费图就是这种数据：补出 0、1、2… 的量程，空白图会看起来像柱子丢了。
		const scale = usageAxisScale(0, 0);
		expect(scale.ticks).toEqual([0]);
		// max 与 min 不能相等，否则坐标换算除以 0，零高的柱子也会算出 NaN。
		expect(scale.max).toBeGreaterThan(scale.min);
	});

	it("有量程时仍然给出五条刻度", () => {
		expect(usageAxisScale(0, 4).ticks).toEqual([0, 1, 2, 3, 4]);
	});
});
