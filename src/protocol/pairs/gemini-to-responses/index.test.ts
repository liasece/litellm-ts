/**
 * gemini → responses 转换模块的行为测试。
 *
 * 期望值由旧管线（IR 版）对同一批输入跑出来后内联，随机 ID 与时间戳已经避开，
 * 因此断言的是逐字段相等的完整响应，不依赖任何旧管线代码。
 */

import type { ProtocolEvent, TranslationContext } from "../../types";
import { createStreamConverter } from "./stream";
import { convertRequest } from "./request";
import { convertResponse } from "./response";

const CONTEXT: TranslationContext = {
	model: "gemini-2.5-pro",
	upstreamModel: "gpt-5-codex",
};

describe("convertRequest", () => {
	it("纯文本对话展开成 user/assistant 的 message 项", () => {
		const body: Record<string, unknown> = {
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
							text: "介绍一下网关",
						},
					],
				},
			],
		};
		expect(convertRequest(body, CONTEXT)).toEqual({
			model: "gpt-5-codex",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "你好",
						},
					],
				},
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "你好，有什么可以帮你？",
						},
					],
				},
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "介绍一下网关",
						},
					],
				},
			],
			stream: false,
		});
	});

	it("systemInstruction 合成 instructions，多段之间用空行分隔", () => {
		const body: Record<string, unknown> = {
			systemInstruction: {
				parts: [
					{
						text: "你是内部网关助手。",
					},
					{
						text: "回答要简短。",
					},
				],
			},
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "hi",
						},
					],
				},
			],
		};
		expect(convertRequest(body, CONTEXT)).toEqual({
			model: "gpt-5-codex",
			instructions: "你是内部网关助手。\n\n回答要简短。",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "hi",
						},
					],
				},
			],
			stream: false,
		});
	});

	it("工具定义、一次工具调用与配对的结果写成 function_call / function_call_output", () => {
		const body: Record<string, unknown> = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "北京现在天气如何？",
						},
					],
				},
				{
					role: "model",
					parts: [
						{
							functionCall: {
								id: "call_weather_1",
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
								id: "call_weather_1",
								name: "get_weather",
								response: {
									result: "晴，26 度",
								},
							},
						},
					],
				},
			],
			tools: [
				{
					functionDeclarations: [
						{
							name: "get_weather",
							description: "查询城市天气",
							parameters: {
								type: "object",
								properties: {
									city: {
										type: "string",
									},
								},
								required: ["city"],
								additionalProperties: false,
							},
						},
					],
				},
			],
			toolConfig: {
				functionCallingConfig: {
					mode: "AUTO",
				},
			},
		};
		expect(convertRequest(body, CONTEXT)).toEqual({
			model: "gpt-5-codex",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "北京现在天气如何？",
						},
					],
				},
				{
					type: "function_call",
					call_id: "call_weather_1",
					name: "get_weather",
					arguments: '{"city":"北京"}',
				},
				{
					type: "function_call_output",
					call_id: "call_weather_1",
					output: "晴，26 度",
				},
			],
			tools: [
				{
					type: "function",
					name: "get_weather",
					description: "查询城市天气",
					parameters: {
						type: "object",
						properties: {
							city: {
								type: "string",
							},
						},
						required: ["city"],
						additionalProperties: false,
					},
				},
			],
			tool_choice: "auto",
			stream: false,
		});
	});

	it("inlineData 与 fileData 分别写成 input_image 与 input_file", () => {
		const body: Record<string, unknown> = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "这张图里有什么？",
						},
						{
							inlineData: {
								mimeType: "image/png",
								data: "iVBORw0KGgo=",
							},
						},
					],
				},
				{
					role: "model",
					parts: [
						{
							text: "一只猫",
						},
					],
				},
				{
					role: "user",
					parts: [
						{
							fileData: {
								mimeType: "application/pdf",
								fileUri: "gs://bucket/spec.pdf",
							},
						},
					],
				},
			],
		};
		expect(convertRequest(body, CONTEXT)).toEqual({
			model: "gpt-5-codex",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "这张图里有什么？",
						},
						{
							type: "input_image",
							image_url: "data:image/png;base64,iVBORw0KGgo=",
						},
					],
				},
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "一只猫",
						},
					],
				},
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_file",
							file_data: "gs://bucket/spec.pdf",
						},
					],
				},
			],
			stream: false,
		});
	});

	it("思考片段写成 reasoning 项，thinkingBudget 换算成 effort 档位", () => {
		const body: Record<string, unknown> = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "为什么",
						},
					],
				},
				{
					role: "model",
					parts: [
						{
							text: "先想想",
							thought: true,
							thoughtSignature: "SIG_ABC",
						},
						{
							text: "因为如此",
						},
					],
				},
			],
			generationConfig: {
				thinkingConfig: {
					thinkingBudget: 3000,
				},
			},
		};
		expect(convertRequest(body, CONTEXT)).toEqual({
			model: "gpt-5-codex",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "为什么",
						},
					],
				},
				{
					type: "reasoning",
					summary: [
						{
							type: "summary_text",
							text: "先想想",
						},
					],
					encrypted_content: "SIG_ABC",
				},
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "因为如此",
						},
					],
				},
			],
			stream: false,
			reasoning: {
				effort: "medium",
			},
		});
	});

	it("缺省工具参数补空 schema，allowedFunctionNames 写成 allowed_tools，JSON schema 补缺省名与 strict", () => {
		const body: Record<string, unknown> = {
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "结构化输出",
						},
					],
				},
			],
			tools: [
				{
					functionDeclarations: [
						{
							name: "search",
						},
						{
							name: "fetch",
						},
					],
				},
			],
			toolConfig: {
				functionCallingConfig: {
					mode: "ANY",
					allowedFunctionNames: ["search"],
				},
			},
			generationConfig: {
				maxOutputTokens: 512,
				temperature: 0.2,
				topP: 0.8,
				responseMimeType: "application/json",
				responseSchema: {
					type: "object",
					properties: {
						title: {
							type: "string",
						},
					},
					required: ["title"],
					additionalProperties: false,
				},
			},
		};
		expect(convertRequest(body, CONTEXT)).toEqual({
			model: "gpt-5-codex",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "结构化输出",
						},
					],
				},
			],
			tools: [
				{
					type: "function",
					name: "search",
					parameters: {
						type: "object",
						properties: {},
					},
				},
				{
					type: "function",
					name: "fetch",
					parameters: {
						type: "object",
						properties: {},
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
							name: "search",
						},
					],
				},
			},
			max_output_tokens: 512,
			temperature: 0.2,
			top_p: 0.8,
			stream: false,
			text: {
				format: {
					type: "json_schema",
					name: "structured_output",
					schema: {
						type: "object",
						properties: {
							title: {
								type: "string",
							},
						},
						required: ["title"],
						additionalProperties: false,
					},
					strict: true,
				},
			},
		});
	});

	it("同名工具结果配不上调用时降级成用户消息，snake_case 配置与 thinkingLevel 一并识别", () => {
		const body: Record<string, unknown> = {
			system_instruction: "系统提示",
			contents: [
				{
					role: "user",
					parts: [
						{
							text: "hi",
						},
						{
							functionResponse: {
								id: "call_ghost",
								name: "ghost",
								response: "无处配对",
							},
						},
					],
				},
			],
			generation_config: {
				max_output_tokens: 64,
				thinking_config: {
					thinking_level: "HIGH",
				},
			},
		};
		expect(convertRequest(body, CONTEXT)).toEqual({
			model: "gpt-5-codex",
			instructions: "系统提示",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "无处配对",
						},
					],
				},
				{
					type: "message",
					role: "user",
					content: [
						{
							type: "input_text",
							text: "hi",
						},
					],
				},
			],
			max_output_tokens: 64,
			stream: false,
			reasoning: {
				effort: "high",
			},
		});
	});
});

describe("convertResponse", () => {
	it("文本回答写回 candidates，用量还原成 prompt/candidates/total 三个计数", () => {
		const body: Record<string, unknown> = {
			id: "resp_abc123",
			object: "response",
			status: "completed",
			output: [
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "网关把请求转给上游。",
						},
					],
				},
			],
			usage: {
				input_tokens: 12,
				output_tokens: 8,
				total_tokens: 20,
			},
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_abc123",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "网关把请求转给上游。",
							},
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 12,
				candidatesTokenCount: 8,
				totalTokenCount: 20,
			},
		});
	});

	it("reasoning 项写成 thought 片段并带回 thoughtSignature，思考 token 从输出里扣除", () => {
		const body: Record<string, unknown> = {
			id: "resp_think",
			status: "completed",
			output: [
				{
					type: "reasoning",
					summary: [
						{
							type: "summary_text",
							text: "先判断协议",
						},
					],
					encrypted_content: "ENC_BLOB",
				},
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "结论",
						},
					],
				},
			],
			usage: {
				input_tokens: 5,
				output_tokens: 9,
				total_tokens: 14,
				output_tokens_details: {
					reasoning_tokens: 4,
				},
				input_tokens_details: {
					cached_tokens: 2,
				},
			},
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_think",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "先判断协议",
								thought: true,
								thoughtSignature: "ENC_BLOB",
							},
							{
								text: "结论",
							},
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 5,
				candidatesTokenCount: 5,
				totalTokenCount: 14,
				cachedContentTokenCount: 2,
				thoughtsTokenCount: 4,
			},
		});
	});

	it("function_call 写成 functionCall，参数从 JSON 字符串解析成对象", () => {
		const body: Record<string, unknown> = {
			id: "resp_tool",
			status: "completed",
			output: [
				{
					type: "function_call",
					call_id: "call_1",
					name: "get_weather",
					arguments: '{"city":"北京"}',
				},
				{
					type: "function_call",
					call_id: "call_2",
					name: "noop",
					arguments: "",
				},
			],
			usage: {
				input_tokens: 1,
				output_tokens: 2,
				total_tokens: 3,
			},
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_tool",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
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
									name: "noop",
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
				promptTokenCount: 1,
				candidatesTokenCount: 2,
				totalTokenCount: 3,
			},
		});
	});

	it("data URL 图片写 inlineData，远程图片写 fileData，文件项丢弃", () => {
		const body: Record<string, unknown> = {
			id: "resp_media",
			status: "completed",
			output: [
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "图：",
						},
						{
							type: "input_image",
							image_url: "data:image/png;base64,AAAA",
						},
						{
							type: "output_text",
							text: "链接：",
						},
						{
							type: "input_image",
							image_url: {
								url: "https://example.com/cat.png",
							},
						},
						{
							type: "input_file",
							file_id: "file_1",
						},
						{
							type: "output_text",
							text: "完",
						},
					],
				},
			],
			usage: {
				input_tokens: 2,
				output_tokens: 4,
				total_tokens: 6,
			},
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_media",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "图：",
							},
							{
								inlineData: {
									mimeType: "image/png",
									data: "AAAA",
								},
							},
							{
								text: "链接：",
							},
							{
								fileData: {
									fileUri: "https://example.com/cat.png",
								},
							},
							{
								text: "完",
							},
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 2,
				candidatesTokenCount: 4,
				totalTokenCount: 6,
			},
		});
	});

	it("status=incomplete 且原因为超长时写 MAX_TOKENS", () => {
		const body: Record<string, unknown> = {
			id: "resp_trunc",
			status: "incomplete",
			incomplete_details: {
				reason: "max_output_tokens",
			},
			output: [
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "截断",
						},
					],
				},
			],
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_trunc",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "截断",
							},
						],
					},
					finishReason: "MAX_TOKENS",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 0,
				candidatesTokenCount: 0,
				totalTokenCount: 0,
			},
		});
	});

	it("status=incomplete 且原因为内容过滤时写 SAFETY", () => {
		const body: Record<string, unknown> = {
			id: "resp_filter",
			status: "incomplete",
			incomplete_details: {
				reason: "content_filter",
			},
			output: [],
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_filter",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [],
					},
					finishReason: "SAFETY",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 0,
				candidatesTokenCount: 0,
				totalTokenCount: 0,
			},
		});
	});

	it("status=failed 时写 OTHER，用量仍然保留", () => {
		const body: Record<string, unknown> = {
			id: "resp_failed",
			status: "failed",
			output: [],
			usage: {
				input_tokens: 3,
				output_tokens: 0,
				total_tokens: 3,
			},
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_failed",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [],
					},
					finishReason: "OTHER",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 3,
				candidatesTokenCount: 0,
				totalTokenCount: 3,
			},
		});
	});

	it("拒答片段与正文各自成段，不受相邻文本合并影响", () => {
		const body: Record<string, unknown> = {
			id: "resp_mix",
			status: "completed",
			output: [
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "refusal",
							refusal: "不能提供",
						},
						{
							type: "output_text",
							text: "换一种问法",
						},
					],
				},
			],
			usage: {
				prompt_tokens: 7,
				completion_tokens: 5,
				prompt_tokens_details: {
					cached_tokens: 1,
					cache_creation_tokens: 2,
				},
				completion_tokens_details: {
					reasoning_tokens: 3,
				},
			},
		};
		expect(convertResponse(body, CONTEXT)).toEqual({
			responseId: "resp_mix",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								text: "不能提供",
							},
							{
								text: "换一种问法",
							},
						],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 7,
				candidatesTokenCount: 2,
				totalTokenCount: 12,
				cachedContentTokenCount: 1,
				thoughtsTokenCount: 3,
			},
		});
	});
});

describe("createStreamConverter", () => {
	it("文本增量逐帧转发，usage 与结束帧在收尾时发出", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_1",
						model: "gpt-5-codex",
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "网关",
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "会把请求转给上游",
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 3,
							output_tokens: 4,
							total_tokens: 7,
						},
					},
				},
			},
		];
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		for (const event of events) {
			frames.push(...translator.push(event));
		}
		frames.push(...translator.flush());
		expect(frames).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "网关",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "resp_stream_1",
					modelVersion: "gemini-2.5-pro",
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
										text: "会把请求转给上游",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "resp_stream_1",
					modelVersion: "gemini-2.5-pro",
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
					responseId: "resp_stream_1",
					modelVersion: "gemini-2.5-pro",
					usageMetadata: {
						promptTokenCount: 3,
						candidatesTokenCount: 4,
						totalTokenCount: 7,
					},
				},
			},
		]);
	});

	it("工具参数增量先缓冲，工具项结束时才写出一帧 functionCall", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_2",
					},
				},
			},
			{
				data: {
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "function_call",
						call_id: "call_1",
						name: "get_weather",
						arguments: "",
					},
				},
			},
			{
				data: {
					type: "response.function_call_arguments.delta",
					output_index: 0,
					delta: '{"city"',
				},
			},
			{
				data: {
					type: "response.function_call_arguments.delta",
					output_index: 0,
					delta: ':"北京"}',
				},
			},
			{
				data: {
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "function_call",
						call_id: "call_1",
						name: "get_weather",
						arguments: '{"city":"北京"}',
					},
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
					},
				},
			},
		];
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		for (const event of events) {
			frames.push(...translator.push(event));
		}
		frames.push(...translator.flush());
		expect(frames).toEqual([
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
					responseId: "resp_stream_2",
					modelVersion: "gemini-2.5-pro",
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
					responseId: "resp_stream_2",
					modelVersion: "gemini-2.5-pro",
				},
			},
		]);
	});

	it("思考增量与正文增量按帧转发", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_3",
					},
				},
			},
			{
				data: {
					type: "response.reasoning_summary_text.delta",
					delta: "先看",
				},
			},
			{
				data: {
					type: "response.reasoning_text.delta",
					delta: "协议",
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "答案",
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
					},
				},
			},
		];
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		for (const event of events) {
			frames.push(...translator.push(event));
		}
		frames.push(...translator.flush());
		expect(frames).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "先看",
										thought: true,
									},
								],
							},
							index: 0,
						},
					],
					responseId: "resp_stream_3",
					modelVersion: "gemini-2.5-pro",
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
										text: "协议",
										thought: true,
									},
								],
							},
							index: 0,
						},
					],
					responseId: "resp_stream_3",
					modelVersion: "gemini-2.5-pro",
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
										text: "答案",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "resp_stream_3",
					modelVersion: "gemini-2.5-pro",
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
					responseId: "resp_stream_3",
					modelVersion: "gemini-2.5-pro",
				},
			},
		]);
	});

	it("上游报错立即写出 error 帧并终止后续输出", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_4",
					},
				},
			},
			{
				data: {
					type: "response.failed",
					response: {
						status: "failed",
						error: {
							code: "server_error",
							message: "上游炸了",
						},
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "错误后不应再输出",
				},
			},
		];
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		for (const event of events) {
			frames.push(...translator.push(event));
		}
		frames.push(...translator.flush());
		expect(frames).toEqual([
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

	it("incomplete 的内容过滤写 SAFETY 结束原因", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_5",
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "部分",
				},
			},
			{
				data: {
					type: "response.incomplete",
					response: {
						status: "incomplete",
						incomplete_details: {
							reason: "content_filter",
						},
					},
				},
			},
		];
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		for (const event of events) {
			frames.push(...translator.push(event));
		}
		frames.push(...translator.flush());
		expect(frames).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										text: "部分",
									},
								],
							},
							index: 0,
						},
					],
					responseId: "resp_stream_5",
					modelVersion: "gemini-2.5-pro",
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
							finishReason: "SAFETY",
							index: 0,
						},
					],
					responseId: "resp_stream_5",
					modelVersion: "gemini-2.5-pro",
				},
			},
		]);
	});

	it("只有 done 没有 added 的工具项仍然写出 functionCall", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_6",
					},
				},
			},
			{
				data: {
					type: "response.output_item.done",
					output_index: 2,
					item: {
						type: "function_call",
						call_id: "call_9",
						name: "lookup",
						arguments: '{"q":1}',
					},
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
					},
				},
			},
		];
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		for (const event of events) {
			frames.push(...translator.push(event));
		}
		frames.push(...translator.flush());
		expect(frames).toEqual([
			{
				data: {
					candidates: [
						{
							content: {
								role: "model",
								parts: [
									{
										functionCall: {
											name: "lookup",
											args: {
												q: 1,
											},
										},
									},
								],
							},
							index: 0,
						},
					],
					responseId: "resp_stream_6",
					modelVersion: "gemini-2.5-pro",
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
					responseId: "resp_stream_6",
					modelVersion: "gemini-2.5-pro",
				},
			},
		]);
	});

	it("字符串数据、未知事件和空增量都被忽略，只剩收尾帧", () => {
		const events: ProtocolEvent[] = [
			{
				data: "[DONE]",
			},
			{
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_7",
					},
				},
			},
			{
				data: {
					type: "response.in_progress",
					response: {},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "",
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
					},
				},
			},
		];
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		for (const event of events) {
			frames.push(...translator.push(event));
		}
		frames.push(...translator.flush());
		expect(frames).toEqual([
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
					responseId: "resp_stream_7",
					modelVersion: "gemini-2.5-pro",
				},
			},
		]);
	});

	it("includeDone 为 true 也不补 [DONE]，gemini 流没有这个收尾帧", () => {
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		const frames: ProtocolEvent[] = [];
		frames.push(...translator.push({ data: { type: "response.completed", response: { status: "completed" } } }));
		frames.push(...translator.flush());
		expect(frames).toHaveLength(1);
		expect(typeof frames[0]?.data).toBe("object");
		expect(frames[0]?.data).not.toBe("[DONE]");
	});
});

describe("错误终止", () => {
	it("error 事件之后 push 与 flush 都不再产生帧", () => {
		const translator = createStreamConverter(CONTEXT);
		translator.push({ data: { type: "error", error: { type: "overloaded_error", message: "busy" } } });
		expect(translator.push({ data: { type: "response.output_text.delta", delta: "x" } })).toEqual([]);
		expect(translator.flush()).toEqual([]);
	});
});
