/** DeepSeek 推理回显被拒时的降级判定测试。 */

import {
	buildThinkingDowngradedAnthropicBody,
	buildThinkingDowngradedResponsesBody,
	isThinkingReplayRejection,
} from "./DeepSeekReasoningReplay";

describe("isThinkingReplayRejection", () => {
	it("识别 DeepSeek 的推理回显拒绝", () => {
		const error = new Error(
			'server_error: {"error":{"message":"The `reasoning_text` in the thinking mode must be passed back to the API. (request_id: x)"}}',
		);

		expect(isThinkingReplayRejection(error)).toBe(true);
	});

	it("识别 Anthropic Messages 的思考回显拒绝", () => {
		const error = new Error(
			'Provider 返回错误 (400): {"error":{"message":"The `content[].thinking` in the thinking mode must be passed back to the API. (request_id: x)"}}',
		);

		expect(isThinkingReplayRejection(error)).toBe(true);
	});

	it("识别模板拒绝 thinking 内容片段的 tokenization 400", () => {
		const error = new Error(
			'Provider 返回错误 (400): {"error":{"message":"Tokenization failed: Unexpected content part type thinking. Supported types are text, image, image_url, video, video_url, audio and audio_url. at row 31, column 36"}}',
		);

		expect(isThinkingReplayRejection(error)).toBe(true);
	});

	it("其它上游错误不触发降级", () => {
		expect(isThinkingReplayRejection(new Error("Connection error."))).toBe(false);
		expect(isThinkingReplayRejection(new Error("No tool output found for tool call call_1"))).toBe(false);
		expect(isThinkingReplayRejection(undefined)).toBe(false);
	});
});

describe("buildThinkingDowngradedResponsesBody", () => {
	it("关闭思考并保留请求体其它字段", () => {
		const body = { input: [{ role: "user", content: "hi" }], tools: [{ type: "function", name: "f" }], reasoning: { effort: "high" } };

		const result = buildThinkingDowngradedResponsesBody("responses", body);

		expect(result).toEqual({ ...body, reasoning: { effort: "none" } });
		expect(body.reasoning).toEqual({ effort: "high" });
	});

	it("没有 tools 时不降级", () => {
		expect(buildThinkingDowngradedResponsesBody("responses", { input: "hi" })).toBeUndefined();
	});

	it("已经关闭思考时不重复降级", () => {
		const body = { tools: [{ type: "function", name: "f" }], reasoning: { effort: "none" } };

		expect(buildThinkingDowngradedResponsesBody("responses", body)).toBeUndefined();
	});

	it("非 responses 调用类型不降级", () => {
		expect(buildThinkingDowngradedResponsesBody("chat", { tools: [{ type: "function", name: "f" }] })).toBeUndefined();
	});
});

describe("buildThinkingDowngradedAnthropicBody", () => {
	it("关闭 thinking 并剔除历史思考块", () => {
		const body = {
			model: "deepseek-v4-flash",
			thinking: { type: "adaptive" },
			messages: [
				{ role: "user", content: "现在几点？" },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "真实思考", signature: "sig" },
						{ type: "redacted_thinking", data: "cipher" },
						{ type: "tool_use", id: "a", name: "get_time", input: {} },
					],
				},
			],
		};

		const result = buildThinkingDowngradedAnthropicBody(body);

		expect(result).toEqual({
			model: "deepseek-v4-flash",
			thinking: { type: "disabled" },
			messages: [
				{ role: "user", content: "现在几点？" },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "a", name: "get_time", input: {} }],
				},
			],
		});
		expect(body.thinking).toEqual({ type: "adaptive" });
		expect((body.messages[1]!.content as unknown[]).length).toBe(3);
	});

	it("已经关闭 thinking 且没有思考块时不重复降级", () => {
		const body = { thinking: { type: "disabled" }, messages: [{ role: "user", content: "hi" }] };

		expect(buildThinkingDowngradedAnthropicBody(body)).toBeUndefined();
	});

	it("只有思考块的消息保留原样，避免产生空 content", () => {
		const body = {
			messages: [{ role: "assistant", content: [{ type: "thinking", thinking: "只有思考", signature: "sig" }] }],
		};

		const result = buildThinkingDowngradedAnthropicBody(body);

		expect(result).toEqual({ ...body, thinking: { type: "disabled" } });
		expect((result!.messages as Array<{ content: unknown[] }>)[0]!.content).toHaveLength(1);
	});

	it("非 Messages 请求体不降级", () => {
		expect(buildThinkingDowngradedAnthropicBody(undefined)).toBeUndefined();
		expect(buildThinkingDowngradedAnthropicBody({ input: "hi" })).toBeUndefined();
		expect(buildThinkingDowngradedAnthropicBody({ messages: [] })).toBeUndefined();
	});
});
