import type { Deployment } from "../../types/router";
import { buildAnthropicUpstreamBody } from "./upstream";

describe("Anthropic Messages 上游输出上限限缩", () => {
	it("直连部署按 model_info.max_output_tokens 压 max_tokens，并同步压 thinking.budget_tokens", () => {
		const deployment = {
			model_name: "claude-group",
			litellm_params: { model: "anthropic/claude-sonnet-4-5", custom_llm_provider: "anthropic" },
			model_info: { id: "dep-1", max_output_tokens: 49_152 },
		} as Deployment;
		const original = {
			model: "claude-group",
			max_tokens: 128_000,
			thinking: { type: "enabled", budget_tokens: 100_000 },
			messages: [{ role: "user", content: "hi" }],
		};

		const body = buildAnthropicUpstreamBody(original, "claude-sonnet-4-5", deployment);

		expect(body["max_tokens"]).toBe(49_152);
		expect(body["thinking"]).toEqual({ type: "enabled", budget_tokens: 48_128 });
		// 客户端原始请求体不被改写：日志与费用仍按调用方声明的值记录。
		expect(original["max_tokens"]).toBe(128_000);
		expect(original["thinking"]).toEqual({ type: "enabled", budget_tokens: 100_000 });
	});
});
