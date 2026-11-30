import { describe, expect, it } from "vitest";
import { usageTokenBreakdown } from "./UsageTokenLogic";

describe("用量页的 token 构成", () => {
	it("命中率与三段占比共用全部 token 作分母", () => {
		const tokens = usageTokenBreakdown({
			prompt_tokens: 1000,
			completion_tokens: 200,
			total_tokens: 1200,
			cache_read_input_tokens: 800,
			cache_creation_input_tokens: 0,
		});
		expect(tokens.input).toBe(200);
		expect(tokens.output).toBe(200);
		expect(tokens.cacheRead).toBe(800);
		expect(tokens.total).toBe(1200);
		// 800 ÷ 1200，而不是 800 ÷ 1000：卡片上的命中率要与构成条里缓存段的宽度一致。
		expect(tokens.hitRate).toBe(67);
		expect(tokens.inputShare + tokens.outputShare + tokens.cacheReadShare).toBeCloseTo(100);
	});

	it("缺少 total 时按输入加输出兜底，没有任何 token 时命中率为 0", () => {
		expect(
			usageTokenBreakdown({
				prompt_tokens: 30,
				completion_tokens: 10,
				total_tokens: 0,
				cache_read_input_tokens: 20,
				cache_creation_input_tokens: 0,
			}).hitRate,
		).toBe(50);
		expect(
			usageTokenBreakdown({
				prompt_tokens: 0,
				completion_tokens: 0,
				total_tokens: 0,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			}).hitRate,
		).toBe(0);
	});

	it("缓存读取超过全部 token 的脏数据不会算出超过 100% 的命中率", () => {
		expect(
			usageTokenBreakdown({
				prompt_tokens: 100,
				completion_tokens: 0,
				total_tokens: 100,
				cache_read_input_tokens: 500,
				cache_creation_input_tokens: 0,
			}).hitRate,
		).toBe(100);
	});
});
