import { RECOVERY_PROBE_MAX_OUTPUT_TOKENS, RECOVERY_PROBE_PROMPT } from "../../shared/RecoveryProbe";
import {
	AccountRecoveryProbeGate,
	buildAccountRecoveryProbeBody,
	RECOVERY_PROBE_MAX_CONCURRENT,
	withExplicitRecoveryProbeThinking,
} from "./AccountRecoveryProbe";

/** 一个带齐工具、会话延续、附件与思考控制的真实请求体。 */
function realBody(): Record<string, unknown> {
	return {
		model: "deepseek/deepseek-v4.1-flash",
		system: "你是助手",
		messages: [
			{ role: "system", content: "system" },
			{ role: "user", content: "很长的上下文" },
		],
		tools: [{ type: "function", function: { name: "read", parameters: {} } }],
		tool_choice: "auto",
		previous_response_id: "resp-previous",
		conversation: "conv-1",
		attachments: [{ id: "att-1" }],
		images: [{ url: "https://example.test/a.png" }],
		stream: true,
		stream_options: { include_usage: true },
		max_tokens: 4096,
		max_completion_tokens: 4096,
		thinking: { type: "enabled", budget_tokens: 1024 },
		reasoning_effort: "high",
		temperature: 0.2,
	};
}

describe("恢复探针请求体", () => {
	it("chat 入口：换成单条用户消息，摘掉工具/会话延续/附件/流式与思考控制", () => {
		const base = realBody();
		const probe = buildAccountRecoveryProbeBody(base, "chat");

		expect(probe["messages"]).toEqual([{ role: "user", content: RECOVERY_PROBE_PROMPT }]);
		// 协议必需的结构保留，探针才能被适配器当成一个合法请求。
		expect(probe["model"]).toBe("deepseek/deepseek-v4.1-flash");
		expect(probe["system"]).toBeUndefined();
		expect(probe["temperature"]).toBeUndefined();
		// 放大请求或改变会话归属的字段必须摘掉。
		expect(probe["tools"]).toBeUndefined();
		expect(probe["tool_choice"]).toBeUndefined();
		expect(probe["previous_response_id"]).toBeUndefined();
		expect(probe["conversation"]).toBeUndefined();
		expect(probe["attachments"]).toBeUndefined();
		expect(probe["images"]).toBeUndefined();
		expect(probe["stream_options"]).toBeUndefined();
		// 流式强制关闭，输出上限压到探针值。
		expect(probe["stream"]).toBe(false);
		expect(probe["max_tokens"]).toBe(RECOVERY_PROBE_MAX_OUTPUT_TOKENS);
		expect(probe["max_completion_tokens"]).toBeUndefined();
		// 思考字段全部摘掉：部分上游拒绝「关闭思考」，探针不该因此失败。
		expect(probe["thinking"]).toBeUndefined();
		expect(probe["reasoning_effort"]).toBeUndefined();
		// 原请求体不被修改，真实请求还要继续用它。
		expect(base["messages"]).toHaveLength(2);
		expect(base["tools"]).toHaveLength(1);
		expect(base["stream"]).toBe(true);
	});

	it("Responses 入口：用 input 表达单条消息，输出上限写 max_output_tokens", () => {
		const probe = buildAccountRecoveryProbeBody(
			{ ...realBody(), input: [{ role: "user", content: "hi" }], instructions: "x".repeat(50000) },
			"responses",
		);

		expect(probe["messages"]).toBeUndefined();
		expect(probe["instructions"]).toBeUndefined();
		expect(probe["input"]).toEqual([{ role: "user", content: RECOVERY_PROBE_PROMPT }]);
		expect(probe["max_output_tokens"]).toBe(RECOVERY_PROBE_MAX_OUTPUT_TOKENS);
		expect(probe["tools"]).toBeUndefined();
		expect(probe["stream"]).toBe(false);
	});

	it("Messages 入口：Anthropic 要求 max_tokens 必填，仍然写回极小值", () => {
		const probe = buildAccountRecoveryProbeBody(
			{ model: "claude-opus", messages: [{ role: "user", content: "hi" }], max_tokens: 8192 },
			"messages",
		);

		expect(probe["messages"]).toEqual([{ role: "user", content: RECOVERY_PROBE_PROMPT }]);
		expect(probe["max_tokens"]).toBe(RECOVERY_PROBE_MAX_OUTPUT_TOKENS);
		expect(probe["stream"]).toBe(false);
	});

	it("Gemini 入口：用 contents 表达单条消息，输出上限写进 generationConfig", () => {
		const probe = buildAccountRecoveryProbeBody(
			{ contents: [{ role: "user", parts: [{ text: "hi" }] }], generationConfig: { temperature: 0.1, thinkingConfig: {} } },
			"gemini",
		);

		expect(probe["contents"]).toEqual([{ role: "user", parts: [{ text: RECOVERY_PROBE_PROMPT }] }]);
		expect(probe["generationConfig"]).toEqual({ maxOutputTokens: RECOVERY_PROBE_MAX_OUTPUT_TOKENS });
	});
});

describe("思考形状被拒后的重试请求体", () => {
	it("按上游协议补显式思考声明", () => {
		expect(withExplicitRecoveryProbeThinking({ messages: [] }, "messages")).toEqual({
			messages: [],
			thinking: { type: "adaptive" },
		});
		expect(withExplicitRecoveryProbeThinking({ messages: [] }, "chat")).toEqual({ messages: [], reasoning_effort: "minimal" });
		expect(withExplicitRecoveryProbeThinking({ input: [] }, "responses")).toEqual({
			input: [],
			reasoning: { effort: "minimal" },
		});
		// Gemini 的思考开关在 generationConfig.thinkingConfig 里，形状不同，不猜。
		expect(withExplicitRecoveryProbeThinking({ contents: [] }, "gemini")).toBeUndefined();
	});
});

describe("恢复探针并发闸门", () => {
	it("同一账号同时只允许一个探针", () => {
		const gate = new AccountRecoveryProbeGate();
		expect(gate.tryAcquire("codex", "a")).toBe(true);
		expect(gate.tryAcquire("codex", "a")).toBe(false);
		// 释放后可以再次占用，重复释放不会把计数减成负数。
		gate.release("codex", "a");
		gate.release("codex", "a");
		expect(gate.inFlight).toBe(0);
		expect(gate.tryAcquire("codex", "a")).toBe(true);
		gate.release("codex", "a");
	});

	it("全局最多四个探针，超出的直接跳过而不是排队", () => {
		const gate = new AccountRecoveryProbeGate();
		for (let index = 0; index < RECOVERY_PROBE_MAX_CONCURRENT; index += 1) {
			expect(gate.tryAcquire("codex", `account-${index}`)).toBe(true);
		}
		expect(gate.inFlight).toBe(RECOVERY_PROBE_MAX_CONCURRENT);
		expect(gate.tryAcquire("codex", "overflow")).toBe(false);
		gate.release("codex", "account-0");
		expect(gate.tryAcquire("codex", "overflow")).toBe(true);
		expect(gate.inFlight).toBe(RECOVERY_PROBE_MAX_CONCURRENT);
	});

	it("不同来源的同名账号互不影响", () => {
		const gate = new AccountRecoveryProbeGate();
		expect(gate.tryAcquire("codex", "shared-id")).toBe(true);
		expect(gate.tryAcquire("claude", "shared-id")).toBe(true);
		expect(gate.inFlight).toBe(2);
	});
});
