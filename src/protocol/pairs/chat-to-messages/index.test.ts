/**
 * chat → messages 协议对的转换测试。
 *
 * 期望值来自旧管线（translateRequest / translateResponse / createStreamTranslator）的实际输出，
 * 只把随机生成的 created 时间戳归一化为 0；用例里的响应 ID 与工具调用 ID 都是固定值，
 * 所以其余字段逐字比较。测试不依赖旧实现，只断言本模块的输出。
 */

import type { ProtocolEvent } from "../../types";
import { chatToMessages } from "./index";

/** 入口与上游的模型映射；响应里的 model 必须回到入口模型名。 */
const context = { model: "client-model", upstreamModel: "upstream-model" };

/**
 * 把随机时间戳归一化，其余字段保持原样。
 * @param value - 待归一化的值
 */
function settle(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((item) => settle(item));
	}
	if (value !== null && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			out[key] = key === "created" ? 0 : settle(item);
		}
		return out;
	}
	return value;
}

describe("chatToMessages.request", () => {
	it("纯文本对话把 system 消息提到顶层", () => {
		// chat 的 system 消息与多轮 user/assistant 消息分别落成 messages 的 system 与 messages 数组。
		const body = {
			"model": "client-model",
			"messages": [
				{
					"role": "system",
					"content": "You are terse.",
				},
				{
					"role": "user",
					"content": "hi",
				},
				{
					"role": "assistant",
					"content": "hello",
				},
				{
					"role": "user",
					"content": "bye",
				},
			],
		};
		expect(chatToMessages.request(body, context)).toEqual({
			"model": "upstream-model",
			"max_tokens": 32000,
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "hi",
						},
					],
				},
				{
					"role": "assistant",
					"content": [
						{
							"type": "text",
							"text": "hello",
						},
					],
				},
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "bye",
						},
					],
				},
			],
			"system": "You are terse.",
			"stream": false,
		});
	});

	it("工具定义、工具调用与工具结果配对", () => {
		// 配对的工具结果落成 tool_result，配不上的退化成文本；显式 tool_choice 覆盖 parallel_tool_calls。
		const body = {
			"model": "client-model",
			"tools": [
				{
					"type": "function",
					"function": {
						"name": "get_weather",
						"description": "Look up the weather",
						"parameters": {
							"type": "object",
							"properties": {
								"city": {
									"type": "string",
								},
							},
							"required": ["city"],
						},
					},
				},
			],
			"tool_choice": {
				"type": "function",
				"function": {
					"name": "get_weather",
				},
			},
			"parallel_tool_calls": false,
			"messages": [
				{
					"role": "user",
					"content": "weather in SH?",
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
								"arguments": '{"city":"SH"}',
							},
						},
					],
				},
				{
					"role": "tool",
					"tool_call_id": "call_1",
					"content": "sunny",
				},
				{
					"role": "tool",
					"tool_call_id": "orphan",
					"content": "orphan result",
				},
			],
		};
		expect(chatToMessages.request(body, context)).toEqual({
			"model": "upstream-model",
			"max_tokens": 32000,
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "weather in SH?",
						},
					],
				},
				{
					"role": "assistant",
					"content": [
						{
							"type": "tool_use",
							"id": "call_1",
							"name": "get_weather",
							"input": {
								"city": "SH",
							},
						},
					],
				},
				{
					"role": "user",
					"content": [
						{
							"type": "tool_result",
							"tool_use_id": "call_1",
							"content": "sunny",
						},
						{
							"type": "text",
							"text": "orphan result",
						},
					],
				},
			],
			"tools": [
				{
					"name": "get_weather",
					"description": "Look up the weather",
					"input_schema": {
						"type": "object",
						"properties": {
							"city": {
								"type": "string",
							},
						},
						"required": ["city"],
					},
				},
			],
			"tool_choice": {
				"type": "tool",
				"name": "get_weather",
			},
			"stream": false,
		});
	});

	it("图片与文件按 data URL 拆成 Anthropic source", () => {
		// base64 图片与内联文件落成 base64 source，远程地址落成 url source，已上传文件落成 file source。
		const body = {
			"model": "client-model",
			"messages": [
				{
					"role": "system",
					"content": [
						{
							"type": "text",
							"text": "describe",
							"cache_control": {
								"type": "ephemeral",
							},
						},
						{
							"type": "image_url",
							"image_url": {
								"url": "https://example.com/sys.png",
							},
						},
					],
				},
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "what is this?",
							"cache_control": {
								"type": "ephemeral",
							},
						},
						{
							"type": "image_url",
							"image_url": {
								"url": "data:image/png;base64,QUJD",
							},
						},
						{
							"type": "image_url",
							"image_url": {
								"url": "https://example.com/photo.jpg",
								"detail": "high",
							},
						},
						{
							"type": "file",
							"file": {
								"file_data": "data:application/pdf;base64,QUJD",
								"filename": "doc.pdf",
							},
						},
						{
							"type": "file",
							"file": {
								"file_id": "file_1",
								"filename": "stored.pdf",
							},
						},
					],
				},
			],
		};
		expect(chatToMessages.request(body, context)).toEqual({
			"model": "upstream-model",
			"max_tokens": 32000,
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "what is this?",
							"cache_control": {
								"type": "ephemeral",
							},
						},
						{
							"type": "image",
							"source": {
								"type": "base64",
								"media_type": "image/png",
								"data": "QUJD",
							},
						},
						{
							"type": "image",
							"source": {
								"type": "url",
								"url": "https://example.com/photo.jpg",
							},
						},
						{
							"type": "document",
							"source": {
								"type": "base64",
								"media_type": "application/pdf",
								"data": "QUJD",
							},
							"title": "doc.pdf",
						},
						{
							"type": "document",
							"source": {
								"type": "file",
								"file_id": "file_1",
							},
							"title": "stored.pdf",
						},
					],
				},
			],
			"system": [
				{
					"type": "text",
					"text": "describe",
					"cache_control": {
						"type": "ephemeral",
					},
				},
				{
					"type": "image",
					"source": {
						"type": "url",
						"url": "https://example.com/sys.png",
					},
				},
			],
			"stream": false,
		});
	});

	it("思考内容回放并换算思考预算", () => {
		// reasoning_content 与 thinking_blocks 去重后落成 thinking 块；reasoning_effort 换算成 budget_tokens 并受 max_tokens 约束。
		const body = {
			"model": "client-model",
			"reasoning_effort": "high",
			"max_tokens": 5000,
			"messages": [
				{
					"role": "user",
					"content": "solve",
				},
				{
					"role": "assistant",
					"reasoning_content": "step 1",
					"thinking_blocks": [
						{
							"type": "thinking",
							"thinking": "step 1",
						},
						{
							"type": "thinking",
							"thinking": "step 2",
						},
					],
					"content": "answer",
				},
			],
		};
		expect(chatToMessages.request(body, context)).toEqual({
			"model": "upstream-model",
			"max_tokens": 5000,
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "solve",
						},
					],
				},
				{
					"role": "assistant",
					"content": [
						{
							"type": "thinking",
							"thinking": "step 1",
						},
						{
							"type": "thinking",
							"thinking": "step 2",
						},
						{
							"type": "text",
							"text": "answer",
						},
					],
				},
			],
			"stream": false,
			"thinking": {
				"type": "enabled",
				"budget_tokens": 3976,
			},
		});
	});

	it("结构化输出改写为系统提示并保留采样参数", () => {
		// Messages 没有 response_format，json_schema 变成系统提示；stop、流式、metadata、采样参数各自落位。
		const body = {
			"model": "client-model",
			"response_format": {
				"type": "json_schema",
				"json_schema": {
					"name": "Out",
					"strict": true,
					"schema": {
						"type": "object",
						"properties": {
							"a": {
								"type": "string",
							},
						},
						"required": ["a"],
						"additionalProperties": false,
					},
				},
			},
			"temperature": 0.2,
			"top_p": 0.9,
			"top_k": 40,
			"stop": ["END"],
			"stream": true,
			"metadata": {
				"user_id": "user-42",
			},
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "json please",
						},
					],
				},
			],
		};
		expect(chatToMessages.request(body, context)).toEqual({
			"model": "upstream-model",
			"max_tokens": 32000,
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "json please",
						},
					],
				},
			],
			"system":
				'Respond only with valid JSON that conforms to this JSON schema:\n{"type":"object","properties":{"a":{"type":"string"}},"required":["a"],"additionalProperties":false}',
			"stop_sequences": ["END"],
			"stream": true,
			"metadata": {
				"user_id": "user-42",
			},
			"temperature": 0.2,
			"top_p": 0.9,
			"top_k": 40,
		});
	});

	it("空消息列表补一条空用户消息", () => {
		// Anthropic 要求 messages 非空，这里补一个空文本用户消息作为兜底。
		const body = {
			"model": "client-model",
			"messages": [],
		};
		expect(chatToMessages.request(body, context)).toEqual({
			"model": "upstream-model",
			"max_tokens": 32000,
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "",
						},
					],
				},
			],
			"stream": false,
		});
	});
});

describe("chatToMessages.response", () => {
	it("纯文本响应与用量", () => {
		// content 只有文本且无 cache_control 时输出字符串，用量换算成 chat 的 prompt/completion/total。
		const body = {
			"id": "msg_resp_1",
			"type": "message",
			"role": "assistant",
			"model": "upstream-model",
			"content": [
				{
					"type": "text",
					"text": "Hello there",
				},
			],
			"stop_reason": "end_turn",
			"usage": {
				"input_tokens": 11,
				"output_tokens": 4,
			},
		};
		expect(settle(chatToMessages.response(body, context))).toEqual({
			"id": "msg_resp_1",
			"object": "chat.completion",
			"created": 0,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": "Hello there",
					},
					"finish_reason": "stop",
				},
			],
			"usage": {
				"prompt_tokens": 11,
				"completion_tokens": 4,
				"total_tokens": 15,
			},
		});
	});

	it("思考、工具调用与结束原因", () => {
		// thinking 块拼成 reasoning_content，tool_use 块转成 tool_calls，出现工具调用时 finish_reason 报 tool_calls。
		const body = {
			"id": "msg_resp_2",
			"content": [
				{
					"type": "thinking",
					"thinking": "need weather",
					"signature": "sig",
				},
				{
					"type": "redacted_thinking",
					"data": "xxx",
				},
				{
					"type": "text",
					"text": "calling tool",
				},
				{
					"type": "tool_use",
					"id": "toolu_1",
					"name": "get_weather",
					"input": {
						"city": "SH",
					},
				},
			],
			"stop_reason": "tool_use",
			"usage": {
				"input_tokens": 20,
				"output_tokens": 8,
				"cache_read_input_tokens": 5,
				"cache_creation_input_tokens": 2,
			},
		};
		expect(settle(chatToMessages.response(body, context))).toEqual({
			"id": "msg_resp_2",
			"object": "chat.completion",
			"created": 0,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": "calling tool",
						"reasoning_content": "need weather",
						"tool_calls": [
							{
								"id": "toolu_1",
								"type": "function",
								"function": {
									"name": "get_weather",
									"arguments": '{"city":"SH"}',
								},
							},
						],
					},
					"finish_reason": "tool_calls",
				},
			],
			"usage": {
				"prompt_tokens": 27,
				"completion_tokens": 8,
				"total_tokens": 35,
				"prompt_tokens_details": {
					"cached_tokens": 5,
				},
			},
		});
	});

	it("图片与文档转成 chat 内容片段", () => {
		// 图片和文档迫使 content 走数组路径；纯文本文档降级成 text 片段，其余落成 file 片段。
		const body = {
			"id": "msg_resp_3",
			"content": [
				{
					"type": "text",
					"text": "see attachments",
				},
				{
					"type": "image",
					"source": {
						"type": "base64",
						"media_type": "image/jpeg",
						"data": "QUJD",
					},
				},
				{
					"type": "image",
					"source": {
						"type": "url",
						"url": "https://example.com/x.png",
					},
				},
				{
					"type": "image",
					"source": {
						"type": "file",
						"file_id": "file_9",
					},
				},
				{
					"type": "document",
					"source": {
						"type": "base64",
						"media_type": "application/pdf",
						"data": "QUJD",
					},
					"title": "a.pdf",
				},
				{
					"type": "document",
					"source": {
						"type": "text",
						"data": "raw doc",
					},
					"title": "b.txt",
				},
				{
					"type": "document",
					"source": {
						"type": "url",
						"url": "https://example.com/c.pdf",
					},
					"title": "c.pdf",
				},
			],
			"stop_reason": "end_turn",
		};
		expect(settle(chatToMessages.response(body, context))).toEqual({
			"id": "msg_resp_3",
			"object": "chat.completion",
			"created": 0,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": [
							{
								"type": "text",
								"text": "see attachments",
							},
							{
								"type": "image_url",
								"image_url": {
									"url": "data:image/jpeg;base64,QUJD",
								},
							},
							{
								"type": "image_url",
								"image_url": {
									"url": "https://example.com/x.png",
								},
							},
							{
								"type": "file",
								"file": {
									"file_id": "file_9",
								},
							},
							{
								"type": "file",
								"file": {
									"file_data": "data:application/pdf;base64,QUJD",
									"filename": "a.pdf",
								},
							},
							{
								"type": "text",
								"text": "raw doc",
							},
							{
								"type": "file",
								"file": {
									"file_data": "https://example.com/c.pdf",
									"filename": "c.pdf",
								},
							},
						],
					},
					"finish_reason": "stop",
				},
			],
			"usage": {
				"prompt_tokens": 0,
				"completion_tokens": 0,
				"total_tokens": 0,
			},
		});
	});

	it("长度结束原因与缓存写入用量", () => {
		// max_tokens 结束原因报 length；空内容输出 null；缓存写入计入 prompt_tokens 但不产生 cached_tokens 明细。
		const body = {
			"id": "msg_resp_4",
			"content": [],
			"stop_reason": "max_tokens",
			"usage": {
				"input_tokens": 1,
				"output_tokens": 1,
				"cache_creation_input_tokens": 3,
			},
		};
		expect(settle(chatToMessages.response(body, context))).toEqual({
			"id": "msg_resp_4",
			"object": "chat.completion",
			"created": 0,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": null,
					},
					"finish_reason": "length",
				},
			],
			"usage": {
				"prompt_tokens": 4,
				"completion_tokens": 1,
				"total_tokens": 5,
			},
		});
	});

	it("带缓存标记的文本块保持数组路径", () => {
		// 文本块带 cache_control 时不能压成字符串；缓存命中为 0 也要输出 prompt_tokens_details。
		const body = {
			"id": "msg_resp_5",
			"content": [
				{
					"type": "text",
					"text": "cached",
					"cache_control": {
						"type": "ephemeral",
					},
				},
				{
					"type": "text",
					"text": " tail",
				},
			],
			"stop_reason": "end_turn",
			"usage": {
				"input_tokens": 2,
				"output_tokens": 6,
				"cache_read_input_tokens": 0,
			},
		};
		expect(settle(chatToMessages.response(body, context))).toEqual({
			"id": "msg_resp_5",
			"object": "chat.completion",
			"created": 0,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": [
							{
								"type": "text",
								"text": "cached",
								"cache_control": {
									"type": "ephemeral",
								},
							},
							{
								"type": "text",
								"text": " tail",
							},
						],
					},
					"finish_reason": "stop",
				},
			],
			"usage": {
				"prompt_tokens": 2,
				"completion_tokens": 6,
				"total_tokens": 8,
				"prompt_tokens_details": {
					"cached_tokens": 0,
				},
			},
		});
	});

	it("上游错误载荷翻译成 chat 错误结构", () => {
		// Google 风格的错误类型归一化，chat 侧的错误结构包含 param 与 code 占位。
		const body = {
			"type": "error",
			"error": {
				"type": "RESOURCE_EXHAUSTED",
				"message": "quota exceeded",
			},
		};
		expect(settle(chatToMessages.response(body, context))).toEqual({
			"error": {
				"message": "quota exceeded",
				"type": "rate_limit_error",
				"param": null,
				"code": null,
			},
		});
	});
});

describe("chatToMessages.stream", () => {
	it("文本增量、用量与结束帧", () => {
		// role 帧先到，文本按 delta 输出；stop_reason 出现时给出 finish_reason 与用量，flush 补 [DONE]。
		const translator = chatToMessages.stream({ ...context, includeDone: true });
		const events: ProtocolEvent[] = [
			{
				"event": "message_start",
				"data": {
					"type": "message_start",
					"message": {
						"id": "msg_stream_1",
						"model": "upstream-model",
						"usage": {
							"input_tokens": 7,
							"output_tokens": 0,
						},
					},
				},
			},
			{
				"event": "content_block_start",
				"data": {
					"type": "content_block_start",
					"index": 0,
					"content_block": {
						"type": "text",
						"text": "",
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "text_delta",
						"text": "Hel",
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "text_delta",
						"text": "lo",
					},
				},
			},
			{
				"event": "content_block_stop",
				"data": {
					"type": "content_block_stop",
					"index": 0,
				},
			},
			{
				"event": "message_delta",
				"data": {
					"type": "message_delta",
					"delta": {
						"stop_reason": "end_turn",
					},
					"usage": {
						"output_tokens": 3,
						"cache_read_input_tokens": 2,
					},
				},
			},
			{
				"event": "message_stop",
				"data": {
					"type": "message_stop",
				},
			},
		];
		const pushed = events.map((event) => settle(translator.push(event)));
		expect(pushed).toEqual([
			[
				{
					"data": {
						"id": "msg_stream_1",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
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
			],
			[],
			[
				{
					"data": {
						"id": "msg_stream_1",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"content": "Hel",
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[
				{
					"data": {
						"id": "msg_stream_1",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"content": "lo",
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[],
			[
				{
					"data": {
						"id": "msg_stream_1",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {},
								"finish_reason": "stop",
							},
						],
					},
				},
				{
					"data": {
						"id": "msg_stream_1",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [],
						"usage": {
							"prompt_tokens": 7,
							"completion_tokens": 3,
							"total_tokens": 10,
							"prompt_tokens_details": {
								"cached_tokens": 2,
							},
						},
					},
				},
			],
			[],
		]);
		expect(settle(translator.flush())).toEqual([
			{
				"data": "[DONE]",
			},
		]);
	});

	it("工具调用增量", () => {
		// tool_use 块先给带 id/name 的首帧，后续 partial_json 按同一工具序号输出 arguments 增量。
		const translator = chatToMessages.stream({ ...context });
		const events: ProtocolEvent[] = [
			{
				"event": "message_start",
				"data": {
					"type": "message_start",
					"message": {
						"id": "msg_stream_2",
						"model": "upstream-model",
					},
				},
			},
			{
				"event": "content_block_start",
				"data": {
					"type": "content_block_start",
					"index": 0,
					"content_block": {
						"type": "tool_use",
						"id": "toolu_a",
						"name": "search",
						"input": {},
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "input_json_delta",
						"partial_json": '{"q":',
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "input_json_delta",
						"partial_json": '"x"}',
					},
				},
			},
			{
				"event": "content_block_stop",
				"data": {
					"type": "content_block_stop",
					"index": 0,
				},
			},
			{
				"event": "message_delta",
				"data": {
					"type": "message_delta",
					"delta": {
						"stop_reason": "tool_use",
					},
				},
			},
			{
				"event": "message_stop",
				"data": {
					"type": "message_stop",
				},
			},
		];
		const pushed = events.map((event) => settle(translator.push(event)));
		expect(pushed).toEqual([
			[
				{
					"data": {
						"id": "msg_stream_2",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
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
			],
			[
				{
					"data": {
						"id": "msg_stream_2",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"tool_calls": [
										{
											"index": 0,
											"id": "toolu_a",
											"type": "function",
											"function": {
												"name": "search",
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
			],
			[
				{
					"data": {
						"id": "msg_stream_2",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"tool_calls": [
										{
											"index": 0,
											"function": {
												"arguments": '{"q":',
											},
										},
									],
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[
				{
					"data": {
						"id": "msg_stream_2",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"tool_calls": [
										{
											"index": 0,
											"function": {
												"arguments": '"x"}',
											},
										},
									],
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[],
			[
				{
					"data": {
						"id": "msg_stream_2",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {},
								"finish_reason": "tool_calls",
							},
						],
					},
				},
			],
			[],
		]);
		expect(settle(translator.flush())).toEqual([
			{
				"data": "[DONE]",
			},
		]);
	});

	it("思考增量与关闭收尾标记", () => {
		// thinking 增量映射到 reasoning_content，signature_delta 没有对应帧；includeDone 为 false 时 flush 不补 [DONE]。
		const translator = chatToMessages.stream({ ...context, includeDone: false });
		const events: ProtocolEvent[] = [
			{
				"event": "message_start",
				"data": {
					"type": "message_start",
					"message": {
						"id": "msg_stream_3",
						"model": "upstream-model",
					},
				},
			},
			{
				"event": "content_block_start",
				"data": {
					"type": "content_block_start",
					"index": 0,
					"content_block": {
						"type": "thinking",
						"thinking": "",
						"signature": "sig",
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "thinking_delta",
						"thinking": "step",
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "signature_delta",
						"signature": "sig2",
					},
				},
			},
			{
				"event": "content_block_stop",
				"data": {
					"type": "content_block_stop",
					"index": 0,
				},
			},
			{
				"event": "content_block_start",
				"data": {
					"type": "content_block_start",
					"index": 1,
					"content_block": {
						"type": "text",
						"text": "",
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 1,
					"delta": {
						"type": "text_delta",
						"text": "answer",
					},
				},
			},
			{
				"event": "message_stop",
				"data": {
					"type": "message_stop",
				},
			},
		];
		const pushed = events.map((event) => settle(translator.push(event)));
		expect(pushed).toEqual([
			[
				{
					"data": {
						"id": "msg_stream_3",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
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
			],
			[],
			[
				{
					"data": {
						"id": "msg_stream_3",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"reasoning_content": "step",
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[],
			[],
			[],
			[
				{
					"data": {
						"id": "msg_stream_3",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"content": "answer",
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[
				{
					"data": {
						"id": "msg_stream_3",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {},
								"finish_reason": "stop",
							},
						],
					},
				},
			],
		]);
		expect(settle(translator.flush())).toEqual([]);
	});

	it("错误帧原样转发并在 flush 补收尾", () => {
		// 上游 error 转成 chat 错误帧，之后不再输出 finish 帧，但 flush 仍按入口协议补 [DONE]。
		const translator = chatToMessages.stream({ ...context });
		const events: ProtocolEvent[] = [
			{
				"event": "message_start",
				"data": {
					"type": "message_start",
					"message": {
						"id": "msg_stream_4",
						"model": "upstream-model",
					},
				},
			},
			{
				"event": "content_block_start",
				"data": {
					"type": "content_block_start",
					"index": 0,
					"content_block": {
						"type": "text",
						"text": "",
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "text_delta",
						"text": "partial",
					},
				},
			},
			{
				"event": "error",
				"data": {
					"type": "error",
					"error": {
						"type": "overloaded_error",
						"message": "busy",
					},
				},
			},
		];
		const pushed = events.map((event) => settle(translator.push(event)));
		expect(pushed).toEqual([
			[
				{
					"data": {
						"id": "msg_stream_4",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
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
			],
			[],
			[
				{
					"data": {
						"id": "msg_stream_4",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"content": "partial",
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[
				{
					"data": {
						"error": {
							"message": "busy",
							"type": "overloaded_error",
						},
					},
				},
			],
		]);
		expect(settle(translator.flush())).toEqual([
			{
				"data": "[DONE]",
			},
		]);
	});

	it("预填工具参数、用量帧与长度结束原因", () => {
		// content_block_start 自带参数时先补一条 arguments 增量；tail 用量只影响结束帧；max_tokens 报 length。
		const translator = chatToMessages.stream({ ...context });
		const events: ProtocolEvent[] = [
			{
				"event": "message_start",
				"data": {
					"type": "message_start",
					"message": {
						"id": "msg_stream_5",
						"model": "upstream-model",
					},
				},
			},
			{
				"event": "content_block_start",
				"data": {
					"type": "content_block_start",
					"index": 0,
					"content_block": {
						"type": "tool_use",
						"id": "toolu_b",
						"name": "prefilled",
						"input": {
							"a": 1,
						},
					},
				},
			},
			{
				"event": "content_block_delta",
				"data": {
					"type": "content_block_delta",
					"index": 0,
					"delta": {
						"type": "input_json_delta",
						"partial_json": "",
					},
				},
			},
			{
				"event": "content_block_stop",
				"data": {
					"type": "content_block_stop",
					"index": 0,
				},
			},
			{
				"event": "message_delta",
				"data": {
					"type": "message_delta",
					"usage": {
						"input_tokens": 3,
					},
				},
			},
			{
				"event": "message_delta",
				"data": {
					"type": "message_delta",
					"delta": {
						"stop_reason": "max_tokens",
					},
					"usage": {
						"output_tokens": 2,
					},
				},
			},
			{
				"event": "message_stop",
				"data": {
					"type": "message_stop",
				},
			},
		];
		const pushed = events.map((event) => settle(translator.push(event)));
		expect(pushed).toEqual([
			[
				{
					"data": {
						"id": "msg_stream_5",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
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
			],
			[
				{
					"data": {
						"id": "msg_stream_5",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"tool_calls": [
										{
											"index": 0,
											"id": "toolu_b",
											"type": "function",
											"function": {
												"name": "prefilled",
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
						"id": "msg_stream_5",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {
									"tool_calls": [
										{
											"index": 0,
											"function": {
												"arguments": '{"a":1}',
											},
										},
									],
								},
								"finish_reason": null,
							},
						],
					},
				},
			],
			[],
			[],
			[],
			[
				{
					"data": {
						"id": "msg_stream_5",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [
							{
								"index": 0,
								"delta": {},
								"finish_reason": "length",
							},
						],
					},
				},
				{
					"data": {
						"id": "msg_stream_5",
						"object": "chat.completion.chunk",
						"created": 0,
						"model": "client-model",
						"choices": [],
						"usage": {
							"prompt_tokens": 3,
							"completion_tokens": 2,
							"total_tokens": 5,
						},
					},
				},
			],
			[],
		]);
		expect(settle(translator.flush())).toEqual([
			{
				"data": "[DONE]",
			},
		]);
	});
});
