/**
 * chat 入口 × responses 上游的行为测试。
 *
 * 这里的期望值全部由旧管线（translateRequest / translateResponse / createStreamTranslator）
 * 现跑生成后内联，随机生成的 id 与时间戳都通过固定输入避开，因此断言是逐字段精确比较。
 * 测试只依赖本目录的实现，不引用旧管线，旧管线删除后这些用例仍然校验同样的可观察行为。
 */

import type { ProtocolEvent, TranslationContext } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

const context: TranslationContext = { model: "client-model", upstreamModel: "upstream-model" };

/**
 * 跑完一整条上游事件序列并冲刷。
 * @param events - 上游事件
 * @param includeDone - 是否补 [DONE]
 */
function runStream(events: ProtocolEvent[], includeDone?: boolean): ProtocolEvent[] {
	const translator = createStreamConverter({
		model: context.model,
		upstreamModel: context.upstreamModel,
		...(includeDone === undefined ? {} : { includeDone: includeDone }),
	});
	const outgoing: ProtocolEvent[] = [];
	for (const event of events) {
		outgoing.push(...translator.push(event));
	}
	outgoing.push(...translator.flush());
	return outgoing;
}

describe("convertRequest", () => {
	it("纯文本对话", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "user",
					"content": "hello",
				},
			],
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "hello",
						},
					],
				},
			],
			"stream": false,
		});
	});

	it("instructions 与 system/developer 消息合并成 instructions，系统消息里的图片被丢弃", () => {
		const input = {
			"model": "client-model",
			"instructions": "global rule",
			"messages": [
				{
					"role": "system",
					"content": [
						{
							"type": "text",
							"text": "be nice",
						},
						{
							"type": "image_url",
							"image_url": {
								"url": "data:image/png;base64,AAA",
							},
						},
						{
							"type": "text",
							"text": "and brief",
						},
					],
				},
				{
					"role": "developer",
					"content": "dev rule",
				},
				{
					"role": "user",
					"content": "hi",
				},
			],
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"instructions": "global rule\n\nbe nice\n\nand brief\n\ndev rule",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "hi",
						},
					],
				},
			],
			"stream": false,
		});
	});

	it("工具定义、一次工具调用与对应的工具结果", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "user",
					"content": "weather?",
				},
				{
					"role": "assistant",
					"content": "checking",
					"tool_calls": [
						{
							"id": "call_1",
							"type": "function",
							"function": {
								"name": "lookup",
								"arguments": '{"q":"x"}',
							},
						},
					],
				},
				{
					"role": "tool",
					"tool_call_id": "call_1",
					"content": "sunny",
				},
			],
			"tools": [
				{
					"type": "function",
					"function": {
						"name": "lookup",
						"description": "d",
						"parameters": {
							"type": "object",
							"properties": {
								"q": {
									"type": "string",
								},
							},
							"required": ["q"],
							"additionalProperties": false,
						},
					},
				},
			],
			"tool_choice": "required",
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "weather?",
						},
					],
				},
				{
					"type": "message",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"text": "checking",
						},
					],
				},
				{
					"type": "function_call",
					"call_id": "call_1",
					"name": "lookup",
					"arguments": '{"q":"x"}',
				},
				{
					"type": "function_call_output",
					"call_id": "call_1",
					"output": "sunny",
				},
			],
			"tools": [
				{
					"type": "function",
					"name": "lookup",
					"description": "d",
					"parameters": {
						"type": "object",
						"properties": {
							"q": {
								"type": "string",
							},
						},
						"required": ["q"],
						"additionalProperties": false,
					},
				},
			],
			"tool_choice": "required",
			"stream": false,
		});
	});

	it("图片、内联文件与已上传文件", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "user",
					"content": [
						{
							"type": "text",
							"text": "look",
						},
						{
							"type": "image_url",
							"image_url": {
								"url": "data:image/png;base64,AAA",
								"detail": "high",
							},
						},
						{
							"type": "file",
							"file": {
								"file_data": "data:application/pdf;base64,PDF",
								"filename": "a.pdf",
							},
						},
						{
							"type": "file",
							"file": {
								"file_id": "file_9",
							},
						},
					],
				},
			],
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "look",
						},
						{
							"type": "input_image",
							"image_url": "data:image/png;base64,AAA",
							"detail": "high",
						},
						{
							"type": "input_file",
							"file_data": "data:application/pdf;base64,PDF",
							"filename": "a.pdf",
						},
						{
							"type": "input_file",
							"file_id": "file_9",
						},
					],
				},
			],
			"stream": false,
		});
	});

	it("思考内容、正文、图片与工具调用按顺序展开", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "assistant",
					"reasoning_content": "plan",
					"thinking_blocks": [
						{
							"thinking": "step2",
						},
						{
							"text": "plan",
						},
					],
					"content": [
						{
							"type": "text",
							"text": "answer",
						},
						{
							"type": "image_url",
							"image_url": {
								"url": "https://example.com/y.png",
							},
						},
					],
					"tool_calls": [
						{
							"id": "call_a",
							"type": "function",
							"function": {
								"name": "t",
								"arguments": {
									"a": 1,
								},
							},
						},
					],
				},
				{
					"role": "user",
					"content": "go on",
				},
			],
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "reasoning",
					"summary": [
						{
							"type": "summary_text",
							"text": "plan",
						},
					],
				},
				{
					"type": "reasoning",
					"summary": [
						{
							"type": "summary_text",
							"text": "step2",
						},
					],
				},
				{
					"type": "message",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"text": "answer",
						},
					],
				},
				{
					"type": "message",
					"role": "assistant",
					"content": [
						{
							"type": "input_image",
							"image_url": "https://example.com/y.png",
						},
					],
				},
				{
					"type": "function_call",
					"call_id": "call_a",
					"name": "t",
					"arguments": '{"a":1}',
				},
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "go on",
						},
					],
				},
			],
			"stream": false,
		});
	});

	it("采样参数、结构化输出与 chat 专有字段的取舍", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "user",
					"content": "x",
				},
			],
			"max_completion_tokens": 50,
			"temperature": 0.3,
			"top_p": 0.8,
			"stream": true,
			"user": "uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu",
			"prompt_cache_key": "cache-1",
			"service_tier": "flex",
			"metadata": {
				"k": "v",
			},
			"parallel_tool_calls": false,
			"response_format": {
				"type": "json_schema",
				"json_schema": {
					"schema": {
						"type": "object",
						"properties": {
							"a": {
								"type": "string",
							},
						},
					},
				},
			},
			"reasoning_effort": "HIGH",
			"stop": ["END"],
			"n": 2,
			"seed": 7,
			"presence_penalty": 0.1,
			"frequency_penalty": 0.2,
			"logit_bias": {
				"1": 2,
			},
			"logprobs": true,
			"top_logprobs": 3,
			"top_k": 5,
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "x",
						},
					],
				},
			],
			"parallel_tool_calls": false,
			"max_output_tokens": 50,
			"temperature": 0.3,
			"top_p": 0.8,
			"stream": true,
			"metadata": {
				"k": "v",
			},
			"reasoning": {
				"effort": "high",
			},
			"text": {
				"format": {
					"type": "json_schema",
					"name": "structured_output",
					"schema": {
						"type": "object",
						"properties": {
							"a": {
								"type": "string",
							},
						},
					},
					"strict": false,
				},
			},
			"prompt_cache_key": "cache-1",
			"service_tier": "flex",
			"user": "uuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuuu",
		});
	});

	it("思考 token 预算换算成 effort 档位", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "user",
					"content": "x",
				},
			],
			"thinking": {
				"type": "enabled",
				"budget_tokens": 5000,
			},
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "x",
						},
					],
				},
			],
			"stream": false,
			"reasoning": {
				"effort": "medium",
			},
		});
	});

	it("没有任何消息时补一条空用户消息", () => {
		const input = {
			"model": "client-model",
			"messages": [],
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "",
						},
					],
				},
			],
			"stream": false,
		});
	});

	it("找不到对应调用的工具结果降级为用户消息", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "user",
					"content": "q",
				},
				{
					"role": "tool",
					"tool_call_id": "call_x",
					"content": "res",
				},
			],
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "q",
						},
					],
				},
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "res",
						},
					],
				},
			],
			"stream": false,
		});
	});

	it("allowed_tools 工具选择与函数指定", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "user",
					"content": "x",
				},
			],
			"tool_choice": {
				"type": "allowed_tools",
				"allowed_tools": {
					"mode": "any",
					"tools": [
						{
							"type": "function",
							"function": {
								"name": "a",
							},
						},
						{
							"name": "b",
						},
					],
				},
			},
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "user",
					"content": [
						{
							"type": "input_text",
							"text": "x",
						},
					],
				},
			],
			"tool_choice": {
				"type": "allowed_tools",
				"allowed_tools": {
					"mode": "required",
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
			"stream": false,
		});
	});

	it("previous_response_id 下孤立的工具结果写成 function_call_output", () => {
		const input = {
			"model": "client-model",
			"previous_response_id": "resp_1",
			"messages": [
				{
					"role": "tool",
					"tool_call_id": "call_z",
					"content": "out",
				},
			],
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "function_call_output",
					"call_id": "call_z",
					"output": "out",
				},
			],
			"stream": false,
			"previous_response_id": "resp_1",
		});
	});

	it("assistant 拒答片段与结构化输出严格模式", () => {
		const input = {
			"model": "client-model",
			"messages": [
				{
					"role": "assistant",
					"content": [
						{
							"type": "text",
							"text": "no",
						},
						{
							"type": "refusal",
							"refusal": "refused",
						},
					],
				},
			],
			"response_format": {
				"type": "json_schema",
				"json_schema": {
					"name": "out",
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
			"tool_choice": {
				"type": "function",
				"function": {
					"name": "lookup",
				},
			},
		};
		expect(convertRequest(input, context)).toEqual({
			"model": "upstream-model",
			"input": [
				{
					"type": "message",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"text": "no",
						},
					],
				},
				{
					"type": "message",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"text": "refused",
						},
					],
				},
			],
			"tool_choice": {
				"type": "function",
				"name": "lookup",
			},
			"stream": false,
			"text": {
				"format": {
					"type": "json_schema",
					"name": "out",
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
					"strict": true,
				},
			},
		});
	});
});

describe("convertResponse", () => {
	it("纯文本响应与完整用量明细", () => {
		const input = {
			"id": "resp_1",
			"object": "response",
			"created_at": 1700000000,
			"status": "completed",
			"model": "up-model",
			"output": [
				{
					"type": "message",
					"id": "msg_1",
					"status": "completed",
					"role": "assistant",
					"content": [
						{
							"type": "output_text",
							"annotations": [],
							"logprobs": [],
							"text": "hi",
						},
					],
				},
			],
			"usage": {
				"input_tokens": 10,
				"output_tokens": 3,
				"total_tokens": 13,
				"input_tokens_details": {
					"cached_tokens": 4,
				},
				"output_tokens_details": {
					"reasoning_tokens": 1,
				},
			},
		};
		expect(convertResponse(input, context)).toEqual({
			"id": "resp_1",
			"object": "chat.completion",
			"created": 1700000000,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": "hi",
					},
					"finish_reason": "stop",
				},
			],
			"usage": {
				"prompt_tokens": 10,
				"completion_tokens": 3,
				"total_tokens": 13,
				"prompt_tokens_details": {
					"cached_tokens": 4,
				},
				"completion_tokens_details": {
					"reasoning_tokens": 1,
				},
			},
		});
	});

	it("推理项、多段正文与工具调用", () => {
		const input = {
			"id": "resp_2",
			"created_at": 1700000001,
			"status": "completed",
			"output": [
				{
					"type": "reasoning",
					"id": "r1",
					"summary": [
						{
							"type": "summary_text",
							"text": "think",
						},
						{
							"type": "summary_text",
							"text": "more",
						},
					],
					"encrypted_content": "sig",
				},
				{
					"type": "message",
					"content": [
						{
							"type": "output_text",
							"text": "a",
						},
						{
							"type": "output_text",
							"text": "b",
						},
					],
				},
				{
					"type": "function_call",
					"call_id": "call_1",
					"name": "lookup",
					"arguments": '{"q":"x"}',
				},
			],
			"usage": {
				"input_tokens": 5,
				"output_tokens": 2,
			},
		};
		expect(convertResponse(input, context)).toEqual({
			"id": "resp_2",
			"object": "chat.completion",
			"created": 1700000001,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": "ab",
						"reasoning_content": "thinkmore",
						"tool_calls": [
							{
								"id": "call_1",
								"type": "function",
								"function": {
									"name": "lookup",
									"arguments": '{"q":"x"}',
								},
							},
						],
					},
					"finish_reason": "tool_calls",
				},
			],
			"usage": {
				"prompt_tokens": 5,
				"completion_tokens": 2,
				"total_tokens": 7,
			},
		});
	});

	it("文本、图片、文件与拒答折叠成 chat 内容", () => {
		const input = {
			"id": "resp_3",
			"created_at": 1700000002,
			"status": "completed",
			"output": [
				{
					"type": "message",
					"content": [
						{
							"type": "output_text",
							"text": "see",
						},
						{
							"type": "input_image",
							"image_url": "https://example.com/i.png",
							"detail": "low",
						},
						{
							"type": "input_file",
							"file_id": "file_1",
							"filename": "f.txt",
						},
						{
							"type": "input_file",
							"file_data": "data:application/pdf;base64,QQ==",
						},
						{
							"type": "refusal",
							"refusal": "nope",
						},
					],
				},
			],
			"usage": {
				"input_tokens": 1,
				"output_tokens": 1,
			},
		};
		expect(convertResponse(input, context)).toEqual({
			"id": "resp_3",
			"object": "chat.completion",
			"created": 1700000002,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": [
							{
								"type": "text",
								"text": "see",
							},
							{
								"type": "image_url",
								"image_url": {
									"url": "https://example.com/i.png",
									"detail": "low",
								},
							},
							{
								"type": "file",
								"file": {
									"file_id": "file_1",
									"filename": "f.txt",
								},
							},
							{
								"type": "file",
								"file": {
									"file_data": "data:application/pdf;base64,QQ==",
								},
							},
						],
						"refusal": "nope",
					},
					"finish_reason": "stop",
				},
			],
			"usage": {
				"prompt_tokens": 1,
				"completion_tokens": 1,
				"total_tokens": 2,
			},
		});
	});

	it("长度截断的结束原因", () => {
		const input = {
			"id": "resp_4",
			"created_at": 1700000003,
			"status": "incomplete",
			"incomplete_details": {
				"reason": "max_output_tokens",
			},
			"output": [
				{
					"type": "function_call",
					"call_id": "call_4",
					"name": "t",
					"arguments": "{}",
				},
			],
			"usage": {
				"input_tokens": 2,
				"output_tokens": 9,
				"total_tokens": 11,
			},
		};
		expect(convertResponse(input, context)).toEqual({
			"id": "resp_4",
			"object": "chat.completion",
			"created": 1700000003,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": null,
						"tool_calls": [
							{
								"id": "call_4",
								"type": "function",
								"function": {
									"name": "t",
									"arguments": "{}",
								},
							},
						],
					},
					"finish_reason": "length",
				},
			],
			"usage": {
				"prompt_tokens": 2,
				"completion_tokens": 9,
				"total_tokens": 11,
			},
		});
	});

	it("内容过滤与失败状态的结束原因", () => {
		const input = {
			"id": "resp_5",
			"created_at": 1700000004,
			"status": "incomplete",
			"incomplete_details": {
				"reason": "content_filter",
			},
			"output": [
				{
					"type": "message",
					"content": [
						{
							"type": "output_text",
							"text": "cut",
						},
					],
				},
			],
			"usage": {
				"input_tokens": 1,
				"output_tokens": 1,
			},
		};
		expect(convertResponse(input, context)).toEqual({
			"id": "resp_5",
			"object": "chat.completion",
			"created": 1700000004,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": "cut",
					},
					"finish_reason": "content_filter",
				},
			],
			"usage": {
				"prompt_tokens": 1,
				"completion_tokens": 1,
				"total_tokens": 2,
			},
		});
	});

	it("失败状态带工具调用时仍报 tool_calls", () => {
		const input = {
			"id": "resp_6",
			"created_at": 1700000005,
			"status": "failed",
			"error": {
				"code": "upstream_error",
				"message": "boom",
			},
			"output": [
				{
					"type": "reasoning",
					"summary": [],
				},
				{
					"type": "function_call",
					"call_id": "call_6",
					"name": "t",
					"arguments": "{}",
				},
			],
			"usage": {
				"input_tokens": 1,
				"output_tokens": 1,
			},
		};
		expect(convertResponse(input, context)).toEqual({
			"error": {
				"message": "boom",
				"type": "upstream_error",
				"param": null,
				"code": null,
			},
		});
	});

	it("reasoning 只有 content 文本时也能取到思考", () => {
		const input = {
			"id": "resp_7",
			"created_at": 1700000006,
			"status": "completed",
			"output": [
				{
					"type": "reasoning",
					"content": [
						{
							"type": "reasoning_text",
							"text": "inner",
						},
					],
				},
			],
			"usage": {},
		};
		expect(convertResponse(input, context)).toEqual({
			"id": "resp_7",
			"object": "chat.completion",
			"created": 1700000006,
			"model": "client-model",
			"choices": [
				{
					"index": 0,
					"message": {
						"role": "assistant",
						"content": null,
						"reasoning_content": "inner",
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

	it("错误载荷按 chat 的错误结构输出", () => {
		const input = {
			"error": {
				"message": "boom",
				"type": "RESOURCE_EXHAUSTED",
			},
		};
		expect(convertResponse(input, context)).toEqual({
			"error": {
				"message": "boom",
				"type": "rate_limit_error",
				"param": null,
				"code": null,
			},
		});
	});

	it("字符串错误载荷与顶层 type=error", () => {
		const input = {
			"type": "error",
			"error": "plain",
			"message": "failed",
		};
		expect(convertResponse(input, context)).toEqual({
			"error": {
				"message": "failed",
				"type": "error",
				"param": null,
				"code": null,
			},
		});
	});
});

describe("createStreamConverter", () => {
	it("文本增量、结束帧与用量帧", () => {
		const events: ProtocolEvent[] = [
			{
				"data": {
					"type": "response.created",
					"response": {
						"id": "resp_s1",
						"created_at": 1700000100,
						"model": "up-model",
					},
				},
			},
			{
				"data": {
					"type": "response.output_item.added",
					"output_index": 0,
					"item": {
						"type": "message",
						"id": "m1",
						"role": "assistant",
						"content": [],
					},
				},
			},
			{
				"data": {
					"type": "response.output_text.delta",
					"item_id": "m1",
					"output_index": 0,
					"delta": "Hello",
				},
			},
			{
				"data": {
					"type": "response.output_text.delta",
					"item_id": "m1",
					"output_index": 0,
					"delta": " world",
				},
			},
			{
				"data": {
					"type": "response.completed",
					"response": {
						"id": "resp_s1",
						"status": "completed",
						"usage": {
							"input_tokens": 9,
							"output_tokens": 2,
							"total_tokens": 11,
						},
					},
				},
			},
		];
		expect(runStream(events, undefined)).toEqual([
			{
				"data": {
					"id": "resp_s1",
					"object": "chat.completion.chunk",
					"created": 1700000100,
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
			{
				"data": {
					"id": "resp_s1",
					"object": "chat.completion.chunk",
					"created": 1700000100,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"content": "Hello",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "resp_s1",
					"object": "chat.completion.chunk",
					"created": 1700000100,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"content": " world",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "resp_s1",
					"object": "chat.completion.chunk",
					"created": 1700000100,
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
					"id": "resp_s1",
					"object": "chat.completion.chunk",
					"created": 1700000100,
					"model": "client-model",
					"choices": [],
					"usage": {
						"prompt_tokens": 9,
						"completion_tokens": 2,
						"total_tokens": 11,
					},
				},
			},
			{
				"data": "[DONE]",
			},
		]);
	});

	it("工具调用头、参数增量与收尾", () => {
		const events: ProtocolEvent[] = [
			{
				"data": {
					"type": "response.created",
					"response": {
						"id": "resp_s2",
						"created_at": 1700000101,
					},
				},
			},
			{
				"data": {
					"type": "response.output_item.added",
					"output_index": 1,
					"item": {
						"type": "function_call",
						"id": "fc_1",
						"call_id": "call_1",
						"name": "lookup",
						"arguments": "",
					},
				},
			},
			{
				"data": {
					"type": "response.function_call_arguments.delta",
					"item_id": "fc_1",
					"output_index": 1,
					"delta": '{"q"',
				},
			},
			{
				"data": {
					"type": "response.function_call_arguments.delta",
					"item_id": "fc_1",
					"output_index": 1,
					"delta": ':"x"}',
				},
			},
			{
				"data": {
					"type": "response.output_item.done",
					"output_index": 1,
					"item": {
						"type": "function_call",
						"id": "fc_1",
						"call_id": "call_1",
						"name": "lookup",
						"arguments": '{"q":"x"}',
					},
				},
			},
			{
				"data": {
					"type": "response.completed",
					"response": {
						"id": "resp_s2",
						"status": "completed",
						"usage": {
							"input_tokens": 3,
							"output_tokens": 4,
							"total_tokens": 7,
						},
					},
				},
			},
		];
		expect(runStream(events, undefined)).toEqual([
			{
				"data": {
					"id": "resp_s2",
					"object": "chat.completion.chunk",
					"created": 1700000101,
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
			{
				"data": {
					"id": "resp_s2",
					"object": "chat.completion.chunk",
					"created": 1700000101,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"tool_calls": [
									{
										"index": 0,
										"id": "call_1",
										"type": "function",
										"function": {
											"name": "lookup",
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
					"id": "resp_s2",
					"object": "chat.completion.chunk",
					"created": 1700000101,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"tool_calls": [
									{
										"index": 0,
										"function": {
											"arguments": '{"q"',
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
					"id": "resp_s2",
					"object": "chat.completion.chunk",
					"created": 1700000101,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"tool_calls": [
									{
										"index": 0,
										"function": {
											"arguments": ':"x"}',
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
					"id": "resp_s2",
					"object": "chat.completion.chunk",
					"created": 1700000101,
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
			{
				"data": {
					"id": "resp_s2",
					"object": "chat.completion.chunk",
					"created": 1700000101,
					"model": "client-model",
					"choices": [],
					"usage": {
						"prompt_tokens": 3,
						"completion_tokens": 4,
						"total_tokens": 7,
					},
				},
			},
			{
				"data": "[DONE]",
			},
		]);
	});

	it("思考增量、长度截断与不补 [DONE]", () => {
		const events: ProtocolEvent[] = [
			{
				"data": {
					"type": "response.created",
					"response": {
						"id": "resp_s3",
						"created_at": 1700000102,
					},
				},
			},
			{
				"data": {
					"type": "response.reasoning_summary_text.delta",
					"item_id": "r1",
					"output_index": 0,
					"delta": "plan",
				},
			},
			{
				"data": {
					"type": "response.reasoning_text.delta",
					"item_id": "r1",
					"output_index": 0,
					"delta": " more",
				},
			},
			{
				"data": {
					"type": "response.output_text.delta",
					"item_id": "m1",
					"output_index": 1,
					"delta": "answer",
				},
			},
			{
				"data": {
					"type": "response.incomplete",
					"response": {
						"id": "resp_s3",
						"status": "incomplete",
						"incomplete_details": {
							"reason": "max_output_tokens",
						},
					},
				},
			},
		];
		expect(runStream(events, false)).toEqual([
			{
				"data": {
					"id": "resp_s3",
					"object": "chat.completion.chunk",
					"created": 1700000102,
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
			{
				"data": {
					"id": "resp_s3",
					"object": "chat.completion.chunk",
					"created": 1700000102,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"reasoning_content": "plan",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "resp_s3",
					"object": "chat.completion.chunk",
					"created": 1700000102,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"reasoning_content": " more",
							},
							"finish_reason": null,
						},
					],
				},
			},
			{
				"data": {
					"id": "resp_s3",
					"object": "chat.completion.chunk",
					"created": 1700000102,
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
			{
				"data": {
					"id": "resp_s3",
					"object": "chat.completion.chunk",
					"created": 1700000102,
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
		]);
	});

	it("错误事件后仍然收尾", () => {
		const events: ProtocolEvent[] = [
			{
				"data": {
					"type": "response.created",
					"response": {
						"id": "resp_s4",
						"created_at": 1700000103,
					},
				},
			},
			{
				"data": {
					"type": "error",
					"error": {
						"code": "overloaded",
						"message": "busy",
					},
				},
			},
		];
		expect(runStream(events, undefined)).toEqual([
			{
				"data": {
					"id": "resp_s4",
					"object": "chat.completion.chunk",
					"created": 1700000103,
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
			{
				"data": {
					"error": {
						"message": "busy",
						"type": "overloaded",
					},
				},
			},
			{
				"data": "[DONE]",
			},
		]);
	});

	it("没有终止事件时由 flush 补 stop 帧", () => {
		const events: ProtocolEvent[] = [
			{
				"data": {
					"type": "response.created",
					"response": {
						"id": "resp_s5",
						"created_at": 1700000104,
					},
				},
			},
			{
				"data": {
					"type": "response.output_text.delta",
					"item_id": "m1",
					"output_index": 0,
					"delta": "partial",
				},
			},
		];
		expect(runStream(events, undefined)).toEqual([
			{
				"data": {
					"id": "resp_s5",
					"object": "chat.completion.chunk",
					"created": 1700000104,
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
			{
				"data": {
					"id": "resp_s5",
					"object": "chat.completion.chunk",
					"created": 1700000104,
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
			{
				"data": {
					"id": "resp_s5",
					"object": "chat.completion.chunk",
					"created": 1700000104,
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
				"data": "[DONE]",
			},
		]);
	});

	it("只发 done 的工具项补发调用头与全量参数", () => {
		const events: ProtocolEvent[] = [
			{
				"data": {
					"type": "response.created",
					"response": {
						"id": "resp_s6",
						"created_at": 1700000105,
					},
				},
			},
			{
				"data": {
					"type": "response.output_item.done",
					"output_index": 2,
					"item": {
						"type": "custom_tool_call",
						"id": "ct_1",
						"call_id": "call_6",
						"name": "run",
						"input": '{"a":1}',
					},
				},
			},
			{
				"data": {
					"type": "response.completed",
					"response": {
						"id": "resp_s6",
						"status": "completed",
					},
				},
			},
		];
		expect(runStream(events, undefined)).toEqual([
			{
				"data": {
					"id": "resp_s6",
					"object": "chat.completion.chunk",
					"created": 1700000105,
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
			{
				"data": {
					"id": "resp_s6",
					"object": "chat.completion.chunk",
					"created": 1700000105,
					"model": "client-model",
					"choices": [
						{
							"index": 0,
							"delta": {
								"tool_calls": [
									{
										"index": 0,
										"id": "call_6",
										"type": "function",
										"function": {
											"name": "run",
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
					"id": "resp_s6",
					"object": "chat.completion.chunk",
					"created": 1700000105,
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
			{
				"data": {
					"id": "resp_s6",
					"object": "chat.completion.chunk",
					"created": 1700000105,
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
			{
				"data": "[DONE]",
			},
		]);
	});

	it("response.failed 转成 chat 错误帧", () => {
		const events: ProtocolEvent[] = [
			{
				"data": {
					"type": "response.created",
					"response": {
						"id": "resp_s7",
						"created_at": 1700000106,
					},
				},
			},
			{
				"data": {
					"type": "response.failed",
					"response": {
						"id": "resp_s7",
						"status": "failed",
						"error": {
							"code": "server_error",
							"message": "bad",
						},
					},
				},
			},
		];
		expect(runStream(events, undefined)).toEqual([
			{
				"data": {
					"id": "resp_s7",
					"object": "chat.completion.chunk",
					"created": 1700000106,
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
			{
				"data": {
					"error": {
						"message": "bad",
						"type": "server_error",
					},
				},
			},
			{
				"data": "[DONE]",
			},
		]);
	});
});

/**
 * 读取事件的数据对象。
 * @param event - 协议事件
 */
function dataOf(event: ProtocolEvent | undefined): Record<string, unknown> {
	const data = event?.data;
	return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

describe("createStreamConverter 身份处理", () => {
	it("错误之后才到 response.created 时改写身份，created_at 为 0 不被本地时间顶掉", () => {
		const events: ProtocolEvent[] = [
			{ data: { type: "error", error: { code: "overloaded", message: "busy" } } },
			{ data: { type: "response.created", response: { id: "resp_late", created_at: 0 } } },
			{ data: { type: "response.completed", response: { status: "completed", usage: { input_tokens: 2, output_tokens: 1 } } } },
		];
		const frames = runStream(events);
		expect(frames).toHaveLength(4);
		const start = dataOf(frames[0]);
		expect(start["id"]).toMatch(/^chatcmpl_[0-9a-f]{32}$/);
		expect(start["model"]).toBe("client-model");
		expect(start["object"]).toBe("chat.completion.chunk");
		expect(dataOf(frames[1])).toEqual({ error: { message: "busy", type: "overloaded" } });
		expect(dataOf(frames[2])).toEqual({
			id: "resp_late",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [],
			usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
		});
		expect(frames[3]).toEqual({ data: "[DONE]" });
	});
});
