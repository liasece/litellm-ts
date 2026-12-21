import type { ModelResponse } from "../../types/openai";
import { calculateAndSetCost } from "./SpendCost";

describe("calculateAndSetCost", () => {
	it("上游终态 usage 为 null 时按未提供用量处理，不抛 TypeError", () => {
		// 比如 Responses 的 response.completed 在流里没有 usage 分片时会带 usage: null。
		const response = { usage: null } as unknown as ModelResponse;
		expect(() => calculateAndSetCost(response, "free")).not.toThrow();
		expect(response.usage).toBeNull();
	});
});
