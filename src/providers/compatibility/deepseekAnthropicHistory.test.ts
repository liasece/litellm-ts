/** DeepSeek Anthropic Messages 思考回显补齐测试。 */

import { DEEPSEEK_ANTHROPIC_THINKING_PLACEHOLDER, backfillAnthropicThinkingHistory } from "./deepseekAnthropicHistory";

function assistantToolUse(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		role: "assistant",
		content: [
			{ type: "text", text: "我先查一下。" },
			{ type: "tool_use", id: "tool_1", name: "get_time", input: {} },
		],
		...extra,
	};
}

describe("backfillAnthropicThinkingHistory", () => {
	it("给缺少思考块的 assistant 工具调用补占位 thinking", () => {
		const body = {
			model: "deepseek-v4-flash",
			messages: [{ role: "user", content: "现在几点？" }, assistantToolUse()],
		};

		const result = backfillAnthropicThinkingHistory(body);
		const content = (result["messages"] as Array<{ content: unknown[] }>)[1]!.content;

		expect(content[0]).toEqual(DEEPSEEK_ANTHROPIC_THINKING_PLACEHOLDER);
		expect(content[1]).toEqual({ type: "text", text: "我先查一下。" });
		expect(content[2]).toEqual({ type: "tool_use", id: "tool_1", name: "get_time", input: {} });
		expect(body.messages[1]!.content).toHaveLength(2);
	});

	it("一条消息里多个 tool_use 只补一个占位块", () => {
		const body = {
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "tool_use", id: "a", name: "f", input: {} },
						{ type: "tool_use", id: "b", name: "g", input: {} },
					],
				},
			],
		};

		const result = backfillAnthropicThinkingHistory(body);
		const content = (result["messages"] as Array<{ content: unknown[] }>)[0]!.content;

		expect(content).toHaveLength(3);
		expect(content.filter((block) => (block as { type?: string }).type === "thinking")).toHaveLength(1);
	});

	it("已有真实 thinking 或 redacted_thinking 的消息保持原样", () => {
		const body = {
			messages: [
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "真实思考", signature: "sig" },
						{ type: "tool_use", id: "a", name: "f", input: {} },
					],
				},
				{
					role: "assistant",
					content: [
						{ type: "redacted_thinking", data: "cipher" },
						{ type: "tool_use", id: "b", name: "g", input: {} },
					],
				},
			],
		};

		expect(backfillAnthropicThinkingHistory(body)).toBe(body);
	});

	it("没有工具调用、非 assistant 消息或非数组 content 时不改写", () => {
		const body = {
			messages: [
				{ role: "assistant", content: [{ type: "text", text: "普通回答" }] },
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] },
				{ role: "assistant", content: "字符串 content" },
			],
		};

		expect(backfillAnthropicThinkingHistory(body)).toBe(body);
	});

	it("幂等：同一请求重复补位不会叠加占位块", () => {
		const body = { messages: [assistantToolUse()] };

		const once = backfillAnthropicThinkingHistory(body);
		const twice = backfillAnthropicThinkingHistory(once);
		const content = (twice["messages"] as Array<{ content: unknown[] }>)[0]!.content;

		expect(twice).toBe(once);
		expect(content.filter((block) => (block as { type?: string }).type === "thinking")).toHaveLength(1);
	});

	it("显式关闭 thinking 时不补位", () => {
		const body = { thinking: { type: "disabled" }, messages: [assistantToolUse()] };

		expect(backfillAnthropicThinkingHistory(body)).toBe(body);
	});

	it("请求没有 thinking 配置时也补位", () => {
		const body = { messages: [assistantToolUse()] };

		expect(backfillAnthropicThinkingHistory(body)).not.toBe(body);
	});
});
