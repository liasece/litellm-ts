/**
 * Gemini → Messages 转换模块的回归测试。
 *
 * 期望值由旧的规范化管线现跑生成后内联，因此这里不依赖旧实现，只锁定本模块的输出。
 */

import type { ProtocolEvent, TranslationContext } from "../../types";
import { geminiToMessages } from "./index";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** 固定的模型映射，避免用例之间互相影响。 */
const context: TranslationContext = { model: "client-model", upstreamModel: "claude-sonnet-4" };

/**
 * 把上游事件跑完整条流并收集入口事件。
 * @param events - 上游事件
 * @param options - 覆盖默认模型映射
 */
function runStream(events: ProtocolEvent[], options: TranslationContext = context): ProtocolEvent[] {
	const translator = createStreamConverter(options);
	const frames: ProtocolEvent[] = [];
	for (const event of events) {
		frames.push(...translator.push(event));
	}
	frames.push(...translator.flush());
	return frames;
}

describe("convertRequest", () => {
	it("把纯文本对话翻译成 Messages 请求，并写入上游模型名", () => {
		const body = {
			model: "models/gemini-2.5-pro",
			contents: [{ role: "user", parts: [{ text: "你好" }] }],
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }],
			stream: false,
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("把 systemInstruction 提升为 system，并映射采样参数与停止词", () => {
		const body = {
			systemInstruction: { parts: [{ text: "你是助手" }] },
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
			generationConfig: {
				maxOutputTokens: 1024,
				temperature: 0.3,
				topP: 0.9,
				topK: 40,
				stopSequences: ["END", ""],
			},
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 1024,
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			system: "你是助手",
			stop_sequences: ["END", ""],
			stream: false,
			temperature: 0.3,
			top_p: 0.9,
			top_k: 40,
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("翻译工具定义、一次工具调用与对应工具结果", () => {
		const body = {
			contents: [
				{ role: "user", parts: [{ text: "上海天气" }] },
				{ role: "model", parts: [{ functionCall: { id: "call_1", name: "get_weather", args: { city: "上海" } } }] },
				{ role: "user", parts: [{ functionResponse: { id: "call_1", name: "get_weather", response: { result: "晴，26 度" } } }] },
			],
			tools: [
				{
					functionDeclarations: [
						{
							name: "get_weather",
							description: "查天气",
							parameters: { type: "object", properties: { city: { type: "string" } } },
						},
					],
				},
			],
			toolConfig: { functionCallingConfig: { mode: "AUTO" } },
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [
				{ role: "user", content: [{ type: "text", text: "上海天气" }] },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "上海" } }],
				},
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "晴，26 度" }] },
			],
			tools: [
				{
					name: "get_weather",
					description: "查天气",
					input_schema: { type: "object", properties: { city: { type: "string" } } },
				},
			],
			tool_choice: { type: "auto" },
			stream: false,
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("把找不到调用的工具结果降级成普通文本", () => {
		const body = {
			contents: [
				{ role: "user", parts: [{ functionResponse: { name: "late", response: "结果先到" } }] },
				{ role: "model", parts: [{ functionCall: { id: "call_late", name: "late", args: {} } }] },
			],
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [
				{ role: "user", content: [{ type: "text", text: "结果先到" }] },
				{ role: "assistant", content: [{ type: "tool_use", id: "call_late", name: "late", input: {} }] },
			],
			stream: false,
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("把图片与文档翻译成 base64 或 URL 媒体块", () => {
		const body = {
			systemInstruction: { parts: [{ inlineData: { mimeType: "image/png", data: "U1lT" } }] },
			contents: [
				{
					role: "user",
					parts: [
						{ inlineData: { mimeType: "image/jpeg", data: "QUJD" } },
						{ fileData: { mimeType: "image/png", fileUri: "gs://bucket/a.png" } },
						{ inlineData: { mimeType: "application/pdf", data: "UERG" } },
						{ text: "看图" },
					],
				},
			],
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [
				{
					role: "user",
					content: [
						{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "QUJD" } },
						{ type: "image", source: { type: "url", url: "gs://bucket/a.png" } },
						{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "UERG" } },
						{ type: "text", text: "看图" },
					],
				},
			],
			system: [{ type: "image", source: { type: "base64", media_type: "image/png", data: "U1lT" } }],
			stream: false,
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("回放思考内容并换算思考预算", () => {
		const body = {
			contents: [
				{ role: "user", parts: [{ text: "问题" }] },
				{
					role: "model",
					parts: [{ text: "思考中", thought: true, thoughtSignature: "sig-1" }, { text: "答案" }],
				},
			],
			generationConfig: { thinkingConfig: { thinkingBudget: 2048 } },
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [
				{ role: "user", content: [{ type: "text", text: "问题" }] },
				{
					role: "assistant",
					content: [
						{ type: "thinking", thinking: "思考中", signature: "sig-1" },
						{ type: "text", text: "答案" },
					],
				},
			],
			stream: false,
			thinking: { type: "enabled", budget_tokens: 2048 },
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("思考预算为 0 时关闭思考并恢复采样参数", () => {
		const body = {
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
			generationConfig: { thinkingConfig: { thinkingBudget: 0 }, temperature: 0.7, topP: 0.8 },
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			stream: false,
			thinking: { type: "disabled" },
			temperature: 0.7,
			top_p: 0.8,
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("思考档位换算成预算，预算放不下时抬高 max_tokens", () => {
		const body = {
			contents: [{ role: "user", parts: [{ text: "hi" }] }],
			generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" }, maxOutputTokens: 2000 },
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 2048,
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			stream: false,
			thinking: { type: "enabled", budget_tokens: 1024 },
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});

	it("把 JSON schema 约束改写成系统提示", () => {
		const body = {
			contents: [{ role: "user", parts: [{ text: "返回 JSON" }] }],
			generationConfig: {
				responseMimeType: "application/json",
				responseSchema: { type: "object", properties: { a: { type: "string" } } },
			},
		};
		const expected: Record<string, unknown> = {
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [{ role: "user", content: [{ type: "text", text: "返回 JSON" }] }],
			system: 'Respond only with valid JSON that conforms to this JSON schema:\n{"type":"object","properties":{"a":{"type":"string"}}}',
			stream: false,
		};
		expect(convertRequest(body, context)).toEqual(expected);
	});
});

describe("convertResponse", () => {
	it("翻译文本响应、用量与结束原因", () => {
		const body = {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "claude-x",
			content: [{ type: "text", text: "你好" }],
			stop_reason: "end_turn",
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 5 },
		};
		const expected: Record<string, unknown> = {
			responseId: "msg_1",
			modelVersion: "client-model",
			candidates: [
				{
					content: { role: "model", parts: [{ text: "你好" }] },
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
		};
		expect(convertResponse(body, context)).toEqual(expected);
	});

	it("把 tool_use 块翻译成 functionCall", () => {
		const body = {
			id: "msg_tool",
			content: [
				{ type: "text", text: "我来查" },
				{ type: "tool_use", id: "toolu_1", name: "get_weather", input: { city: "上海" } },
			],
			stop_reason: "tool_use",
			usage: { input_tokens: 3, output_tokens: 4 },
		};
		const expected: Record<string, unknown> = {
			responseId: "msg_tool",
			modelVersion: "client-model",
			candidates: [
				{
					content: {
						role: "model",
						parts: [{ text: "我来查" }, { functionCall: { id: "toolu_1", name: "get_weather", args: { city: "上海" } } }],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
		};
		expect(convertResponse(body, context)).toEqual(expected);
	});

	it("把 thinking 块翻译成带签名的思考 part", () => {
		const body = {
			id: "msg_think",
			content: [
				{ type: "thinking", thinking: "先想一下", signature: "sig-abc" },
				{ type: "text", text: "答案" },
			],
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: 2 },
		};
		const expected: Record<string, unknown> = {
			responseId: "msg_think",
			modelVersion: "client-model",
			candidates: [
				{
					content: {
						role: "model",
						parts: [{ text: "先想一下", thought: true, thoughtSignature: "sig-abc" }, { text: "答案" }],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 2, totalTokenCount: 3 },
		};
		expect(convertResponse(body, context)).toEqual(expected);
	});

	it("把长度结束与缓存用量翻译成 MAX_TOKENS 与 cachedContentTokenCount", () => {
		const body = {
			id: "msg_cache",
			content: [{ type: "text", text: "长文" }],
			stop_reason: "max_tokens",
			usage: {
				input_tokens: 100,
				output_tokens: 50,
				cache_read_input_tokens: 30,
				cache_creation_input_tokens: 20,
			},
		};
		const expected: Record<string, unknown> = {
			responseId: "msg_cache",
			modelVersion: "client-model",
			candidates: [
				{
					content: { role: "model", parts: [{ text: "长文" }] },
					finishReason: "MAX_TOKENS",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 150,
				candidatesTokenCount: 50,
				totalTokenCount: 200,
				cachedContentTokenCount: 30,
			},
		};
		expect(convertResponse(body, context)).toEqual(expected);
	});

	it("把拒答结束原因翻译成 SAFETY", () => {
		const body = {
			id: "msg_refuse",
			content: [{ type: "text", text: "不能" }],
			stop_reason: "refusal",
			usage: { input_tokens: 2, output_tokens: 1 },
		};
		const expected: Record<string, unknown> = {
			responseId: "msg_refuse",
			modelVersion: "client-model",
			candidates: [
				{
					content: { role: "model", parts: [{ text: "不能" }] },
					finishReason: "SAFETY",
					index: 0,
				},
			],
			usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
		};
		expect(convertResponse(body, context)).toEqual(expected);
	});

	it("把错误载荷归一成 Gemini 的错误结构", () => {
		const body = { type: "error", error: { type: "RESOURCE_EXHAUSTED", message: "限速" } };
		const expected: Record<string, unknown> = {
			error: { message: "限速", type: "rate_limit_error", param: null, code: null },
		};
		expect(convertResponse(body, context)).toEqual(expected);
	});

	it("按能力取舍图片与文档，并合并相邻文本", () => {
		const body = {
			id: "msg_media",
			content: [
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
				{ type: "image", source: { type: "base64", media_type: "image/png", data: "" } },
				{ type: "image", source: { type: "url", url: "https://example.com/a.png" } },
				{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "UERG" } },
				{ type: "document", source: { type: "text", media_type: "text/plain", data: "文档正文" } },
				{ type: "text", text: "a" },
				{ type: "mystery" },
				{ type: "text", text: "b" },
			],
			stop_reason: "end_turn",
			usage: { input_tokens: 0, output_tokens: 0 },
		};
		const expected: Record<string, unknown> = {
			responseId: "msg_media",
			modelVersion: "client-model",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{ inlineData: { mimeType: "image/png", data: "QUJD" } },
							{ fileData: { fileUri: "https://example.com/a.png" } },
							{ text: "文档正文" },
							{ text: "ab" },
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
		};
		expect(convertResponse(body, context)).toEqual(expected);
	});
});

describe("createStreamConverter", () => {
	it("把文本增量翻译成 Gemini 分片并累计用量", () => {
		const events: ProtocolEvent[] = [
			{
				event: "message_start",
				data: {
					type: "message_start",
					message: { id: "msg_s1", usage: { input_tokens: 10, output_tokens: 0 } },
				},
			},
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "你" } },
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好" } },
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
			{
				event: "message_delta",
				data: {
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 2 },
				},
			},
			{ event: "message_stop", data: { type: "message_stop" } },
		];
		const expected: ProtocolEvent[] = [
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [{ text: "你" }] },
							index: 0,
						},
					],
					responseId: "msg_s1",
					modelVersion: "client-model",
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, totalTokenCount: 10 },
				},
			},
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [{ text: "好" }] },
							index: 0,
						},
					],
					responseId: "msg_s1",
					modelVersion: "client-model",
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 0, totalTokenCount: 10 },
				},
			},
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [] },
							finishReason: "STOP",
							index: 0,
						},
					],
					responseId: "msg_s1",
					modelVersion: "client-model",
					usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
				},
			},
		];
		expect(runStream(events)).toEqual(expected);
	});

	it("聚合工具参数增量，在块结束时发出 functionCall", () => {
		const events: ProtocolEvent[] = [
			{
				event: "message_start",
				data: { type: "message_start", message: { id: "msg_s2", usage: { input_tokens: 5 } } },
			},
			{
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id: "toolu_9", name: "get_weather", input: {} },
				},
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city"' } },
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: ':"上海"}' } },
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
			{
				event: "message_delta",
				data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } },
			},
			{ event: "message_stop", data: { type: "message_stop" } },
		];
		const expected: ProtocolEvent[] = [
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [{ functionCall: { name: "get_weather", args: { city: "上海" } } }],
							},
							index: 0,
						},
					],
					responseId: "msg_s2",
					modelVersion: "client-model",
					usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 0, totalTokenCount: 5 },
				},
			},
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [] },
							finishReason: "STOP",
							index: 0,
						},
					],
					responseId: "msg_s2",
					modelVersion: "client-model",
					usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 9, totalTokenCount: 14 },
				},
			},
		];
		expect(runStream(events)).toEqual(expected);
	});

	it("翻译思考增量，丢弃流式签名", () => {
		const events: ProtocolEvent[] = [
			{ event: "message_start", data: { type: "message_start", message: { id: "msg_s3" } } },
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "推理" } },
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig" } },
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
			{
				event: "content_block_start",
				data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "答" } },
			},
			{ event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
			{
				event: "message_delta",
				data: { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 3 } },
			},
		];
		const expected: ProtocolEvent[] = [
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [{ text: "推理", thought: true }] },
							index: 0,
						},
					],
					responseId: "msg_s3",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [{ text: "答" }] },
							index: 0,
						},
					],
					responseId: "msg_s3",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [] },
							finishReason: "MAX_TOKENS",
							index: 0,
						},
					],
					responseId: "msg_s3",
					modelVersion: "client-model",
					usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 3, totalTokenCount: 3 },
				},
			},
		];
		expect(runStream(events)).toEqual(expected);
	});

	it("错误帧终止整条流，不补 [DONE]，也不再发结束分片", () => {
		const events: ProtocolEvent[] = [
			{ event: "message_start", data: { type: "message_start", message: { id: "msg_s4" } } },
			{ event: "ping", data: { type: "ping" } },
			{ data: "[DONE]" },
			{
				event: "error",
				data: { type: "error", error: { type: "overloaded_error", message: "忙" } },
			},
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "after" } },
			},
		];
		const expected: ProtocolEvent[] = [
			{
				data: { error: { code: 500, message: "忙", status: "overloaded_error" } },
			},
		];
		const frames = runStream(events);
		expect(frames).toEqual(expected);
		expect(frames.some((event) => typeof event.data === "string")).toBe(false);
	});

	it("没有结束原因时由 flush 发出正常结束分片，includeDone 不影响 Gemini 流", () => {
		const events: ProtocolEvent[] = [
			{ event: "message_start", data: { type: "message_start", message: { id: "msg_s5" } } },
			{
				event: "content_block_delta",
				data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } },
			},
		];
		const expected: ProtocolEvent[] = [
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [{ text: "x" }] },
							index: 0,
						},
					],
					responseId: "msg_s5",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: { role: "model", parts: [] },
							finishReason: "STOP",
							index: 0,
						},
					],
					responseId: "msg_s5",
					modelVersion: "client-model",
				},
			},
		];
		const frames = runStream(events, { ...context, includeDone: true });
		expect(frames).toEqual(expected);
		expect(frames.some((event) => typeof event.data === "string")).toBe(false);
	});
});

describe("geminiToMessages", () => {
	it("通过 PairModule 暴露请求与响应转换", () => {
		const requestBody = { contents: [{ role: "user", parts: [{ text: "hi" }] }] };
		expect(geminiToMessages.request(requestBody, context)).toEqual({
			model: "claude-sonnet-4",
			max_tokens: 32000,
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			stream: false,
		});
		const responseBody = {
			id: "msg_pair",
			content: [{ type: "text", text: "ok" }],
			stop_reason: "end_turn",
			usage: { input_tokens: 1, output_tokens: 1 },
		};
		expect(geminiToMessages.response(responseBody, context)).toEqual({
			responseId: "msg_pair",
			modelVersion: "client-model",
			candidates: [
				{
					content: { role: "model", parts: [{ text: "ok" }] },
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
		});
	});
});
