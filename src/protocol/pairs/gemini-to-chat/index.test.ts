/**
 * Gemini → chat 这一对转换的行为测试。
 *
 * 期望值来自旧管线对同一输入的现跑结果（随机 ID 在用例里显式给定，时间戳不参与 Gemini 输出），
 * 测试只 import 新模块，用来守住两种实现之间不能出现的可观察差异。
 */

import { geminiToChat } from "./index";

import type { ProtocolEvent } from "../../types";

const CONTEXT = { model: "client-model", upstreamModel: "upstream-model" };

/**
 * 跑完一整条 chat SSE 事件序列，返回 Gemini 侧的全部事件。
 * @param events - chat 事件
 * @param includeDone - 入口协议是否需要在结尾补 [DONE]
 */
function runStream(events: ProtocolEvent[], includeDone?: boolean): ProtocolEvent[] {
	const translator = geminiToChat.stream({ model: CONTEXT.model, upstreamModel: CONTEXT.upstreamModel, includeDone: includeDone });
	const output: ProtocolEvent[] = [];
	for (const event of events) {
		output.push(...translator.push(event));
	}
	output.push(...translator.flush());
	return output;
}

describe("request: Gemini → chat", () => {
	it("纯文本多轮对话按 role 合并后落成 chat 消息", () => {
		const request = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "你好",
						},
					],
				},
				{
					role: "model",
					parts: [
						{
							text: "你好，有什么可以帮你？",
						},
					],
				},
				{
					role: "user",
					parts: [
						{
							text: "介绍一下你自己",
						},
					],
				},
			],
		};

		expect(geminiToChat.request(request, CONTEXT)).toEqual({
			model: "upstream-model",
			messages: [
				{
					role: "user",
					content: "你好",
				},
				{
					role: "assistant",
					content: "你好，有什么可以帮你？",
				},
				{
					role: "user",
					content: "介绍一下你自己",
				},
			],
			stream: false,
		});
	});

	it("systemInstruction 的 parts 压成一条 system 消息，相邻同角色 content 合并", () => {
		const request = {
			systemInstruction: {
				parts: [
					{
						text: "你是一个严谨的助手",
					},
					{
						text: "，回答要简洁",
					},
				],
			},
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "第一条",
						},
					],
				},
				{
					role: "user",
					parts: [
						{
							text: "第二条",
						},
					],
				},
			],
		};

		expect(geminiToChat.request(request, CONTEXT)).toEqual({
			model: "upstream-model",
			messages: [
				{
					role: "system",
					content: "你是一个严谨的助手，回答要简洁",
				},
				{
					role: "user",
					content: "第一条第二条",
				},
			],
			stream: false,
		});
	});

	it("工具定义、一次带签名的工具调用与工具结果", () => {
		const request = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "北京今天天气怎么样",
						},
					],
				},
				{
					role: "model",
					parts: [
						{
							thoughtSignature: "sig-abc",
							functionCall: {
								id: "call_1",
								name: "get_weather",
								args: {
									city: "北京",
								},
							},
						},
					],
				},
				{
					role: "user",
					parts: [
						{
							functionResponse: {
								id: "call_1",
								name: "get_weather",
								response: {
									result: "晴，25 度",
								},
							},
						},
					],
				},
				{
					role: "model",
					parts: [
						{
							text: "北京晴，25 度",
						},
					],
				},
			],
			tools: [
				{
					functionDeclarations: [
						{
							name: "get_weather",
							description: "查询指定城市的天气",
							parameters: {
								type: "object",
								properties: {
									city: {
										type: "string",
									},
								},
								required: ["city"],
							},
						},
					],
				},
			],
			toolConfig: {
				functionCallingConfig: {
					mode: "ANY",
					allowedFunctionNames: ["get_weather"],
				},
			},
		};

		expect(geminiToChat.request(request, CONTEXT)).toEqual({
			model: "upstream-model",
			messages: [
				{
					role: "user",
					content: "北京今天天气怎么样",
				},
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: "call_1__thought__sig-abc",
							type: "function",
							function: {
								name: "get_weather",
								arguments: '{"city":"北京"}',
							},
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_1",
					content: "晴，25 度",
				},
				{
					role: "assistant",
					content: "北京晴，25 度",
				},
			],
			tools: [
				{
					type: "function",
					function: {
						name: "get_weather",
						description: "查询指定城市的天气",
						parameters: {
							type: "object",
							properties: {
								city: {
									type: "string",
								},
							},
							required: ["city"],
						},
					},
				},
			],
			tool_choice: {
				type: "allowed_tools",
				allowed_tools: {
					mode: "required",
					tools: [
						{
							type: "function",
							function: {
								name: "get_weather",
							},
						},
					],
				},
			},
			stream: false,
		});
	});

	it("inlineData 与 fileData 落成 chat 的图片与文件块", () => {
		const request = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "看一下这两份材料",
						},
						{
							inlineData: {
								mimeType: "image/png",
								data: "iVBORw0KGgo=",
							},
						},
						{
							fileData: {
								mimeType: "application/pdf",
								fileUri: "https://example.com/doc.pdf",
							},
						},
					],
				},
			],
		};

		expect(geminiToChat.request(request, CONTEXT)).toEqual({
			model: "upstream-model",
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "看一下这两份材料",
						},
						{
							type: "image_url",
							image_url: {
								url: "data:image/png;base64,iVBORw0KGgo=",
							},
						},
						{
							type: "file",
							file: {
								file_data: "https://example.com/doc.pdf",
							},
						},
					],
				},
			],
			stream: false,
		});
	});

	it("thought 分片折成 reasoning_content，thinkingLevel 与采样字段", () => {
		const request = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "算一下 2 加 2",
						},
					],
				},
				{
					role: "model",
					parts: [
						{
							text: "先列算式",
							thought: true,
						},
						{
							text: "再求和",
							thought: true,
							thoughtSignature: "sig-think",
						},
						{
							text: "答案是 4",
						},
					],
				},
			],
			generationConfig: {
				maxOutputTokens: 256,
				temperature: 0.4,
				topP: 0.8,
				topK: 40,
				candidateCount: 3,
				seed: 7,
				presencePenalty: 0.1,
				frequencyPenalty: 0.2,
				stopSequences: ["END"],
				responseMimeType: "application/json",
				responseSchema: {
					type: "object",
					properties: {
						answer: {
							type: "number",
						},
					},
				},
				thinkingConfig: {
					thinkingLevel: "HIGH",
					includeThoughts: true,
				},
			},
		};

		expect(geminiToChat.request(request, CONTEXT)).toEqual({
			model: "upstream-model",
			messages: [
				{
					role: "user",
					content: "算一下 2 加 2",
				},
				{
					role: "assistant",
					content: "答案是 4",
					reasoning_content: "先列算式\n再求和",
				},
			],
			max_tokens: 256,
			temperature: 0.4,
			top_p: 0.8,
			stop: ["END"],
			stream: false,
			response_format: {
				type: "json_schema",
				json_schema: {
					name: "structured_output",
					schema: {
						type: "object",
						properties: {
							answer: {
								type: "number",
							},
						},
					},
				},
			},
			seed: 7,
			presence_penalty: 0.1,
			frequency_penalty: 0.2,
			reasoning_effort: "high",
		});
	});

	it("functionResponse 按工具名反查调用 ID，未匹配的结果降级成 user 文本", () => {
		const request = {
			contents: [
				{
					role: "model",
					parts: [
						{
							functionCall: {
								id: "call_x",
								name: "lookup",
								args: {
									q: "x",
								},
							},
						},
					],
				},
				{
					role: "user",
					parts: [
						{
							functionResponse: {
								name: "lookup",
								response: "命中了",
							},
						},
						{
							text: "继续",
						},
					],
				},
				{
					role: "user",
					parts: [
						{
							functionResponse: {
								id: "call_missing",
								name: "other",
								response: {
									error: "没有这个调用",
								},
							},
						},
					],
				},
			],
		};

		expect(geminiToChat.request(request, CONTEXT)).toEqual({
			model: "upstream-model",
			messages: [
				{
					role: "assistant",
					content: null,
					tool_calls: [
						{
							id: "call_x",
							type: "function",
							function: {
								name: "lookup",
								arguments: '{"q":"x"}',
							},
						},
					],
				},
				{
					role: "tool",
					tool_call_id: "call_x",
					content: "命中了",
				},
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "没有这个调用",
						},
						{
							type: "text",
							text: "继续",
						},
					],
				},
			],
			stream: false,
		});
	});

	it("thinkingBudget 为 0 时按档位表落到 minimal", () => {
		const request = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "你好",
						},
					],
				},
			],
			generationConfig: {
				thinkingConfig: {
					thinkingBudget: 0,
				},
			},
		};

		expect(geminiToChat.request(request, CONTEXT)).toEqual({
			model: "upstream-model",
			messages: [
				{
					role: "user",
					content: "你好",
				},
			],
			stream: false,
			reasoning_effort: "minimal",
		});
	});
});

describe("response: chat → Gemini", () => {
	it("纯文本响应与用量", () => {
		const response = {
			id: "chatcmpl-1",
			object: "chat.completion",
			created: 1700000000,
			model: "upstream-model",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: "你好，我是模型",
					},
					finish_reason: "stop",
				},
			],
			usage: {
				prompt_tokens: 10,
				completion_tokens: 5,
				total_tokens: 15,
			},
		};

		expect(geminiToChat.response(response, CONTEXT)).toEqual({
			responseId: "chatcmpl-1",
			modelVersion: "client-model",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "你好，我是模型",
							},
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 10,
				candidatesTokenCount: 5,
				totalTokenCount: 15,
			},
		});
	});

	it("工具调用回填 thoughtSignature，坏参数退化成空对象", () => {
		const response = {
			id: "chatcmpl-2",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: null,
						reasoning_content: "先查一下天气",
						tool_calls: [
							{
								id: "call_1__thought__sig-9",
								type: "function",
								function: {
									name: "get_weather",
									arguments: '{"city":"北京"}',
								},
							},
							{
								id: "call_2",
								type: "function",
								function: {
									name: "broken",
									arguments: "not-json",
								},
							},
						],
					},
					finish_reason: "tool_calls",
				},
			],
			usage: {
				prompt_tokens: 7,
				completion_tokens: 9,
				total_tokens: 16,
				completion_tokens_details: {
					reasoning_tokens: 4,
				},
			},
		};

		expect(geminiToChat.response(response, CONTEXT)).toEqual({
			responseId: "chatcmpl-2",
			modelVersion: "client-model",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "先查一下天气",
								thought: true,
							},
							{
								thoughtSignature: "sig-9",
								functionCall: {
									id: "call_1",
									name: "get_weather",
									args: {
										city: "北京",
									},
								},
							},
							{
								functionCall: {
									id: "call_2",
									name: "broken",
									args: {},
								},
							},
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 7,
				candidatesTokenCount: 5,
				totalTokenCount: 16,
				thoughtsTokenCount: 4,
			},
		});
	});

	it("思考分片、拒答、图片与结束原因 length", () => {
		const response = {
			id: "chatcmpl-3",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: [
							{
								type: "text",
								text: "前半",
							},
							{
								type: "text",
								text: "后半",
							},
							{
								type: "refusal",
								refusal: "这部分不回答",
							},
							{
								type: "image_url",
								image_url: {
									url: "data:image/png;base64,iVBORw0KGgo=",
								},
							},
							{
								type: "file",
								file: {
									file_id: "file-1",
								},
							},
						],
						thinking_blocks: [
							{
								thinking: "思考一",
							},
							{
								text: "思考二",
							},
							{
								thinking: "思考一",
							},
						],
					},
					finish_reason: "length",
				},
			],
			usage: {
				prompt_tokens: 1,
				completion_tokens: 2,
				total_tokens: 3,
				prompt_tokens_details: {
					cached_tokens: 1,
				},
			},
		};

		expect(geminiToChat.response(response, CONTEXT)).toEqual({
			responseId: "chatcmpl-3",
			modelVersion: "client-model",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "思考一",
								thought: true,
							},
							{
								text: "思考二",
								thought: true,
							},
							{
								text: "前半后半",
							},
							{
								text: "这部分不回答",
							},
							{
								inlineData: {
									mimeType: "image/png",
									data: "iVBORw0KGgo=",
								},
							},
						],
					},
					finishReason: "MAX_TOKENS",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 1,
				candidatesTokenCount: 2,
				totalTokenCount: 3,
				cachedContentTokenCount: 1,
			},
		});
	});

	it("错误载荷按 chat 风格回给 Gemini 入口，并把 Google 状态码归一", () => {
		const response = {
			error: {
				message: "余额不足",
				type: "RESOURCE_EXHAUSTED",
			},
		};

		expect(geminiToChat.response(response, CONTEXT)).toEqual({
			error: {
				message: "余额不足",
				type: "rate_limit_error",
				param: null,
				code: null,
			},
		});
	});

	it("远程图片与 data URL 图片保留，文件引用丢弃，content_filter 落成 SAFETY", () => {
		const response = {
			id: "chatcmpl-4",
			choices: [
				{
					index: 0,
					message: {
						role: "assistant",
						content: [
							{
								type: "image_url",
								image_url: {
									url: "https://example.com/a.png",
									detail: "high",
								},
							},
							{
								type: "image",
								image_url: "data:image/webp;base64,UklGRg==",
							},
							{
								type: "file",
								file: {
									file_data: "data:application/pdf;base64,JVBERi0=",
								},
							},
						],
					},
					finish_reason: "content_filter",
				},
			],
			usage: {
				prompt_tokens: 2,
				completion_tokens: 1,
				total_tokens: 3,
			},
		};

		expect(geminiToChat.response(response, CONTEXT)).toEqual({
			responseId: "chatcmpl-4",
			modelVersion: "client-model",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								fileData: {
									fileUri: "https://example.com/a.png",
								},
							},
							{
								inlineData: {
									mimeType: "image/webp",
									data: "UklGRg==",
								},
							},
						],
					},
					finishReason: "SAFETY",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 2,
				candidatesTokenCount: 1,
				totalTokenCount: 3,
			},
		});
	});
});

describe("stream: chat → Gemini", () => {
	it("正文增量、思考增量、结束帧与用量收尾", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					id: "chatcmpl-s1",
					object: "chat.completion.chunk",
					created: 1700000000,
					model: "upstream-model",
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								content: "",
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s1",
					choices: [
						{
							index: 0,
							delta: {
								content: "你",
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s1",
					choices: [
						{
							index: 0,
							delta: {
								reasoning_content: "先想想",
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s1",
					choices: [
						{
							index: 0,
							delta: {
								content: "好",
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s1",
					choices: [
						{
							index: 0,
							delta: {},
							finish_reason: "stop",
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s1",
					choices: [],
					usage: {
						prompt_tokens: 3,
						completion_tokens: 4,
						total_tokens: 7,
					},
				},
			},
			{
				data: "[DONE]",
			},
		];

		expect(runStream(events, false)).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "你",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "chatcmpl-s1",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "先想想",
										thought: true,
									},
								],
							},
							index: 0,
						},
					],
					responseId: "chatcmpl-s1",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "好",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "chatcmpl-s1",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [],
							},
							finishReason: "STOP",
							index: 0,
						},
					],
					responseId: "chatcmpl-s1",
					modelVersion: "client-model",
					usageMetadata: {
						promptTokenCount: 3,
						candidatesTokenCount: 4,
						totalTokenCount: 7,
					},
				},
			},
		]);
	});

	it("工具调用参数分片先缓冲，结束原因到达时一次吐出 functionCall", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					id: "chatcmpl-s2",
					choices: [
						{
							index: 0,
							delta: {
								role: "assistant",
								content: null,
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s2",
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: 0,
										id: "call_1__thought__sig",
										type: "function",
										function: {
											name: "get_weather",
											arguments: "",
										},
									},
								],
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s2",
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: 0,
										function: {
											arguments: '{"city":',
										},
									},
								],
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s2",
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{
										index: 0,
										function: {
											arguments: '"北京"}',
										},
									},
								],
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s2",
					choices: [
						{
							index: 0,
							delta: {},
							finish_reason: "tool_calls",
						},
					],
				},
			},
			{
				data: {
					id: "chatcmpl-s2",
					choices: [],
					usage: {
						prompt_tokens: 5,
						completion_tokens: 6,
						total_tokens: 11,
						completion_tokens_details: {
							reasoning_tokens: 2,
						},
					},
				},
			},
		];

		expect(runStream(events, false)).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										functionCall: {
											name: "get_weather",
											args: {
												city: "北京",
											},
										},
									},
								],
							},
							index: 0,
						},
					],
					responseId: "chatcmpl-s2",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [],
							},
							finishReason: "STOP",
							index: 0,
						},
					],
					responseId: "chatcmpl-s2",
					modelVersion: "client-model",
					usageMetadata: {
						promptTokenCount: 5,
						candidatesTokenCount: 4,
						totalTokenCount: 11,
						thoughtsTokenCount: 2,
					},
				},
			},
		]);
	});

	it("上游错误帧转成 Gemini 错误事件并终止", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					id: "chatcmpl-s3",
					choices: [
						{
							index: 0,
							delta: {
								content: "开头",
							},
							finish_reason: null,
						},
					],
				},
			},
			{
				data: {
					error: {
						message: "上游炸了",
						type: "server_error",
					},
				},
			},
			{
				data: {
					id: "chatcmpl-s3",
					choices: [
						{
							index: 0,
							delta: {
								content: "不会出现",
							},
							finish_reason: null,
						},
					],
				},
			},
		];

		expect(runStream(events, false)).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "开头",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "chatcmpl-s3",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					error: {
						code: 500,
						message: "上游炸了",
						status: "server_error",
					},
				},
			},
		]);
	});

	it("上游直接断流时 flush 补 STOP 结束帧", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					id: "chatcmpl-s4",
					choices: [
						{
							index: 0,
							delta: {
								content: "半句话",
							},
							finish_reason: null,
						},
					],
				},
			},
		];

		expect(runStream(events, false)).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "半句话",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "chatcmpl-s4",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [],
							},
							finishReason: "STOP",
							index: 0,
						},
					],
					responseId: "chatcmpl-s4",
					modelVersion: "client-model",
				},
			},
		]);
	});

	it("入口是 Gemini 时不补 [DONE]，includeDone 不参与", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					id: "chatcmpl-s5",
					choices: [
						{
							index: 0,
							delta: {
								content: "x",
							},
							finish_reason: "stop",
						},
					],
				},
			},
		];

		expect(runStream(events, true)).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "x",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "chatcmpl-s5",
					modelVersion: "client-model",
				},
			},
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [],
							},
							finishReason: "STOP",
							index: 0,
						},
					],
					responseId: "chatcmpl-s5",
					modelVersion: "client-model",
				},
			},
		]);
	});
});
