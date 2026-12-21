import { buildForwardedAnthropicStreamError } from "./nativeStream";

describe("Anthropic Messages 流内错误归一", () => {
	it("把 provider 特有的 type/数值状态归一成 Anthropic 标准 error.type", () => {
		const error = buildForwardedAnthropicStreamError(
			{
				type: "error",
				error: {
					code: 429,
					type: "WaitingInLine",
					message: "The model is currently under high demand.",
				},
			},
			"deveco",
		);
		expect(error).toMatchObject({ errorType: "rate_limit_error", statusCode: 429 });
		expect(error.message).toContain("currently under high demand");
	});

	it("Anthropic 官方错误类型保持原样（billing_error 不按 400 改写成 invalid_request_error）", () => {
		const error = buildForwardedAnthropicStreamError(
			{ type: "error", error: { type: "billing_error", message: "billing issue" } },
			"anthropic",
		);
		expect(error).toMatchObject({ errorType: "billing_error", statusCode: 400 });
	});
});
