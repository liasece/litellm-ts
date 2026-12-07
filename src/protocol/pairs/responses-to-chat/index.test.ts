/**
 * responses → chat 这一对转换的行为基准。
 *
 * 期望值由旧管线（已删除的 IR 实现）现跑生成后内联，
 * 生成时已经对随机生成的 ID 与「当前时间」做了归一化；测试里用同一套归一化处理实际
 * 输出，再逐字段比较。这样测试只依赖本模块，同时守住旧实现的可观察行为。
 */

import type { ProtocolEvent, TranslationContext } from "../../types";
import { responsesToChat } from "./index";

/** 固定的模型映射：入口模型 m，上游模型 up。 */
const context: TranslationContext = { model: "m", upstreamModel: "up" };

/**
 * 把随机生成的 ID 与当前时间替换成占位符，避免跨次运行抖动。
 * @param value - 任意 JSON 值
 */
function normalize(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(normalize);
	}
	if (typeof value === "string") {
		return /^[A-Za-z][A-Za-z0-9_]*[0-9a-f]{32}$/.test(value) ? "<generated-id>" : value;
	}
	if (value !== null && typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			result[key] = key === "completed_at" && typeof item === "number" ? "<now>" : normalize(item);
		}
		return result;
	}
	return value;
}

/**
 * 把一串上游事件喂给流式翻译器，收集全部输出帧。
 * @param events - 上游 chat 事件
 * @param streamContext - 模型映射
 */
function runStream(events: readonly ProtocolEvent[], streamContext: TranslationContext): ProtocolEvent[] {
	const translator = responsesToChat.stream(streamContext);
	const frames: ProtocolEvent[] = [];
	for (const event of events) {
		frames.push(...translator.push(event));
	}
	frames.push(...translator.flush());
	return frames;
}

describe("responses → chat 请求", () => {
	it("纯文本对话", () => {
		const body: Record<string, unknown> = {
			"model": "gpt-4o",
			"input": "你好",
			"stream": true,
		};

		expect(normalize(responsesToChat.request(body, context))).toEqual({
			"model": "up",
			"messages": [
				{
					"role": "user",
					"content": "你好",
				},
			],
			"stream": true,
		});
	});

	it("instructions 与多轮历史合成 system 与对话消息", () => {
		const body: Record<string, unknown> = {
			"model": "gpt-4o",
			"instructions": "你是一个助手。",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "第一问",
						},
					],
				},
				{
					"type": "message",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"text": "第一答",
						},
					],
				},
				{
					"type": "message",
					"role": "user",
					"content": "第二问",
				},
			],
			"max_output_tokens": 128,
			"temperature": 0.2,
			"top_p": 0.9,
		};

		expect(normalize(responsesToChat.request(body, context))).toEqual({
			"model": "up",
			"messages": [
				{
					"role": "system",
					"content": "你是一个助手。",
				},
				{
					"role": "user",
					"content": "第一问",
				},
				{
					"role": "assistant",
					"content": "第一答",
				},
				{
					"role": "user",
					"content": "第二问",
				},
			],
			"max_tokens": 128,
			"temperature": 0.2,
			"top_p": 0.9,
			"stream": false,
		});
	});

	it("工具定义、一次工具调用与工具结果", () => {
		const body: Record<string, unknown> = {
			"model": "gpt-4o",
			"input": [
				{
					"role": "user",
					"content": "上海天气",
				},
				{
					"type": "function_call",
					"call_id": "call_1",
					"name": "get_weather",
					"arguments": '{"city":"上海"}',
				},
				{
					"type": "function_call_output",
					"call_id": "call_1",
					"output": "晴 26 度",
				},
			],
			"tools": [
				{
					"type": "function",
					"name": "get_weather",
					"description": "查询天气",
					"parameters": {
						"type": "object",
						"properties": {
							"city": {
								"type": "string",
							},
						},
						"required": ["city"],
					},
					"strict": true,
				},
			],
			"tool_choice": {
				"type": "function",
				"name": "get_weather",
			},
			"parallel_tool_calls": true,
		};

		expect(normalize(responsesToChat.request(body, context))).toEqual({
			"model": "up",
			"messages": [
				{
					"role": "user",
					"content": "上海天气",
				},
				{
					"role": "assistant",
					"content": null,
					"tool_calls": [
						{
							"id": "call_1",
							"type": "function",
							"function": {
								"name": "get_weather",
								"arguments": '{"city":"上海"}',
							},
						},
					],
				},
				{
					"role": "tool",
					"tool_call_id": "call_1",
					"content": "晴 26 度",
				},
			],
			"tools": [
				{
					"type": "function",
					"function": {
						"name": "get_weather",
						"description": "查询天气",
						"parameters": {
							"type": "object",
							"properties": {
								"city": {
									"type": "string",
								},
							},
							"required": ["city"],
						},
						"strict": true,
					},
				},
			],
			"tool_choice": {
				"type": "function",
				"function": {
					"name": "get_weather",
				},
			},
			"parallel_tool_calls": true,
			"stream": false,
		});
	});

	it("图片与内联文件透传为 chat 内容数组", () => {
		const body: Record<string, unknown> = {
			"model": "gpt-4o",
			"input": [
				{
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "看这两份附件",
						},
						{
							"type": "input_image",
							"image_url": "data:image/png;base64,iVBORw0KGgo=",
							"detail": "high",
						},
						{
							"type": "input_file",
							"file_data": "data:application/pdf;base64,JVBERi0=",
							"filename": "report.pdf",
						},
					],
				},
			],
		};

		expect(normalize(responsesToChat.request(body, context))).toEqual({
			"model": "up",
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "看这两份附件",
						},
						{
							"type": "image_url",
							"image_url": {
								"url": "data:image/png;base64,iVBORw0KGgo=",
								"detail": "high",
							},
						},
						{
							"type": "file",
							"file": {
								"file_data": "data:application/pdf;base64,JVBERi0=",
								"filename": "report.pdf",
							},
						},
					],
				},
			],
			"stream": false,
		});
	});

	it("思考回放、结构化输出与请求扩展字段", () => {
		const body: Record<string, unknown> = {
			"model": "gpt-4o",
			"input": [
				{
					"type": "reasoning",
					"summary": [
						{
							"type": "summary_text",
							"text": "先想",
						},
					],
					"encrypted_content": "enc_1",
				},
				{
					"type": "message",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"text": "答案是 42",
						},
					],
				},
				{
					"type": "message",
					"role": "user",
					"content": "收到",
				},
			],
			"text": {
				"format": {
					"type": "json_schema",
					"name": "answer",
					"schema": {
						"type": "object",
						"properties": {
							"value": {
								"type": "number",
							},
						},
						"required": ["value"],
						"additionalProperties": false,
					},
					"strict": true,
				},
				"verbosity": "low",
			},
			"reasoning": {
				"effort": "HIGH",
				"summary": "auto",
			},
			"user": "user-1",
			"prompt_cache_key": "cache-1",
			"service_tier": "flex",
			"metadata": {
				"trace": "abc",
			},
			"store": true,
			"truncation": "auto",
			"include": ["reasoning.encrypted_content"],
		};

		expect(normalize(responsesToChat.request(body, context))).toEqual({
			"model": "up",
			"messages": [
				{
					"role": "assistant",
					"content": "答案是 42",
					"reasoning_content": "先想",
				},
				{
					"role": "user",
					"content": "收到",
				},
			],
			"stream": false,
			"response_format": {
				"type": "json_schema",
				"json_schema": {
					"name": "answer",
					"schema": {
						"type": "object",
						"properties": {
							"value": {
								"type": "number",
							},
						},
						"required": ["value"],
						"additionalProperties": false,
					},
					"strict": true,
				},
			},
			"user": "user-1",
			"prompt_cache_key": "cache-1",
			"service_tier": "flex",
			"metadata": {
				"trace": "abc",
			},
			"reasoning_effort": "high",
		});
	});

	it("孤立工具结果降级为用户消息、allowed_tools 与 developer 指令", () => {
		const body: Record<string, unknown> = {
			"model": "gpt-4o",
			"input": [
				{
					"type": "function_call_output",
					"call_id": "missing",
					"output": [
						{
							"type": "input_text",
							"text": "孤立结果",
						},
					],
				},
				{
					"role": "user",
					"content": "继续",
				},
				{
					"type": "message",
					"role": "developer",
					"content": "开发者指令",
				},
			],
			"tools": [
				{
					"type": "function",
					"name": "a",
					"parameters": {
						"type": "object",
					},
				},
				{
					"type": "function",
					"name": "b",
				},
			],
			"tool_choice": {
				"type": "allowed_tools",
				"allowed_tools": {
					"mode": "auto",
					"tools": [
						{
							"type": "function",
							"name": "a",
						},
						{
							"type": "function",
							"name": "b",
						},
					],
				},
			},
		};

		expect(normalize(responsesToChat.request(body, context))).toEqual({
			"model": "up",
			"messages": [
				{
					"role": "system",
					"content": "开发者指令",
				},
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "孤立结果",
						},
						{
							"type": "text",
							"text": "继续",
						},
					],
				},
			],
			"tools": [
				{
					"type": "function",
					"function": {
						"name": "a",
						"parameters": {
							"type": "object",
						},
					},
				},
				{
					"type": "function",
					"function": {
						"name": "b",
					},
				},
			],
			"tool_choice": {
				"type": "allowed_tools",
				"allowed_tools": {
					"mode": "auto",
					"tools": [
						{
							"type": "function",
							"function": {
								"name": "a",
							},
						},
						{
							"type": "function",
							"function": {
								"name": "b",
							},
						},
					],
				},
			},
			"stream": false,
		});
	});
});

describe("chat → responses 非流式响应", () => {
	it("纯文本响应与用量", () => {
		const body: Record<string, unknown> = {
			"id": "chatcmpl-1",
			"object": "chat.completion",
			"created": 1700000000,
			"model": "up-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": "你好，世界",
					},
					"finish_reason": "stop",
				},
			],
			"usage": {
				"prompt_tokens": 12,
				"completion_tokens": 5,
				"total_tokens": 17,
			},
		};

		expect(normalize(responsesToChat.response(body, context))).toEqual({
			"id": "resp_1",
			"object": "response",
			"created_at": 1700000000,
			"completed_at": "<now>",
			"status": "completed",
			"error": null,
			"incomplete_details": null,
			"instructions": null,
			"model": "m",
			"output": [
				{
					"id": "resp_1_message_0",
					"type": "message",
					"status": "completed",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"annotations": [],
							"logprobs": [],
							"text": "你好，世界",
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
				"input_tokens": 12,
				"input_tokens_details": {
					"cached_tokens": 0,
				},
				"output_tokens": 5,
				"output_tokens_details": {
					"reasoning_tokens": 0,
				},
				"total_tokens": 17,
			},
			"user": null,
			"metadata": {},
		});
	});

	it("思考、带签名后缀的工具调用与缓存用量", () => {
		const body: Record<string, unknown> = {
			"id": "chatcmpl-2",
			"created": 1700000001,
			"model": "up-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": null,
						"reasoning_content": "先查天气",
						"tool_calls": [
							{
								"id": "call_9__thought__sig",
								"type": "function",
								"function": {
									"name": "get_weather",
									"arguments": '{"city":"上海"}',
								},
							},
						],
					},
					"finish_reason": "tool_calls",
				},
			],
			"usage": {
				"prompt_tokens": 20,
				"completion_tokens": 9,
				"total_tokens": 29,
				"prompt_tokens_details": {
					"cached_tokens": 8,
				},
				"completion_tokens_details": {
					"reasoning_tokens": 4,
				},
			},
		};

		expect(normalize(responsesToChat.response(body, context))).toEqual({
			"id": "resp_2",
			"object": "response",
			"created_at": 1700000001,
			"completed_at": "<now>",
			"status": "completed",
			"error": null,
			"incomplete_details": null,
			"instructions": null,
			"model": "m",
			"output": [
				{
					"id": "resp_2_reasoning_0",
					"type": "reasoning",
					"status": "completed",
					"summary": [
						{
							"type": "summary_text",
							"text": "先查天气",
						},
					],
				},
				{
					"id": "resp_2_function_1",
					"type": "function_call",
					"status": "completed",
					"call_id": "call_9",
					"name": "get_weather",
					"arguments": '{"city":"上海"}',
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
				"input_tokens": 20,
				"input_tokens_details": {
					"cached_tokens": 8,
				},
				"output_tokens": 9,
				"output_tokens_details": {
					"reasoning_tokens": 4,
				},
				"total_tokens": 29,
			},
			"user": null,
			"metadata": {},
		});
	});

	it("拒答内容与 content_filter 结束", () => {
		const body: Record<string, unknown> = {
			"id": "chatcmpl-3",
			"created": 1700000002,
			"model": "up-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": [
							{
								"type": "text",
								"text": "部分内容",
							},
							{
								"type": "refusal",
								"refusal": "不能回答",
							},
						],
						"refusal": "另一段拒答",
					},
					"finish_reason": "content_filter",
				},
			],
			"usage": {
				"input_tokens": 1,
				"output_tokens": 2,
			},
		};

		expect(normalize(responsesToChat.response(body, context))).toEqual({
			"id": "resp_3",
			"object": "response",
			"created_at": 1700000002,
			"completed_at": null,
			"status": "incomplete",
			"error": null,
			"incomplete_details": {
				"reason": "content_filter",
			},
			"instructions": null,
			"model": "m",
			"output": [
				{
					"id": "resp_3_message_0",
					"type": "message",
					"status": "completed",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"annotations": [],
							"logprobs": [],
							"text": "部分内容",
						},
						{
							"type": "refusal",
							"refusal": "不能回答另一段拒答",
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
				"input_tokens": 1,
				"input_tokens_details": {
					"cached_tokens": 0,
				},
				"output_tokens": 2,
				"output_tokens_details": {
					"reasoning_tokens": 0,
				},
				"total_tokens": 3,
			},
			"user": null,
			"metadata": {},
		});
	});

	it("长度截断、thinking_blocks 与图片丢弃", () => {
		const body: Record<string, unknown> = {
			"id": "chatcmpl-4",
			"created": 1700000003,
			"model": "up-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": [
							{
								"type": "text",
								"text": "被截断",
							},
							{
								"type": "image_url",
								"image_url": {
									"url": "data:image/png;base64,AAAA",
								},
							},
						],
						"thinking_blocks": [
							{
								"type": "thinking",
								"thinking": "思考块",
							},
						],
					},
					"finish_reason": "length",
				},
			],
			"usage": {
				"prompt_tokens": 3,
				"completion_tokens": 7,
				"total_tokens": 10,
			},
		};

		expect(normalize(responsesToChat.response(body, context))).toEqual({
			"id": "resp_4",
			"object": "response",
			"created_at": 1700000003,
			"completed_at": null,
			"status": "incomplete",
			"error": null,
			"incomplete_details": {
				"reason": "max_output_tokens",
			},
			"instructions": null,
			"model": "m",
			"output": [
				{
					"id": "resp_4_reasoning_0",
					"type": "reasoning",
					"status": "completed",
					"summary": [
						{
							"type": "summary_text",
							"text": "思考块",
						},
					],
				},
				{
					"id": "resp_4_message_1",
					"type": "message",
					"status": "completed",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"annotations": [],
							"logprobs": [],
							"text": "被截断",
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
				"input_tokens": 3,
				"input_tokens_details": {
					"cached_tokens": 0,
				},
				"output_tokens": 7,
				"output_tokens_details": {
					"reasoning_tokens": 0,
				},
				"total_tokens": 10,
			},
			"user": null,
			"metadata": {},
		});
	});
});

describe("chat → responses 流式事件", () => {
	it("文本增量、usage 与结束帧", () => {
		const events: readonly ProtocolEvent[] = [
			{
				"data": {
					"id": "chatcmpl-s1",
					"object": "chat.completion.chunk",
					"created": 1700000000,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"role": "assistant",
								"content": "",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s1",
					"object": "chat.completion.chunk",
					"created": 1700000000,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"content": "你",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s1",
					"object": "chat.completion.chunk",
					"created": 1700000000,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"content": "好",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s1",
					"object": "chat.completion.chunk",
					"created": 1700000000,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {},
							"finish_reason": "stop",
						},
					],
					"usage": {
						"prompt_tokens": 10,
						"completion_tokens": 4,
						"total_tokens": 14,
						"prompt_tokens_details": {
							"cached_tokens": 3,
						},
					},
				},
			},
			{
				"data": "[DONE]",
			},
		];

		expect(normalize(runStream(events, context))).toEqual([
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
						"model": "m",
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
						"model": "m",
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
					"delta": "你",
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
					"delta": "好",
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
					"text": "你好",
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
						"text": "你好",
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
								"text": "你好",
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
						"completed_at": "<now>",
						"status": "completed",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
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
										"text": "你好",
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
							"input_tokens": 10,
							"input_tokens_details": {
								"cached_tokens": 3,
							},
							"output_tokens": 4,
							"output_tokens_details": {
								"reasoning_tokens": 0,
							},
							"total_tokens": 14,
						},
						"user": null,
						"metadata": {},
					},
				},
			},
		]);
	});

	it("工具调用增量", () => {
		const events: readonly ProtocolEvent[] = [
			{
				"data": {
					"id": "chatcmpl-s2",
					"created": 1700000001,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"tool_calls": [
									{
										"index": 0,
										"id": "call_7",
										"type": "function",
										"function": {
											"name": "get_weather",
											"arguments": "",
										},
									},
								],
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s2",
					"created": 1700000001,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"tool_calls": [
									{
										"index": 0,
										"function": {
											"arguments": '{"city":',
										},
									},
								],
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s2",
					"created": 1700000001,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"tool_calls": [
									{
										"index": 0,
										"function": {
											"arguments": '"上海"}',
										},
									},
								],
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s2",
					"created": 1700000001,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {},
							"finish_reason": "tool_calls",
						},
					],
					"usage": {
						"prompt_tokens": 6,
						"completion_tokens": 8,
						"total_tokens": 14,
					},
				},
			},
		];

		expect(normalize(runStream(events, context))).toEqual([
			{
				"event": "response.created",
				"data": {
					"type": "response.created",
					"sequence_number": 0,
					"response": {
						"id": "resp_s2",
						"object": "response",
						"created_at": 1700000001,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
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
						"created_at": 1700000001,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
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
						"id": "resp_s2_function_0",
						"type": "function_call",
						"status": "in_progress",
						"call_id": "call_7",
						"name": "get_weather",
						"arguments": "",
					},
				},
			},
			{
				"event": "response.function_call_arguments.delta",
				"data": {
					"type": "response.function_call_arguments.delta",
					"sequence_number": 3,
					"item_id": "resp_s2_function_0",
					"output_index": 0,
					"delta": '{"city":',
				},
			},
			{
				"event": "response.function_call_arguments.delta",
				"data": {
					"type": "response.function_call_arguments.delta",
					"sequence_number": 4,
					"item_id": "resp_s2_function_0",
					"output_index": 0,
					"delta": '"上海"}',
				},
			},
			{
				"event": "response.function_call_arguments.done",
				"data": {
					"type": "response.function_call_arguments.done",
					"sequence_number": 5,
					"item_id": "resp_s2_function_0",
					"output_index": 0,
					"arguments": '{"city":"上海"}',
				},
			},
			{
				"event": "response.output_item.done",
				"data": {
					"type": "response.output_item.done",
					"sequence_number": 6,
					"output_index": 0,
					"item": {
						"id": "resp_s2_function_0",
						"type": "function_call",
						"status": "completed",
						"call_id": "call_7",
						"name": "get_weather",
						"arguments": '{"city":"上海"}',
					},
				},
			},
			{
				"event": "response.completed",
				"data": {
					"type": "response.completed",
					"sequence_number": 7,
					"response": {
						"id": "resp_s2",
						"object": "response",
						"created_at": 1700000001,
						"completed_at": "<now>",
						"status": "completed",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
						"output": [
							{
								"id": "resp_s2_function_0",
								"type": "function_call",
								"status": "completed",
								"call_id": "call_7",
								"name": "get_weather",
								"arguments": '{"city":"上海"}',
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
							"input_tokens": 6,
							"input_tokens_details": {
								"cached_tokens": 0,
							},
							"output_tokens": 8,
							"output_tokens_details": {
								"reasoning_tokens": 0,
							},
							"total_tokens": 14,
						},
						"user": null,
						"metadata": {},
					},
				},
			},
		]);
	});

	it("思考、正文、拒答与长度截断", () => {
		const events: readonly ProtocolEvent[] = [
			{
				"data": {
					"id": "chatcmpl-s3",
					"created": 1700000002,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"reasoning_content": "想",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s3",
					"created": 1700000002,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"reasoning_content": "完了",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s3",
					"created": 1700000002,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"content": "答案",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s3",
					"created": 1700000002,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"refusal": "不能",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "chatcmpl-s3",
					"created": 1700000002,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {},
							"finish_reason": "length",
						},
					],
					"usage": {
						"prompt_tokens": 5,
						"completion_tokens": 6,
						"total_tokens": 11,
						"completion_tokens_details": {
							"reasoning_tokens": 2,
						},
					},
				},
			},
		];

		expect(normalize(runStream(events, context))).toEqual([
			{
				"event": "response.created",
				"data": {
					"type": "response.created",
					"sequence_number": 0,
					"response": {
						"id": "resp_s3",
						"object": "response",
						"created_at": 1700000002,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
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
						"id": "resp_s3",
						"object": "response",
						"created_at": 1700000002,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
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
						"id": "resp_s3_reasoning_0",
						"type": "reasoning",
						"status": "in_progress",
						"summary": [],
					},
				},
			},
			{
				"event": "response.reasoning_summary_part.added",
				"data": {
					"type": "response.reasoning_summary_part.added",
					"sequence_number": 3,
					"item_id": "resp_s3_reasoning_0",
					"output_index": 0,
					"summary_index": 0,
					"part": {
						"type": "summary_text",
						"text": "",
					},
				},
			},
			{
				"event": "response.reasoning_summary_text.delta",
				"data": {
					"type": "response.reasoning_summary_text.delta",
					"sequence_number": 4,
					"item_id": "resp_s3_reasoning_0",
					"output_index": 0,
					"summary_index": 0,
					"delta": "想",
				},
			},
			{
				"event": "response.reasoning_summary_text.delta",
				"data": {
					"type": "response.reasoning_summary_text.delta",
					"sequence_number": 5,
					"item_id": "resp_s3_reasoning_0",
					"output_index": 0,
					"summary_index": 0,
					"delta": "完了",
				},
			},
			{
				"event": "response.output_item.added",
				"data": {
					"type": "response.output_item.added",
					"sequence_number": 6,
					"output_index": 1,
					"item": {
						"id": "resp_s3_message_1",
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
					"sequence_number": 7,
					"item_id": "resp_s3_message_1",
					"output_index": 1,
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
					"sequence_number": 8,
					"item_id": "resp_s3_message_1",
					"output_index": 1,
					"content_index": 0,
					"delta": "答案",
					"logprobs": [],
				},
			},
			{
				"event": "response.refusal.delta",
				"data": {
					"type": "response.refusal.delta",
					"sequence_number": 9,
					"item_id": "resp_s3_message_1",
					"output_index": 1,
					"content_index": 0,
					"delta": "不能",
				},
			},
			{
				"event": "response.reasoning_summary_text.done",
				"data": {
					"type": "response.reasoning_summary_text.done",
					"sequence_number": 10,
					"item_id": "resp_s3_reasoning_0",
					"output_index": 0,
					"summary_index": 0,
					"text": "想完了",
				},
			},
			{
				"event": "response.reasoning_summary_part.done",
				"data": {
					"type": "response.reasoning_summary_part.done",
					"sequence_number": 11,
					"item_id": "resp_s3_reasoning_0",
					"output_index": 0,
					"summary_index": 0,
					"part": {
						"type": "summary_text",
						"text": "想完了",
					},
				},
			},
			{
				"event": "response.output_item.done",
				"data": {
					"type": "response.output_item.done",
					"sequence_number": 12,
					"output_index": 0,
					"item": {
						"id": "resp_s3_reasoning_0",
						"type": "reasoning",
						"status": "completed",
						"summary": [
							{
								"type": "summary_text",
								"text": "想完了",
							},
						],
					},
				},
			},
			{
				"event": "response.output_text.done",
				"data": {
					"type": "response.output_text.done",
					"sequence_number": 13,
					"item_id": "resp_s3_message_1",
					"output_index": 1,
					"content_index": 0,
					"text": "答案不能",
					"logprobs": [],
				},
			},
			{
				"event": "response.content_part.done",
				"data": {
					"type": "response.content_part.done",
					"sequence_number": 14,
					"item_id": "resp_s3_message_1",
					"output_index": 1,
					"content_index": 0,
					"part": {
						"type": "output_text",
						"annotations": [],
						"logprobs": [],
						"text": "答案不能",
					},
				},
			},
			{
				"event": "response.output_item.done",
				"data": {
					"type": "response.output_item.done",
					"sequence_number": 15,
					"output_index": 1,
					"item": {
						"id": "resp_s3_message_1",
						"type": "message",
						"status": "completed",
						"role": "assistant",
						"content": [
							{
								"type": "output_text",
								"annotations": [],
								"logprobs": [],
								"text": "答案不能",
							},
						],
					},
				},
			},
			{
				"event": "response.incomplete",
				"data": {
					"type": "response.incomplete",
					"sequence_number": 16,
					"response": {
						"id": "resp_s3",
						"object": "response",
						"created_at": 1700000002,
						"completed_at": null,
						"status": "incomplete",
						"error": null,
						"incomplete_details": {
							"reason": "max_output_tokens",
						},
						"instructions": null,
						"model": "m",
						"output": [
							{
								"id": "resp_s3_reasoning_0",
								"type": "reasoning",
								"status": "completed",
								"summary": [
									{
										"type": "summary_text",
										"text": "想完了",
									},
								],
							},
							{
								"id": "resp_s3_message_1",
								"type": "message",
								"status": "completed",
								"role": "assistant",
								"content": [
									{
										"type": "output_text",
										"annotations": [],
										"logprobs": [],
										"text": "答案不能",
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
							"input_tokens": 5,
							"input_tokens_details": {
								"cached_tokens": 0,
							},
							"output_tokens": 6,
							"output_tokens_details": {
								"reasoning_tokens": 2,
							},
							"total_tokens": 11,
						},
						"user": null,
						"metadata": {},
					},
				},
			},
		]);
	});

	it("上游错误帧", () => {
		const events: readonly ProtocolEvent[] = [
			{
				"data": {
					"id": "chatcmpl-s4",
					"created": 1700000003,
					"model": "up-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"content": "开头",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"error": {
						"message": "上游挂了",
						"type": "server_error",
					},
				},
			},
			{
				"data": {
					"id": "chatcmpl-s4",
					"created": 1700000003,
					"choices": [
						{
							"index": 0,
							"delta": {
								"content": "不该出现",
							},
							"finish_reason": null,
						},
					],
				},
			},
		];

		expect(normalize(runStream(events, context))).toEqual([
			{
				"event": "response.created",
				"data": {
					"type": "response.created",
					"sequence_number": 0,
					"response": {
						"id": "resp_s4",
						"object": "response",
						"created_at": 1700000003,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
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
						"id": "resp_s4",
						"object": "response",
						"created_at": 1700000003,
						"completed_at": null,
						"status": "in_progress",
						"error": null,
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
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
						"id": "resp_s4_message_0",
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
					"item_id": "resp_s4_message_0",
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
					"item_id": "resp_s4_message_0",
					"output_index": 0,
					"content_index": 0,
					"delta": "开头",
					"logprobs": [],
				},
			},
			{
				"event": "response.output_text.done",
				"data": {
					"type": "response.output_text.done",
					"sequence_number": 5,
					"item_id": "resp_s4_message_0",
					"output_index": 0,
					"content_index": 0,
					"text": "开头",
					"logprobs": [],
				},
			},
			{
				"event": "response.content_part.done",
				"data": {
					"type": "response.content_part.done",
					"sequence_number": 6,
					"item_id": "resp_s4_message_0",
					"output_index": 0,
					"content_index": 0,
					"part": {
						"type": "output_text",
						"annotations": [],
						"logprobs": [],
						"text": "开头",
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
						"id": "resp_s4_message_0",
						"type": "message",
						"status": "completed",
						"role": "assistant",
						"content": [
							{
								"type": "output_text",
								"annotations": [],
								"logprobs": [],
								"text": "开头",
							},
						],
					},
				},
			},
			{
				"event": "response.failed",
				"data": {
					"type": "response.failed",
					"sequence_number": 8,
					"response": {
						"id": "resp_s4",
						"object": "response",
						"created_at": 1700000003,
						"completed_at": null,
						"status": "failed",
						"error": {
							"code": "server_error",
							"message": "上游挂了",
						},
						"incomplete_details": null,
						"instructions": null,
						"model": "m",
						"output": [
							{
								"id": "resp_s4_message_0",
								"type": "message",
								"status": "completed",
								"role": "assistant",
								"content": [
									{
										"type": "output_text",
										"annotations": [],
										"logprobs": [],
										"text": "开头",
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
						"usage": null,
						"user": null,
						"metadata": {},
					},
				},
			},
		]);
	});

	it("入口是 responses 时不补 [DONE]，includeDone 不生效", () => {
		const events: readonly ProtocolEvent[] = [
			{
				data: {
					id: "chatcmpl-done",
					created: 1700000004,
					choices: [{ index: 0, delta: { content: "好" }, finish_reason: "stop" }],
				},
			},
		];

		const frames = runStream(events, { model: "m", upstreamModel: "up", includeDone: true });

		expect(frames.some((frame) => frame.data === "[DONE]")).toBe(false);
		expect(frames.at(-1)?.event).toBe("response.completed");
	});
});
