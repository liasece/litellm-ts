/**
 * messages → gemini 直转模块的测试。
 *
 * 期望值来自旧管线的一次现跑：随机生成的调用 ID 归一化成占位符，其余字段逐字比对。
 * 这里只断言本模块的输出，不引用旧管线，这样以后再改实现形态时行为仍被锁在原来的结果上。
 * 用例覆盖消息骨架、system、工具定义与调用/结果、图片文档、思考签名、用量、结束原因，
 * 以及流式的文本增量、工具调用增量与收尾帧。
 */

import type { ProtocolEvent, TranslationContext } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** 固定模型映射：入口模型名与上游模型名故意不同，取错字段会立刻暴露。 */
const CONTEXT: TranslationContext = { model: "client-model", upstreamModel: "upstream-model" };

/** 随机生成 ID 的占位符。 */
const GENERATED_ID = "<generated>";

/**
 * 把随机生成的 ID 归一化成占位符。
 * @param value - 任意 JSON 值
 */
function normalizeIds(value: unknown): unknown {
	if (typeof value === "string") {
		return /^[a-z]+_[0-9a-f]{32}$/.test(value) ? GENERATED_ID : value;
	}
	if (Array.isArray(value)) {
		return value.map(normalizeIds);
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
 * 跑完一条上游流并收集入口协议事件。
 * @param payloads - 上游 JSON 载荷序列
 * @param includeDone - 入口是 chat 时才有意义的收尾选项
 */
function translateStream(payloads: Record<string, unknown>[], includeDone: boolean): ProtocolEvent[] {
	const translator = createStreamConverter({ ...CONTEXT, includeDone });
	const frames: ProtocolEvent[] = [];
	for (const payload of payloads) {
		frames.push(...translator.push({ data: payload }));
	}
	frames.push(...translator.flush());
	return frames;
}

describe("convertRequest", () => {
	const REQ_TEXT_INPUT = {
		model: "client-model",
		messages: [
			{
				role: "user",
				content: "你好",
			},
			{
				role: "assistant",
				content: "在的",
			},
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "再",
					},
					{
						type: "text",
						text: "来一段",
					},
				],
			},
		],
	};
	const REQ_TEXT_EXPECTED = {
		model: "upstream-model",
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
						text: "在的",
					},
				],
			},
			{
				role: "user",
				parts: [
					{
						text: "再来一段",
					},
				],
			},
		],
	};
	it("纯文本多轮对话合并相邻文本并映射角色", () => {
		const output = convertRequest(REQ_TEXT_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_TEXT_EXPECTED);
	});
	const REQ_SYSTEM_INPUT = {
		model: "client-model",
		max_tokens: 512,
		system: [
			{
				type: "text",
				text: "sys one",
			},
			{
				type: "text",
				text: "sys two",
			},
			{
				type: "text",
				text: "",
			},
		],
		messages: [
			{
				role: "user",
				content: "hi",
			},
		],
		temperature: 0.3,
		top_p: 0.9,
		top_k: 40,
		stop_sequences: ["END", "STOP"],
	};
	const REQ_SYSTEM_EXPECTED = {
		model: "upstream-model",
		systemInstruction: {
			parts: [
				{
					text: "sys one",
				},
				{
					text: "sys two",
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
		generationConfig: {
			maxOutputTokens: 512,
			temperature: 0.3,
			topP: 0.9,
			topK: 40,
			stopSequences: ["END", "STOP"],
		},
	};
	it("system 收进 systemInstruction，采样参数收进 generationConfig", () => {
		const output = convertRequest(REQ_SYSTEM_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_SYSTEM_EXPECTED);
	});
	it("非官方 Gemini 出口清除 Claude Code 计费头 system 块", () => {
		const output = convertRequest(
			{
				model: "client-model",
				system: [
					{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;" },
					{ type: "text", text: "按公司规则回答" },
				],
				messages: [{ role: "user", content: "hi" }],
			},
			CONTEXT,
		) as { systemInstruction?: { parts?: Record<string, unknown>[] } };
		expect(output.systemInstruction?.parts).toEqual([{ text: "按公司规则回答" }]);
	});
	const REQ_TOOLS_INPUT = {
		model: "client-model",
		max_tokens: 200,
		messages: [
			{
				role: "user",
				content: "查一下",
			},
			{
				role: "assistant",
				content: [
					{
						type: "text",
						text: "好的",
					},
					{
						type: "tool_use",
						id: "call_1",
						name: "lookup",
						input: {
							q: "x",
						},
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call_1",
						content: [
							{
								type: "text",
								text: '{"ok":true}',
							},
						],
					},
					{
						type: "text",
						text: "继续",
					},
				],
			},
		],
		tools: [
			{
				name: "lookup",
				description: "d",
				input_schema: {
					type: "object",
					properties: {
						q: {
							type: "string",
						},
					},
				},
			},
		],
		tool_choice: {
			type: "auto",
		},
	};
	const REQ_TOOLS_EXPECTED = {
		model: "upstream-model",
		contents: [
			{
				role: "user",
				parts: [
					{
						text: "查一下",
					},
				],
			},
			{
				role: "model",
				parts: [
					{
						text: "好的",
					},
					{
						functionCall: {
							id: "call_1",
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
							id: "call_1",
							name: "lookup",
							response: {
								ok: true,
							},
						},
					},
					{
						text: "继续",
					},
				],
			},
		],
		tools: [
			{
				functionDeclarations: [
					{
						name: "lookup",
						description: "d",
						parameters: {
							type: "object",
							properties: {
								q: {
									type: "string",
								},
							},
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
		generationConfig: {
			maxOutputTokens: 200,
		},
	};
	it("工具定义、工具调用与工具结果按调用 ID 找回函数名", () => {
		const output = convertRequest(REQ_TOOLS_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_TOOLS_EXPECTED);
	});
	const REQ_TOOL_RESULTS_INPUT = {
		model: "client-model",
		max_tokens: 200,
		messages: [
			{
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id: "call_9",
						name: "lookup",
						input: {},
					},
				],
			},
			{
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "call_unknown",
						content: "plain text",
					},
					{
						type: "tool_result",
						tool_use_id: "call_9",
						content: "boom",
						is_error: true,
					},
				],
			},
		],
		tools: [
			{
				name: "lookup",
				input_schema: {
					type: "object",
				},
			},
		],
		tool_choice: {
			type: "tool",
			name: "lookup",
		},
	};
	const REQ_TOOL_RESULTS_EXPECTED = {
		model: "upstream-model",
		contents: [
			{
				role: "model",
				parts: [
					{
						functionCall: {
							id: "call_9",
							name: "lookup",
							args: {},
						},
					},
				],
			},
			{
				role: "user",
				parts: [
					{
						text: "plain text",
					},
					{
						functionResponse: {
							id: "call_9",
							name: "lookup",
							response: {
								error: "boom",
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
						name: "lookup",
						parameters: {
							type: "object",
						},
					},
				],
			},
		],
		toolConfig: {
			functionCallingConfig: {
				mode: "ANY",
				allowedFunctionNames: ["lookup"],
			},
		},
		generationConfig: {
			maxOutputTokens: 200,
		},
	};
	it("工具结果找不到调用时退化成文本，失败结果包成 error", () => {
		const output = convertRequest(REQ_TOOL_RESULTS_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_TOOL_RESULTS_EXPECTED);
	});
	const REQ_MEDIA_INPUT = {
		model: "client-model",
		messages: [
			{
				role: "user",
				content: [
					{
						type: "image",
						source: {
							type: "base64",
							media_type: "image/jpeg",
							data: "QUJD",
						},
					},
					{
						type: "image",
						source: {
							type: "url",
							url: "https://example.com/a.png",
						},
					},
					{
						type: "image",
						source: {
							type: "file",
							file_id: "files/abc",
						},
					},
					{
						type: "document",
						source: {
							type: "base64",
							media_type: "application/pdf",
							data: "UERG",
						},
					},
					{
						type: "document",
						source: {
							type: "text",
							media_type: "text/plain",
							data: "body",
						},
						title: "note",
					},
					{
						type: "text",
						text: "看图",
					},
				],
			},
		],
		max_tokens: 64,
	};
	const REQ_MEDIA_EXPECTED = {
		model: "upstream-model",
		contents: [
			{
				role: "user",
				parts: [
					{
						inlineData: {
							mimeType: "image/jpeg",
							data: "QUJD",
						},
					},
					{
						fileData: {
							fileUri: "https://example.com/a.png",
						},
					},
					{
						fileData: {
							fileUri: "files/abc",
						},
					},
					{
						inlineData: {
							mimeType: "application/pdf",
							data: "UERG",
						},
					},
					{
						text: "note\n\nbody",
					},
					{
						text: "看图",
					},
				],
			},
		],
		generationConfig: {
			maxOutputTokens: 64,
		},
	};
	it("图片与文档按 inlineData/fileData 表达，文档标题拼进正文", () => {
		const output = convertRequest(REQ_MEDIA_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_MEDIA_EXPECTED);
	});
	const REQ_THINKING_INPUT = {
		model: "client-model",
		max_tokens: 8000,
		messages: [
			{
				role: "user",
				content: "想一想",
			},
			{
				role: "assistant",
				content: [
					{
						type: "thinking",
						thinking: "内心",
						signature: "sig-1",
					},
					{
						type: "thinking",
						thinking: "无签名",
					},
					{
						type: "redacted_thinking",
						data: "redacted-data",
					},
					{
						type: "text",
						text: "答",
					},
				],
			},
		],
		thinking: {
			type: "enabled",
			budget_tokens: 4096,
		},
	};
	const REQ_THINKING_EXPECTED = {
		model: "upstream-model",
		contents: [
			{
				role: "user",
				parts: [
					{
						text: "想一想",
					},
				],
			},
			{
				role: "model",
				parts: [
					{
						text: "内心",
						thought: true,
						thoughtSignature: "sig-1",
					},
					{
						text: "",
						thought: true,
						thoughtSignature: "redacted-data",
					},
					{
						text: "答",
					},
				],
			},
		],
		generationConfig: {
			maxOutputTokens: 8000,
			thinkingConfig: {
				thinkingBudget: 4096,
				includeThoughts: true,
			},
		},
	};
	it("带签名思考与 redacted_thinking 保留，无签名思考丢弃", () => {
		const output = convertRequest(REQ_THINKING_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_THINKING_EXPECTED);
	});
	const REQ_THINKING_OFF_INPUT = {
		model: "client-model",
		max_tokens: 1024,
		messages: [
			{
				role: "user",
				content: "hi",
			},
		],
		thinking: {
			type: "disabled",
		},
		temperature: 0.5,
	};
	const REQ_THINKING_OFF_EXPECTED = {
		model: "upstream-model",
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
		generationConfig: {
			maxOutputTokens: 1024,
			temperature: 0.5,
			thinkingConfig: {
				thinkingBudget: 0,
			},
		},
	};
	it("关闭思考只写 thinkingBudget 0", () => {
		const output = convertRequest(REQ_THINKING_OFF_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_THINKING_OFF_EXPECTED);
	});
	const REQ_FORMAT_INPUT = {
		model: "client-model",
		max_tokens: 2048,
		messages: [
			{
				role: "user",
				content: "输出 JSON",
			},
		],
		output_config: {
			effort: "high",
			format: {
				type: "json_schema",
				schema: {
					type: "object",
					properties: {
						a: {
							type: "string",
						},
					},
				},
			},
		},
		tool_choice: {
			type: "allowed_tools",
			mode: "required",
			tools: [
				{
					name: "lookup",
				},
				{
					name: "search",
				},
			],
		},
		tools: [
			{
				name: "lookup",
				input_schema: {
					type: "object",
				},
			},
			{
				name: "search",
				input_schema: {
					type: "object",
				},
			},
			{
				name: "other",
				input_schema: {
					type: "object",
				},
			},
		],
	};
	const REQ_FORMAT_EXPECTED = {
		model: "upstream-model",
		contents: [
			{
				role: "user",
				parts: [
					{
						text: "输出 JSON",
					},
				],
			},
		],
		tools: [
			{
				functionDeclarations: [
					{
						name: "lookup",
						parameters: {
							type: "object",
						},
					},
					{
						name: "search",
						parameters: {
							type: "object",
						},
					},
					{
						name: "other",
						parameters: {
							type: "object",
						},
					},
				],
			},
		],
		toolConfig: {
			functionCallingConfig: {
				mode: "ANY",
				allowedFunctionNames: ["lookup", "search"],
			},
		},
		generationConfig: {
			maxOutputTokens: 2048,
			responseMimeType: "application/json",
			responseSchema: {
				type: "object",
				properties: {
					a: {
						type: "string",
					},
				},
			},
			thinkingConfig: {
				thinkingBudget: 16384,
				includeThoughts: true,
			},
		},
	};
	it("结构化输出映射 responseMimeType/responseSchema，名单进 toolConfig", () => {
		const output = convertRequest(REQ_FORMAT_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_FORMAT_EXPECTED);
	});
	const REQ_ROLE_SYSTEM_INPUT = {
		model: "client-model",
		system: "顶部系统",
		messages: [
			{
				role: "system",
				content: "消息里的系统",
			},
			{
				role: "user",
				content: "hi",
			},
		],
	};
	const REQ_ROLE_SYSTEM_EXPECTED = {
		model: "upstream-model",
		systemInstruction: {
			parts: [
				{
					text: "顶部系统",
				},
			],
		},
		contents: [
			{
				role: "user",
				parts: [
					{
						text: "消息里的系统",
					},
					{
						text: "hi",
					},
				],
			},
		],
	};
	it("messages 里的 system 角色落到 user", () => {
		const output = convertRequest(REQ_ROLE_SYSTEM_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_ROLE_SYSTEM_EXPECTED);
	});
	const REQ_FILTER_TOOLS_INPUT = {
		model: "client-model",
		messages: [
			{
				role: "user",
				content: "查",
			},
		],
		tools: [
			{
				name: "lookup",
				input_schema: {
					type: "object",
				},
			},
			{
				name: "search",
				description: "s",
			},
		],
		tool_choice: {
			type: "allowed_tools",
			mode: "auto",
			tools: [
				{
					name: "search",
				},
			],
		},
	};
	const REQ_FILTER_TOOLS_EXPECTED = {
		model: "upstream-model",
		contents: [
			{
				role: "user",
				parts: [
					{
						text: "查",
					},
				],
			},
		],
		tools: [
			{
				functionDeclarations: [
					{
						name: "search",
						description: "s",
						parameters: {
							type: "object",
							properties: {},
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
	it("allowed_tools + auto 先过滤工具定义再退回 AUTO", () => {
		const output = convertRequest(REQ_FILTER_TOOLS_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_FILTER_TOOLS_EXPECTED);
	});
	const REQ_SEGMENTS_INPUT = {
		model: "client-model",
		max_tokens: 32,
		messages: [
			{
				role: "user",
				content: [
					{
						type: "text",
						text: "前",
					},
					{
						type: "image",
						source: {
							type: "url",
							url: "ftp://example.com/a.png",
						},
					},
					{
						type: "text",
						text: "后",
					},
				],
			},
			{
				role: "assistant",
				content: [
					{
						type: "image",
						source: {
							type: "url",
							url: "ftp://example.com/b.png",
						},
					},
				],
			},
			{
				role: "user",
				content: [],
			},
			{
				role: "user",
				content: [
					{
						type: "document",
						source: {
							type: "text",
							media_type: "text/plain",
							data: "正文",
						},
						title: "标题",
					},
				],
			},
		],
	};
	const REQ_SEGMENTS_EXPECTED = {
		model: "upstream-model",
		contents: [
			{
				role: "user",
				parts: [
					{
						text: "前",
					},
					{
						text: "后",
					},
					{
						text: "标题\n\n正文",
					},
				],
			},
		],
		generationConfig: {
			maxOutputTokens: 32,
		},
	};
	it("无法表达的媒体切断文本，空消息整条跳过", () => {
		const output = convertRequest(REQ_SEGMENTS_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(REQ_SEGMENTS_EXPECTED);
	});
});

describe("convertResponse", () => {
	const RES_TEXT_INPUT = {
		responseId: "resp-1",
		modelVersion: "gemini-2.5-pro",
		candidates: [
			{
				content: {
					role: "model",
					parts: [
						{
							text: "你好",
						},
						{
							text: "世界",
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
	};
	const RES_TEXT_EXPECTED = {
		id: "msg_resp-1",
		type: "message",
		role: "assistant",
		model: "client-model",
		content: [
			{
				type: "text",
				text: "你好世界",
			},
		],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: {
			input_tokens: 10,
			output_tokens: 5,
		},
	};
	it("纯文本合并成一块，用量去掉缓存，结束原因为 end_turn", () => {
		const output = convertResponse(RES_TEXT_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(RES_TEXT_EXPECTED);
	});
	const RES_TOOL_INPUT = {
		responseId: "resp-2",
		modelVersion: "gemini-2.5-pro",
		candidates: [
			{
				content: {
					parts: [
						{
							text: "思考中",
							thought: true,
							thoughtSignature: "sig",
						},
						{
							functionCall: {
								id: "call_1",
								name: "lookup",
								args: {
									q: "x",
								},
							},
						},
					],
				},
				finishReason: "STOP",
			},
		],
		usageMetadata: {
			promptTokenCount: 20,
			candidatesTokenCount: 8,
			thoughtsTokenCount: 4,
			totalTokenCount: 32,
			cachedContentTokenCount: 6,
		},
	};
	const RES_TOOL_EXPECTED = {
		id: "msg_resp-2",
		type: "message",
		role: "assistant",
		model: "client-model",
		content: [
			{
				type: "thinking",
				thinking: "思考中",
				signature: "sig",
			},
			{
				type: "tool_use",
				id: "call_1",
				name: "lookup",
				input: {
					q: "x",
				},
			},
		],
		stop_reason: "tool_use",
		stop_sequence: null,
		usage: {
			input_tokens: 14,
			output_tokens: 12,
			cache_read_input_tokens: 6,
		},
	};
	it("思考块与工具调用块，结束原因变成 tool_use", () => {
		const output = convertResponse(RES_TOOL_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(RES_TOOL_EXPECTED);
	});
	const RES_BLOCKED_INPUT = {
		responseId: "resp-3",
		promptFeedback: {
			blockReason: "SAFETY",
		},
		candidates: [
			{
				content: {
					parts: [
						{
							text: "部分",
						},
					],
				},
			},
		],
	};
	const RES_BLOCKED_EXPECTED = {
		id: "msg_resp-3",
		type: "message",
		role: "assistant",
		model: "client-model",
		content: [
			{
				type: "text",
				text: "部分",
			},
		],
		stop_reason: "refusal",
		stop_sequence: null,
		usage: {
			input_tokens: 0,
			output_tokens: 0,
		},
	};
	it("promptFeedback 拦截变成 refusal", () => {
		const output = convertResponse(RES_BLOCKED_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(RES_BLOCKED_EXPECTED);
	});
	const RES_MEDIA_INPUT = {
		responseId: "resp-4",
		candidates: [
			{
				content: {
					parts: [
						{
							text: "图",
						},
						{
							inlineData: {
								mimeType: "image/png",
								data: "AAA",
							},
						},
						{
							fileData: {
								mimeType: "application/pdf",
								fileUri: "gs://b/x.pdf",
							},
						},
					],
				},
				finishReason: "MAX_TOKENS",
			},
		],
		usageMetadata: {
			promptTokenCount: 3,
			candidatesTokenCount: 900,
			totalTokenCount: 903,
		},
	};
	const RES_MEDIA_EXPECTED = {
		id: "msg_resp-4",
		type: "message",
		role: "assistant",
		model: "client-model",
		content: [
			{
				type: "text",
				text: "图",
			},
			{
				type: "image",
				source: {
					type: "base64",
					media_type: "image/png",
					data: "AAA",
				},
			},
			{
				type: "document",
				source: {
					type: "url",
					url: "gs://b/x.pdf",
				},
			},
		],
		stop_reason: "max_tokens",
		stop_sequence: null,
		usage: {
			input_tokens: 3,
			output_tokens: 900,
		},
	};
	it("内联图片与文件文档还原成 source，截断结束变成 max_tokens", () => {
		const output = convertResponse(RES_MEDIA_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(RES_MEDIA_EXPECTED);
	});
	const RES_THINKING_SPLIT_INPUT = {
		responseId: "resp-5",
		candidates: [
			{
				content: {
					parts: [
						{
							text: "a",
						},
						{
							text: "",
							thought: true,
							thoughtSignature: "s",
						},
						{
							text: "b",
						},
						{
							functionResponse: {
								name: "lookup",
								response: {
									result: "ignored",
								},
							},
						},
						{
							text: "c",
						},
					],
				},
				finishReason: "OTHER",
			},
		],
	};
	const RES_THINKING_SPLIT_EXPECTED = {
		id: "msg_resp-5",
		type: "message",
		role: "assistant",
		model: "client-model",
		content: [
			{
				type: "text",
				text: "a",
			},
			{
				type: "text",
				text: "b",
			},
			{
				type: "text",
				text: "c",
			},
		],
		stop_reason: "end_turn",
		stop_sequence: null,
		usage: {
			input_tokens: 0,
			output_tokens: 0,
		},
	};
	it("空思考与 functionResponse 只切断文本，不产出内容块", () => {
		const output = convertResponse(RES_THINKING_SPLIT_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(RES_THINKING_SPLIT_EXPECTED);
	});
	const RES_ERROR_INPUT = {
		error: {
			code: 429,
			message: "quota",
			status: "RESOURCE_EXHAUSTED",
		},
	};
	const RES_ERROR_EXPECTED = {
		type: "error",
		error: {
			type: "rate_limit_error",
			message: "quota",
		},
	};
	it("错误载荷按 Anthropic 错误类型归一", () => {
		const output = convertResponse(RES_ERROR_INPUT, CONTEXT);
		expect(normalizeIds(output)).toEqual(RES_ERROR_EXPECTED);
	});
});

describe("createStreamConverter", () => {
	const STREAM_TEXT_EVENTS = [
		{
			responseId: "resp-1",
			modelVersion: "gemini-2.5-pro",
			candidates: [
				{
					content: {
						parts: [
							{
								text: "你",
							},
						],
					},
					index: 0,
				},
			],
		},
		{
			candidates: [
				{
					content: {
						parts: [
							{
								text: "好",
							},
						],
					},
					index: 0,
				},
			],
		},
		{
			candidates: [
				{
					content: {
						parts: [],
					},
					finishReason: "STOP",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 7,
				candidatesTokenCount: 3,
				totalTokenCount: 10,
			},
		},
	];
	const STREAM_TEXT_EXPECTED = [
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "resp-1",
					type: "message",
					role: "assistant",
					model: "client-model",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 0,
						output_tokens: 0,
					},
				},
			},
		},
		{
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "text",
					text: "",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "text_delta",
					text: "你",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "text_delta",
					text: "好",
				},
			},
		},
		{
			event: "content_block_stop",
			data: {
				type: "content_block_stop",
				index: 0,
			},
		},
		{
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: {
					stop_reason: "end_turn",
					stop_sequence: null,
				},
				usage: {
					input_tokens: 7,
					output_tokens: 3,
				},
			},
		},
		{
			event: "message_stop",
			data: {
				type: "message_stop",
			},
		},
	];
	it("文本增量与结束帧：start、文本块、收尾 message_delta", () => {
		const frames = translateStream(STREAM_TEXT_EVENTS, true);
		expect(normalizeIds(frames)).toEqual(STREAM_TEXT_EXPECTED);
	});
	const STREAM_TOOL_EVENTS = [
		{
			responseId: "resp-2",
			candidates: [
				{
					content: {
						parts: [
							{
								functionCall: {
									id: "call_1",
									name: "lookup",
									args: {
										q: "x",
									},
								},
							},
						],
					},
					index: 0,
				},
			],
		},
		{
			candidates: [
				{
					content: {
						parts: [
							{
								functionCall: {
									name: "search",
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
				promptTokenCount: 5,
				candidatesTokenCount: 2,
				totalTokenCount: 7,
			},
		},
	];
	const STREAM_TOOL_EXPECTED = [
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "resp-2",
					type: "message",
					role: "assistant",
					model: "client-model",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 0,
						output_tokens: 0,
					},
				},
			},
		},
		{
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "tool_use",
					id: "call_1",
					name: "lookup",
					input: {},
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "input_json_delta",
					partial_json: '{"q":"x"}',
				},
			},
		},
		{
			event: "content_block_stop",
			data: {
				type: "content_block_stop",
				index: 0,
			},
		},
		{
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: 1,
				content_block: {
					type: "tool_use",
					id: "<generated>",
					name: "search",
					input: {},
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 1,
				delta: {
					type: "input_json_delta",
					partial_json: "{}",
				},
			},
		},
		{
			event: "content_block_stop",
			data: {
				type: "content_block_stop",
				index: 1,
			},
		},
		{
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: {
					stop_reason: "tool_use",
					stop_sequence: null,
				},
				usage: {
					input_tokens: 5,
					output_tokens: 2,
				},
			},
		},
		{
			event: "message_stop",
			data: {
				type: "message_stop",
			},
		},
	];
	it("工具调用整块到达：建块、参数一次下发、立刻关块", () => {
		const frames = translateStream(STREAM_TOOL_EVENTS, true);
		expect(normalizeIds(frames)).toEqual(STREAM_TOOL_EXPECTED);
	});
	const STREAM_THINKING_EVENTS = [
		{
			responseId: "resp-3",
			candidates: [
				{
					content: {
						parts: [
							{
								text: "想了",
								thought: true,
							},
							{
								text: "想",
								thought: true,
								thoughtSignature: "sig",
							},
						],
					},
					index: 0,
				},
			],
		},
		{
			candidates: [
				{
					content: {
						parts: [
							{
								text: "答",
							},
						],
					},
					finishReason: "MAX_TOKENS",
					index: 0,
				},
			],
			usageMetadata: {
				promptTokenCount: 4,
				candidatesTokenCount: 3,
				thoughtsTokenCount: 2,
				totalTokenCount: 9,
			},
		},
	];
	const STREAM_THINKING_EXPECTED = [
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "resp-3",
					type: "message",
					role: "assistant",
					model: "client-model",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 0,
						output_tokens: 0,
					},
				},
			},
		},
		{
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "thinking",
					thinking: "",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "thinking_delta",
					thinking: "想了",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "thinking_delta",
					thinking: "想",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "signature_delta",
					signature: "sig",
				},
			},
		},
		{
			event: "content_block_stop",
			data: {
				type: "content_block_stop",
				index: 0,
			},
		},
		{
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: 1,
				content_block: {
					type: "text",
					text: "",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 1,
				delta: {
					type: "text_delta",
					text: "答",
				},
			},
		},
		{
			event: "content_block_stop",
			data: {
				type: "content_block_stop",
				index: 1,
			},
		},
		{
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: {
					stop_reason: "max_tokens",
					stop_sequence: null,
				},
				usage: {
					input_tokens: 4,
					output_tokens: 5,
				},
			},
		},
		{
			event: "message_stop",
			data: {
				type: "message_stop",
			},
		},
	];
	it("思考正文与签名的增量，思考块关闭后开文本块", () => {
		const frames = translateStream(STREAM_THINKING_EVENTS, true);
		expect(normalizeIds(frames)).toEqual(STREAM_THINKING_EXPECTED);
	});
	const STREAM_ERROR_EVENTS = [
		{
			responseId: "resp-4",
			candidates: [
				{
					content: {
						parts: [
							{
								text: "半",
							},
						],
					},
					index: 0,
				},
			],
		},
		{
			error: {
				code: 503,
				message: "overloaded",
				status: "UNAVAILABLE",
			},
		},
	];
	const STREAM_ERROR_EXPECTED = [
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "resp-4",
					type: "message",
					role: "assistant",
					model: "client-model",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 0,
						output_tokens: 0,
					},
				},
			},
		},
		{
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "text",
					text: "",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "text_delta",
					text: "半",
				},
			},
		},
		{
			event: "content_block_stop",
			data: {
				type: "content_block_stop",
				index: 0,
			},
		},
		{
			event: "error",
			data: {
				type: "error",
				error: {
					type: "UNAVAILABLE",
					message: "overloaded",
				},
			},
		},
	];
	it("中途错误转成 error 事件并终止后续输出", () => {
		const frames = translateStream(STREAM_ERROR_EVENTS, true);
		expect(normalizeIds(frames)).toEqual(STREAM_ERROR_EXPECTED);
	});
	const STREAM_DONE_EVENTS = [
		{
			responseId: "resp-6",
			candidates: [
				{
					content: {
						parts: [
							{
								text: "尾",
							},
						],
					},
					finishReason: "SAFETY",
					index: 0,
				},
			],
		},
	];
	const STREAM_DONE_EXPECTED = [
		{
			event: "message_start",
			data: {
				type: "message_start",
				message: {
					id: "resp-6",
					type: "message",
					role: "assistant",
					model: "client-model",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: {
						input_tokens: 0,
						output_tokens: 0,
					},
				},
			},
		},
		{
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: 0,
				content_block: {
					type: "text",
					text: "",
				},
			},
		},
		{
			event: "content_block_delta",
			data: {
				type: "content_block_delta",
				index: 0,
				delta: {
					type: "text_delta",
					text: "尾",
				},
			},
		},
		{
			event: "content_block_stop",
			data: {
				type: "content_block_stop",
				index: 0,
			},
		},
		{
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: {
					stop_reason: "refusal",
					stop_sequence: null,
				},
				usage: {
					output_tokens: 0,
				},
			},
		},
		{
			event: "message_stop",
			data: {
				type: "message_stop",
			},
		},
	];
	it("安全拦截结束且没有用量时收尾只写 output_tokens 0", () => {
		const frames = translateStream(STREAM_DONE_EVENTS, true);
		expect(normalizeIds(frames)).toEqual(STREAM_DONE_EXPECTED);
	});
	it("messages 入口不补 [DONE]，非 JSON 事件直接忽略", () => {
		const frames = translateStream(STREAM_DONE_EVENTS, true);
		expect(frames.some((frame) => frame.data === "[DONE]")).toBe(false);
		const translator = createStreamConverter({ ...CONTEXT, includeDone: true });
		expect(translator.push({ data: "[DONE]" })).toEqual([]);
	});
});
