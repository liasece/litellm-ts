/**
 * Responses ↔ Gemini 直转模块的行为测试。
 *
 * 期望值由旧 IR 管线现跑生成：时间戳固定成同一个值，随机生成的 ID 归一化为 X。
 * 测试只 import 新模块，用来锁住重构前后逐字段一致；旧管线的对照只在生成阶段发生。
 */

import type { ProtocolEvent } from "../../types";
import { responsesToGemini } from "./index";

/** 测试用的模型映射。 */
const context = { model: "client-model", upstreamModel: "upstream-model" };

beforeEach(() => {
	jest.spyOn(Date, "now").mockReturnValue(1700000000000);
});

afterEach(() => {
	jest.restoreAllMocks();
});

/**
 * 把随机生成的主键归一化，避免断言依赖 UUID。
 * @param value - 任意输出
 */
function normalizeIds(value: unknown): unknown {
	if (typeof value === "string") {
		return value.replace(/(resp_|gemini_|call_)[0-9a-f]{32}/g, "$1X");
	}
	if (Array.isArray(value)) {
		return value.map((item) => normalizeIds(item));
	}
	if (value !== null && typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			result[key] = normalizeIds(item);
		}
		return result;
	}
	return value;
}

/**
 * 跑完整条上游流并在末尾冲刷。
 * @param events - 上游事件
 */
function runStream(events: ProtocolEvent[]): ProtocolEvent[] {
	const translator = responsesToGemini.stream(context);
	const outgoing: ProtocolEvent[] = [];
	for (const event of events) {
		outgoing.push(...translator.push(event));
	}
	outgoing.push(...translator.flush());
	return outgoing;
}

describe("responses → gemini request", () => {
	it("纯文本输入折叠成 user contents", () => {
		const body: Record<string, unknown> = { model: "client-model", input: "hello" };
		expect(responsesToGemini.request(body, context)).toEqual({
			"model": "upstream-model",
			"contents": [
				{
					"role": "user",
					"parts": [
						{
							"text": "hello",
						},
					],
				},
			],
		});
	});

	it("instructions 写成 systemInstruction，system 消息并入同一段", () => {
		const body: Record<string, unknown> = {
			model: "client-model",
			instructions: "base",
			input: [
				{ type: "message", role: "system", content: "extra" },
				{ type: "message", role: "user", content: "hi" },
			],
			tools: [
				{ type: "function", name: "lookup", parameters: { type: "object" } },
				{ type: "function", name: "other", parameters: { type: "object" } },
			],
			tool_choice: {
				type: "allowed_tools",
				allowed_tools: { mode: "auto", tools: [{ type: "function", name: "lookup" }] },
			},
			text: { format: { type: "json_object" } },
			max_output_tokens: 64,
			temperature: 0.2,
			top_p: 0.8,
		};
		expect(responsesToGemini.request(body, context)).toEqual({
			"model": "upstream-model",
			"systemInstruction": {
				"parts": [
					{
						"text": "base",
					},
					{
						"text": "extra",
					},
				],
			},
			"contents": [
				{
					"role": "user",
					"parts": [
						{
							"text": "hi",
						},
					],
				},
			],
			"tools": [
				{
					"functionDeclarations": [
						{
							"name": "lookup",
							"parameters": {
								"type": "object",
							},
						},
					],
				},
			],
			"toolConfig": {
				"functionCallingConfig": {
					"mode": "AUTO",
				},
			},
			"generationConfig": {
				"maxOutputTokens": 64,
				"temperature": 0.2,
				"topP": 0.8,
				"responseMimeType": "application/json",
			},
		});
	});

	it("工具定义、函数调用与函数结果按 name 回填", () => {
		const body: Record<string, unknown> = {
			model: "client-model",
			input: [
				{ type: "message", role: "user", content: "look up" },
				{ type: "function_call", call_id: "call_1", name: "lookup", arguments: '{"q":"x"}' },
				{ type: "function_call_output", call_id: "call_1", output: "found" },
			],
			tools: [
				{
					type: "function",
					name: "lookup",
					description: "d",
					parameters: { type: "object", properties: { q: { type: "string" } } },
				},
			],
			tool_choice: { type: "function", name: "lookup" },
		};
		expect(responsesToGemini.request(body, context)).toEqual({
			"model": "upstream-model",
			"contents": [
				{
					"role": "user",
					"parts": [
						{
							"text": "look up",
						},
					],
				},
				{
					"role": "model",
					"parts": [
						{
							"functionCall": {
								"id": "call_1",
								"name": "lookup",
								"args": {
									"q": "x",
								},
							},
						},
					],
				},
				{
					"role": "user",
					"parts": [
						{
							"functionResponse": {
								"id": "call_1",
								"name": "lookup",
								"response": {
									"result": "found",
								},
							},
						},
					],
				},
			],
			"tools": [
				{
					"functionDeclarations": [
						{
							"name": "lookup",
							"description": "d",
							"parameters": {
								"type": "object",
								"properties": {
									"q": {
										"type": "string",
									},
								},
							},
						},
					],
				},
			],
			"toolConfig": {
				"functionCallingConfig": {
					"mode": "ANY",
					"allowedFunctionNames": ["lookup"],
				},
			},
		});
	});

	it("图片转 inlineData，reasoning 带签名回放并换算思考预算", () => {
		const body: Record<string, unknown> = {
			model: "client-model",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{ type: "input_text", text: "see" },
						{ type: "input_image", image_url: "data:image/png;base64,AAA" },
					],
				},
				{ type: "reasoning", summary: [{ type: "summary_text", text: "plan" }], encrypted_content: "enc" },
				{ type: "message", role: "assistant", content: "ok" },
			],
			reasoning: { effort: "low" },
		};
		expect(responsesToGemini.request(body, context)).toEqual({
			"model": "upstream-model",
			"contents": [
				{
					"role": "user",
					"parts": [
						{
							"text": "see",
						},
						{
							"inlineData": {
								"mimeType": "image/png",
								"data": "AAA",
							},
						},
					],
				},
				{
					"role": "model",
					"parts": [
						{
							"text": "plan",
							"thought": true,
							"thoughtSignature": "enc",
						},
						{
							"text": "ok",
						},
					],
				},
			],
			"generationConfig": {
				"thinkingConfig": {
					"thinkingBudget": 2048,
					"includeThoughts": true,
				},
			},
		});
	});

	it("上游模型名去掉 models/ 前缀（与旧管线一致）", () => {
		const body: Record<string, unknown> = { model: "client-model", input: "hello" };
		expect(responsesToGemini.request(body, { model: "client-model", upstreamModel: "models/gemini-x" })).toEqual({
			model: "gemini-x",
			contents: [{ role: "user", parts: [{ text: "hello" }] }],
		});
	});
});

describe("gemini → responses response", () => {
	it("纯文本候选还原成 message 输出项与用量", () => {
		const body: Record<string, unknown> = {
			responseId: "g1",
			modelVersion: "gemini-x",
			candidates: [{ content: { role: "model", parts: [{ text: "hello" }] }, finishReason: "STOP" }],
			usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
		};
		expect(responsesToGemini.response(body, context)).toEqual({
			"id": "resp_g1",
			"object": "response",
			"created_at": 1700000000,
			"completed_at": 1700000000,
			"status": "completed",
			"error": null,
			"incomplete_details": null,
			"instructions": null,
			"model": "client-model",
			"output": [
				{
					"id": "resp_g1_message_0",
					"type": "message",
					"status": "completed",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"annotations": [],
							"logprobs": [],
							"text": "hello",
						},
					],
				},
			],
			"parallel_tool_calls": true,
			"previous_response_id": null,
			"reasoning": {
				"effort": null,
				"summary": null,
			},
			"store": false,
			"temperature": 1,
			"text": {
				"format": {
					"type": "text",
				},
			},
			"tool_choice": "auto",
			"tools": [],
			"top_p": 1,
			"truncation": "disabled",
			"usage": {
				"input_tokens": 4,
				"input_tokens_details": {
					"cached_tokens": 0,
				},
				"output_tokens": 2,
				"output_tokens_details": {
					"reasoning_tokens": 0,
				},
				"total_tokens": 6,
			},
			"user": null,
			"metadata": {},
		});
	});

	it("思考聚成 reasoning 项，函数调用保留 call_id 与参数", () => {
		const body: Record<string, unknown> = {
			responseId: "g2",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{ text: "plan", thought: true, thoughtSignature: "sig" },
							{ text: "answer" },
							{ functionCall: { id: "call_1", name: "lookup", args: { q: "x" } } },
						],
					},
					finishReason: "STOP",
				},
			],
			usageMetadata: {
				promptTokenCount: 4,
				candidatesTokenCount: 2,
				totalTokenCount: 7,
				thoughtsTokenCount: 1,
				cachedContentTokenCount: 1,
			},
		};
		expect(responsesToGemini.response(body, context)).toEqual({
			"id": "resp_g2",
			"object": "response",
			"created_at": 1700000000,
			"completed_at": 1700000000,
			"status": "completed",
			"error": null,
			"incomplete_details": null,
			"instructions": null,
			"model": "client-model",
			"output": [
				{
					"id": "resp_g2_reasoning_0",
					"type": "reasoning",
					"status": "completed",
					"summary": [
						{
							"type": "summary_text",
							"text": "plan",
						},
					],
					"encrypted_content": "sig",
				},
				{
					"id": "resp_g2_message_1",
					"type": "message",
					"status": "completed",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"annotations": [],
							"logprobs": [],
							"text": "answer",
						},
					],
				},
				{
					"id": "resp_g2_function_2",
					"type": "function_call",
					"status": "completed",
					"call_id": "call_1",
					"name": "lookup",
					"arguments": '{"q":"x"}',
				},
			],
			"parallel_tool_calls": true,
			"previous_response_id": null,
			"reasoning": {
				"effort": null,
				"summary": null,
			},
			"store": false,
			"temperature": 1,
			"text": {
				"format": {
					"type": "text",
				},
			},
			"tool_choice": "auto",
			"tools": [],
			"top_p": 1,
			"truncation": "disabled",
			"usage": {
				"input_tokens": 4,
				"input_tokens_details": {
					"cached_tokens": 1,
				},
				"output_tokens": 3,
				"output_tokens_details": {
					"reasoning_tokens": 1,
				},
				"total_tokens": 7,
			},
			"user": null,
			"metadata": {},
		});
	});

	it("安全拦截映射为 incomplete/content_filter", () => {
		const body: Record<string, unknown> = {
			responseId: "g3",
			modelVersion: "gemini-x",
			candidates: [{ content: { role: "model", parts: [{ text: "partial" }] }, finishReason: "SAFETY" }],
			usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1, totalTokenCount: 5 },
		};
		expect(responsesToGemini.response(body, context)).toEqual({
			"id": "resp_g3",
			"object": "response",
			"created_at": 1700000000,
			"completed_at": null,
			"status": "incomplete",
			"error": null,
			"incomplete_details": {
				"reason": "content_filter",
			},
			"instructions": null,
			"model": "client-model",
			"output": [
				{
					"id": "resp_g3_message_0",
					"type": "message",
					"status": "completed",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"annotations": [],
							"logprobs": [],
							"text": "partial",
						},
					],
				},
			],
			"parallel_tool_calls": true,
			"previous_response_id": null,
			"reasoning": {
				"effort": null,
				"summary": null,
			},
			"store": false,
			"temperature": 1,
			"text": {
				"format": {
					"type": "text",
				},
			},
			"tool_choice": "auto",
			"tools": [],
			"top_p": 1,
			"truncation": "disabled",
			"usage": {
				"input_tokens": 4,
				"input_tokens_details": {
					"cached_tokens": 0,
				},
				"output_tokens": 1,
				"output_tokens_details": {
					"reasoning_tokens": 0,
				},
				"total_tokens": 5,
			},
			"user": null,
			"metadata": {},
		});
	});

	it("错误载荷转成 responses 错误结构", () => {
		const body: Record<string, unknown> = { error: { code: 429, message: "quota", status: "RESOURCE_EXHAUSTED" } };
		expect(responsesToGemini.response(body, context)).toEqual({
			"error": {
				"code": "RESOURCE_EXHAUSTED",
				"message": "quota",
				"param": null,
			},
		});
	});

	it("MAX_TOKENS 且只有签名没有正文时不产出输出项", () => {
		const body: Record<string, unknown> = {
			responseId: "g4",
			candidates: [
				{
					content: { parts: [{ text: "", thought: true, thoughtSignature: "only-sig" }] },
					finishReason: "MAX_TOKENS",
				},
			],
			usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 0, totalTokenCount: 2, thoughtsTokenCount: 3 },
		};
		expect(responsesToGemini.response(body, context)).toEqual({
			"id": "resp_g4",
			"object": "response",
			"created_at": 1700000000,
			"completed_at": null,
			"status": "incomplete",
			"error": null,
			"incomplete_details": {
				"reason": "max_output_tokens",
			},
			"instructions": null,
			"model": "client-model",
			"output": [],
			"parallel_tool_calls": true,
			"previous_response_id": null,
			"reasoning": {
				"effort": null,
				"summary": null,
			},
			"store": false,
			"temperature": 1,
			"text": {
				"format": {
					"type": "text",
				},
			},
			"tool_choice": "auto",
			"tools": [],
			"top_p": 1,
			"truncation": "disabled",
			"usage": {
				"input_tokens": 2,
				"input_tokens_details": {
					"cached_tokens": 0,
				},
				"output_tokens": 3,
				"output_tokens_details": {
					"reasoning_tokens": 3,
				},
				"total_tokens": 2,
			},
			"user": null,
			"metadata": {},
		});
	});
});

describe("gemini → responses stream", () => {
	it("文本快照转成增量帧并在结束帧带出用量", () => {
		const events: ProtocolEvent[] = [
			{ data: { responseId: "s1", candidates: [{ content: { parts: [{ text: "Hel" }] } }] } },
			{ data: { responseId: "s1", candidates: [{ content: { parts: [{ text: "lo" }] } }] } },
			{ data: { responseId: "s1", candidates: [{ content: { parts: [] }, finishReason: "STOP" }] } },
			{
				data: {
					responseId: "s1",
					usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2, totalTokenCount: 4 },
				},
			},
		];
		expect(normalizeIds(runStream(events))).toEqual([
			{
				"event": "response.created",
				"data": {
					"type": "response.created",
					"sequence_number": 0,
					"response": {
						"id": "resp_s1",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
			{
				"event": "response.in_progress",
				"data": {
					"type": "response.in_progress",
					"sequence_number": 1,
					"response": {
						"id": "resp_s1",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
			{
				"event": "response.output_item.added",
				"data": {
					"type": "response.output_item.added",
					"sequence_number": 2,
					"output_index": 0,
					"item": {
						"id": "resp_s1_message_0",
						"type": "message",
						"status": "in_progress",
						"role": "assistant",
						"content": [],
					},
				},
			},
			{
				"event": "response.content_part.added",
				"data": {
					"type": "response.content_part.added",
					"sequence_number": 3,
					"item_id": "resp_s1_message_0",
					"output_index": 0,
					"content_index": 0,
					"part": {
						"type": "output_text",
						"annotations": [],
						"logprobs": [],
						"text": "",
					},
				},
			},
			{
				"event": "response.output_text.delta",
				"data": {
					"type": "response.output_text.delta",
					"sequence_number": 4,
					"item_id": "resp_s1_message_0",
					"output_index": 0,
					"content_index": 0,
					"delta": "Hel",
					"logprobs": [],
				},
			},
			{
				"event": "response.output_text.delta",
				"data": {
					"type": "response.output_text.delta",
					"sequence_number": 5,
					"item_id": "resp_s1_message_0",
					"output_index": 0,
					"content_index": 0,
					"delta": "lo",
					"logprobs": [],
				},
			},
			{
				"event": "response.output_text.done",
				"data": {
					"type": "response.output_text.done",
					"sequence_number": 6,
					"item_id": "resp_s1_message_0",
					"output_index": 0,
					"content_index": 0,
					"text": "Hello",
					"logprobs": [],
				},
			},
			{
				"event": "response.content_part.done",
				"data": {
					"type": "response.content_part.done",
					"sequence_number": 7,
					"item_id": "resp_s1_message_0",
					"output_index": 0,
					"content_index": 0,
					"part": {
						"type": "output_text",
						"annotations": [],
						"logprobs": [],
						"text": "Hello",
					},
				},
			},
			{
				"event": "response.output_item.done",
				"data": {
					"type": "response.output_item.done",
					"sequence_number": 8,
					"output_index": 0,
					"item": {
						"id": "resp_s1_message_0",
						"type": "message",
						"status": "completed",
						"role": "assistant",
						"content": [
							{
								"type": "output_text",
								"annotations": [],
								"logprobs": [],
								"text": "Hello",
							},
						],
					},
				},
			},
			{
				"event": "response.completed",
				"data": {
					"type": "response.completed",
					"sequence_number": 9,
					"response": {
						"id": "resp_s1",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": 1700000000,
						"status": "completed",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [
							{
								"id": "resp_s1_message_0",
								"type": "message",
								"status": "completed",
								"role": "assistant",
								"content": [
									{
										"type": "output_text",
										"annotations": [],
										"logprobs": [],
										"text": "Hello",
									},
								],
							},
						],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": {
							"input_tokens": 2,
							"input_tokens_details": {
								"cached_tokens": 0,
							},
							"output_tokens": 2,
							"output_tokens_details": {
								"reasoning_tokens": 0,
							},
							"total_tokens": 4,
						},
						"user": null,
						"metadata": {},
					},
				},
			},
		]);
	});

	it("完整 functionCall 转成 added/delta/done 三拍", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					responseId: "s2",
					candidates: [
						{
							content: {
								parts: [{ text: "let me" }, { functionCall: { id: "call_1", name: "lookup", args: { q: "x" } } }],
							},
						},
					],
				},
			},
			{ data: { responseId: "s2", candidates: [{ content: { parts: [] }, finishReason: "STOP" }] } },
		];
		expect(normalizeIds(runStream(events))).toEqual([
			{
				"event": "response.created",
				"data": {
					"type": "response.created",
					"sequence_number": 0,
					"response": {
						"id": "resp_s2",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
			{
				"event": "response.in_progress",
				"data": {
					"type": "response.in_progress",
					"sequence_number": 1,
					"response": {
						"id": "resp_s2",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
			{
				"event": "response.output_item.added",
				"data": {
					"type": "response.output_item.added",
					"sequence_number": 2,
					"output_index": 0,
					"item": {
						"id": "resp_s2_message_0",
						"type": "message",
						"status": "in_progress",
						"role": "assistant",
						"content": [],
					},
				},
			},
			{
				"event": "response.content_part.added",
				"data": {
					"type": "response.content_part.added",
					"sequence_number": 3,
					"item_id": "resp_s2_message_0",
					"output_index": 0,
					"content_index": 0,
					"part": {
						"type": "output_text",
						"annotations": [],
						"logprobs": [],
						"text": "",
					},
				},
			},
			{
				"event": "response.output_text.delta",
				"data": {
					"type": "response.output_text.delta",
					"sequence_number": 4,
					"item_id": "resp_s2_message_0",
					"output_index": 0,
					"content_index": 0,
					"delta": "let me",
					"logprobs": [],
				},
			},
			{
				"event": "response.output_text.done",
				"data": {
					"type": "response.output_text.done",
					"sequence_number": 5,
					"item_id": "resp_s2_message_0",
					"output_index": 0,
					"content_index": 0,
					"text": "let me",
					"logprobs": [],
				},
			},
			{
				"event": "response.content_part.done",
				"data": {
					"type": "response.content_part.done",
					"sequence_number": 6,
					"item_id": "resp_s2_message_0",
					"output_index": 0,
					"content_index": 0,
					"part": {
						"type": "output_text",
						"annotations": [],
						"logprobs": [],
						"text": "let me",
					},
				},
			},
			{
				"event": "response.output_item.done",
				"data": {
					"type": "response.output_item.done",
					"sequence_number": 7,
					"output_index": 0,
					"item": {
						"id": "resp_s2_message_0",
						"type": "message",
						"status": "completed",
						"role": "assistant",
						"content": [
							{
								"type": "output_text",
								"annotations": [],
								"logprobs": [],
								"text": "let me",
							},
						],
					},
				},
			},
			{
				"event": "response.output_item.added",
				"data": {
					"type": "response.output_item.added",
					"sequence_number": 8,
					"output_index": 1,
					"item": {
						"id": "resp_s2_function_1",
						"type": "function_call",
						"status": "in_progress",
						"call_id": "call_1",
						"name": "lookup",
						"arguments": "",
					},
				},
			},
			{
				"event": "response.function_call_arguments.delta",
				"data": {
					"type": "response.function_call_arguments.delta",
					"sequence_number": 9,
					"item_id": "resp_s2_function_1",
					"output_index": 1,
					"delta": '{"q":"x"}',
				},
			},
			{
				"event": "response.function_call_arguments.done",
				"data": {
					"type": "response.function_call_arguments.done",
					"sequence_number": 10,
					"item_id": "resp_s2_function_1",
					"output_index": 1,
					"arguments": '{"q":"x"}',
				},
			},
			{
				"event": "response.output_item.done",
				"data": {
					"type": "response.output_item.done",
					"sequence_number": 11,
					"output_index": 1,
					"item": {
						"id": "resp_s2_function_1",
						"type": "function_call",
						"status": "completed",
						"call_id": "call_1",
						"name": "lookup",
						"arguments": '{"q":"x"}',
					},
				},
			},
			{
				"event": "response.completed",
				"data": {
					"type": "response.completed",
					"sequence_number": 12,
					"response": {
						"id": "resp_s2",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": 1700000000,
						"status": "completed",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [
							{
								"id": "resp_s2_message_0",
								"type": "message",
								"status": "completed",
								"role": "assistant",
								"content": [
									{
										"type": "output_text",
										"annotations": [],
										"logprobs": [],
										"text": "let me",
									},
								],
							},
							{
								"id": "resp_s2_function_1",
								"type": "function_call",
								"status": "completed",
								"call_id": "call_1",
								"name": "lookup",
								"arguments": '{"q":"x"}',
							},
						],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
		]);
	});

	it("上游错误产生 response.failed 并结束流", () => {
		const events: ProtocolEvent[] = [{ data: { error: { status: "RESOURCE_EXHAUSTED", message: "quota" } } }];
		expect(normalizeIds(runStream(events))).toEqual([
			{
				"event": "response.created",
				"data": {
					"type": "response.created",
					"sequence_number": 0,
					"response": {
						"id": "resp_X",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
			{
				"event": "response.in_progress",
				"data": {
					"type": "response.in_progress",
					"sequence_number": 1,
					"response": {
						"id": "resp_X",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
			{
				"event": "response.failed",
				"data": {
					"type": "response.failed",
					"sequence_number": 2,
					"response": {
						"id": "resp_X",
						"object": "response",
						"created_at": 1700000000,
						"completed_at": null,
						"status": "failed",
						"error": {
							"code": "RESOURCE_EXHAUSTED",
							"message": "quota",
						},
						"incomplete_details": null,
						"instructions": null,
						"model": "client-model",
						"output": [],
						"parallel_tool_calls": true,
						"previous_response_id": null,
						"reasoning": {
							"effort": null,
							"summary": null,
						},
						"store": false,
						"temperature": 1,
						"text": {
							"format": {
								"type": "text",
							},
						},
						"tool_choice": "auto",
						"tools": [],
						"top_p": 1,
						"truncation": "disabled",
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
		]);
	});
});
