/**
 * chat → gemini 协议对的测试。
 *
 * 期望值全部由旧管线（translateRequest / translateResponse / createStreamTranslator）实际跑出来，
 * 只把运行时刻生成的 created 归一化为 0；其余字段逐字对照，用来守住这次重构的行为等价。
 * 测试只断言本模块的输出，不 import 旧管线。
 */
import { chatToGemini } from "./index";
import type { ProtocolEvent } from "../../types";

/** 固定模型映射；测试只关心协议字段，不关心模型解析。 */
const CONTEXT = { model: "client-model", upstreamModel: "gemini-2.5-pro" };

/**
 * 把响应里的创建时间归一化，避免测试依赖运行时刻。
 * @param value - 待归一化值
 */
function zeroCreated(value: unknown): unknown {
	const normalized: unknown = JSON.parse(JSON.stringify(value, (key: string, item: unknown) => (key === "created" ? 0 : item)));
	return normalized;
}

/** 纯文本多轮对话只保留 user 与 model 两种角色的 chat 请求体。 */
const REQUEST_PLAIN_TEXT_BODY = {
	model: "client-model",
	messages: [
		{ role: "user", content: "你好" },
		{ role: "assistant", content: "你好，我是网关助手。" },
		{ role: "user", content: "继续说" },
	],
};

/** 旧管线对 REQUEST_PLAIN_TEXT_BODY 的 Gemini 请求体。 */
const REQUEST_PLAIN_TEXT_EXPECTED = {
	model: "gemini-2.5-pro",
	contents: [
		{ role: "user", parts: [{ text: "你好" }] },
		{ role: "model", parts: [{ text: "你好，我是网关助手。" }] },
		{ role: "user", parts: [{ text: "继续说" }] },
	],
};

/** system 消息与 instructions 合成 systemInstruction，采样参数进 generationConfig的 chat 请求体。 */
const REQUEST_SYSTEM_AND_SAMPLING_BODY = {
	model: "client-model",
	instructions: "按中文回答",
	messages: [
		{ role: "system", content: "你是运维助手" },
		{ role: "developer", content: [{ type: "text", text: "输出要简洁" }] },
		{ role: "user", content: "查一下磁盘" },
	],
	max_tokens: 512,
	temperature: 0.2,
	top_p: 0.8,
	top_k: 32,
	stop: ["END"],
	seed: 42,
	presence_penalty: 0.1,
	frequency_penalty: 0.2,
	response_format: { type: "json_object" },
	reasoning_effort: "high",
};

/** 旧管线对 REQUEST_SYSTEM_AND_SAMPLING_BODY 的 Gemini 请求体。 */
const REQUEST_SYSTEM_AND_SAMPLING_EXPECTED = {
	model: "gemini-2.5-pro",
	systemInstruction: { parts: [{ text: "按中文回答" }, { text: "你是运维助手" }, { text: "输出要简洁" }] },
	contents: [{ role: "user", parts: [{ text: "查一下磁盘" }] }],
	generationConfig: {
		maxOutputTokens: 512,
		temperature: 0.2,
		topP: 0.8,
		topK: 32,
		stopSequences: ["END"],
		seed: 42,
		presencePenalty: 0.1,
		frequencyPenalty: 0.2,
		responseMimeType: "application/json",
		thinkingConfig: { thinkingBudget: 16384, includeThoughts: true },
	},
};

/** 工具定义、一次工具调用与工具结果的 chat 请求体。 */
const REQUEST_TOOLS_BODY = {
	model: "client-model",
	messages: [
		{ role: "user", content: "北京今天天气怎么样" },
		{
			role: "assistant",
			content: null,
			tool_calls: [{ id: "call_weather_1", type: "function", function: { name: "get_weather", arguments: '{"city":"北京"}' } }],
		},
		{ role: "tool", tool_call_id: "call_weather_1", content: '{"temperature":21,"summary":"晴"}' },
	],
	tools: [
		{
			type: "function",
			function: {
				name: "get_weather",
				description: "查询城市天气",
				parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"], additionalProperties: false },
			},
		},
	],
	tool_choice: { type: "function", function: { name: "get_weather" } },
};

/** 旧管线对 REQUEST_TOOLS_BODY 的 Gemini 请求体。 */
const REQUEST_TOOLS_EXPECTED = {
	model: "gemini-2.5-pro",
	contents: [
		{ role: "user", parts: [{ text: "北京今天天气怎么样" }] },
		{ role: "model", parts: [{ functionCall: { id: "call_weather_1", name: "get_weather", args: { city: "北京" } } }] },
		{
			role: "user",
			parts: [{ functionResponse: { id: "call_weather_1", name: "get_weather", response: { temperature: 21, summary: "晴" } } }],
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
						properties: { city: { type: "string" } },
						required: ["city"],
						additionalProperties: false,
					},
				},
			],
		},
	],
	toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["get_weather"] } },
};

/** 图片与文件按 Gemini 的 inlineData / fileData 表达的 chat 请求体。 */
const REQUEST_MEDIA_BODY = {
	model: "client-model",
	messages: [
		{
			role: "user",
			content: [
				{ type: "text", text: "对比这两份材料" },
				{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" } },
				{ type: "image_url", image_url: { url: "https://example.com/chart.png" } },
				{ type: "file", file: { file_data: "data:application/pdf;base64,JVBERi0=", filename: "report.pdf" } },
				{ type: "file", file: { file_id: "files/abc123", filename: "报表.pdf" } },
			],
		},
	],
};

/** 旧管线对 REQUEST_MEDIA_BODY 的 Gemini 请求体。 */
const REQUEST_MEDIA_EXPECTED = {
	model: "gemini-2.5-pro",
	contents: [
		{
			role: "user",
			parts: [
				{ text: "对比这两份材料" },
				{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
				{ fileData: { fileUri: "https://example.com/chart.png" } },
				{ inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
				{ fileData: { fileUri: "files/abc123" } },
			],
		},
	],
};

/** 历史思考不回放，allowed_tools 收窄工具声明，无主工具结果降级为文本的 chat 请求体。 */
const REQUEST_THINKING_AND_ALLOWED_TOOLS_BODY = {
	model: "client-model",
	messages: [
		{ role: "user", content: "先想再答" },
		{
			role: "assistant",
			reasoning_content: "我先分析一下",
			thinking_blocks: [{ thinking: "再看一步" }],
			content: "结论在这里",
			tool_calls: [{ id: "call_lookup_1__thought__c2ln", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }],
		},
		{ role: "tool", tool_call_id: "call_lookup_1", content: "结果 A" },
		{ role: "tool", tool_call_id: "call_unknown", content: "没有对应调用" },
	],
	tools: [
		{
			type: "function",
			function: { name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } } } },
		},
		{ type: "function", function: { name: "search" } },
	],
	tool_choice: { type: "allowed_tools", allowed_tools: { mode: "auto", tools: [{ type: "function", function: { name: "lookup" } }] } },
	response_format: {
		type: "json_schema",
		json_schema: { name: "answer", schema: { type: "object", properties: { answer: { type: "string" } } }, strict: true },
	},
};

/** 旧管线对 REQUEST_THINKING_AND_ALLOWED_TOOLS_BODY 的 Gemini 请求体。 */
const REQUEST_THINKING_AND_ALLOWED_TOOLS_EXPECTED = {
	model: "gemini-2.5-pro",
	contents: [
		{ role: "user", parts: [{ text: "先想再答" }] },
		{
			role: "model",
			parts: [
				{ text: "结论在这里" },
				{ thoughtSignature: "c2ln", functionCall: { id: "call_lookup_1", name: "lookup", args: { q: "x" } } },
			],
		},
		{
			role: "user",
			parts: [
				{ functionResponse: { id: "call_lookup_1", name: "lookup", response: { result: "结果 A" } } },
				{ text: "没有对应调用" },
			],
		},
	],
	tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object", properties: { q: { type: "string" } } } }] }],
	toolConfig: { functionCallingConfig: { mode: "AUTO" } },
	generationConfig: {
		responseMimeType: "application/json",
		responseSchema: { type: "object", properties: { answer: { type: "string" } } },
	},
};

/** 纯文本响应与用量的 Gemini 响应体。 */
const RESPONSE_TEXT_BODY = {
	responseId: "resp-text-1",
	modelVersion: "gemini-2.5-pro",
	candidates: [
		{ content: { role: "model", parts: [{ text: "磁盘使用率 62%，" }, { text: "还够用。" }] }, finishReason: "STOP", index: 0 },
	],
	usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 18, totalTokenCount: 138 },
};

/** 旧管线对 RESPONSE_TEXT_BODY 的 chat 响应体，created 已归一化。 */
const RESPONSE_TEXT_EXPECTED = {
	id: "resp-text-1",
	object: "chat.completion",
	created: 0,
	model: "client-model",
	choices: [{ index: 0, message: { role: "assistant", content: "磁盘使用率 62%，还够用。" }, finish_reason: "stop" }],
	usage: { prompt_tokens: 120, completion_tokens: 18, total_tokens: 138 },
};

/** 截断结束原因与思考、缓存用量的 Gemini 响应体。 */
const RESPONSE_LENGTH_AND_USAGE_BODY = {
	responseId: "resp-truncated-1",
	candidates: [{ content: { role: "model", parts: [{ text: "这是一段被截断的回答" }] }, finishReason: "MAX_TOKENS" }],
	usageMetadata: {
		promptTokenCount: 900,
		candidatesTokenCount: 120,
		thoughtsTokenCount: 80,
		cachedContentTokenCount: 600,
		totalTokenCount: 1100,
	},
};

/** 旧管线对 RESPONSE_LENGTH_AND_USAGE_BODY 的 chat 响应体，created 已归一化。 */
const RESPONSE_LENGTH_AND_USAGE_EXPECTED = {
	id: "resp-truncated-1",
	object: "chat.completion",
	created: 0,
	model: "client-model",
	choices: [{ index: 0, message: { role: "assistant", content: "这是一段被截断的回答" }, finish_reason: "length" }],
	usage: {
		prompt_tokens: 900,
		completion_tokens: 200,
		total_tokens: 1100,
		prompt_tokens_details: { cached_tokens: 600 },
		completion_tokens_details: { reasoning_tokens: 80 },
	},
};

/** 思考片段与带签名的工具调用的 Gemini 响应体。 */
const RESPONSE_TOOL_CALL_BODY = {
	responseId: "resp-tool-1",
	candidates: [
		{
			content: {
				role: "model",
				parts: [
					{ text: "先查天气。", thought: true, thoughtSignature: "c2lnLXRoaW5r" },
					{
						functionCall: { id: "fc_weather_1", name: "get_weather", args: { city: "北京" } },
						thoughtSignature: "c2lnLXRvb2w",
					},
				],
			},
			finishReason: "STOP",
		},
	],
	usageMetadata: { promptTokenCount: 40, candidatesTokenCount: 12, thoughtsTokenCount: 6, totalTokenCount: 58 },
};

/** 旧管线对 RESPONSE_TOOL_CALL_BODY 的 chat 响应体，created 已归一化。 */
const RESPONSE_TOOL_CALL_EXPECTED = {
	id: "resp-tool-1",
	object: "chat.completion",
	created: 0,
	model: "client-model",
	choices: [
		{
			index: 0,
			message: {
				role: "assistant",
				content: null,
				reasoning_content: "先查天气。",
				tool_calls: [
					{
						id: "fc_weather_1__thought__c2lnLXRvb2w",
						type: "function",
						function: { name: "get_weather", arguments: '{"city":"北京"}' },
					},
				],
			},
			finish_reason: "tool_calls",
		},
	],
	usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58, completion_tokens_details: { reasoning_tokens: 6 } },
};

/** 响应里的图片与文件统一放进 content 片段数组的 Gemini 响应体。 */
const RESPONSE_MEDIA_BODY = {
	responseId: "resp-media-1",
	candidates: [
		{
			content: {
				role: "model",
				parts: [
					{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
					{ inlineData: { mimeType: "application/pdf", data: "JVBERi0=" } },
					{ fileData: { mimeType: "application/pdf", fileUri: "gs://bucket/report.pdf" } },
					{ text: "图与文件如上" },
				],
			},
		},
	],
};

/** 旧管线对 RESPONSE_MEDIA_BODY 的 chat 响应体，created 已归一化。 */
const RESPONSE_MEDIA_EXPECTED = {
	id: "resp-media-1",
	object: "chat.completion",
	created: 0,
	model: "client-model",
	choices: [
		{
			index: 0,
			message: {
				role: "assistant",
				content: [
					{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
					{ type: "file", file: { file_data: "data:application/pdf;base64,JVBERi0=" } },
					{ type: "file", file: { file_data: "gs://bucket/report.pdf" } },
					{ type: "text", text: "图与文件如上" },
				],
			},
			finish_reason: "stop",
		},
	],
	usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
};

/** 整轮被安全策略拦截时正文为空并报 content_filter的 Gemini 响应体。 */
const RESPONSE_SAFETY_BLOCK_BODY = {
	responseId: "resp-safety-1",
	candidates: [{ content: { role: "model", parts: [] }, finishReason: "SAFETY" }],
	promptFeedback: { blockReason: "SAFETY" },
	usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 0, totalTokenCount: 30 },
};

/** 旧管线对 RESPONSE_SAFETY_BLOCK_BODY 的 chat 响应体，created 已归一化。 */
const RESPONSE_SAFETY_BLOCK_EXPECTED = {
	id: "resp-safety-1",
	object: "chat.completion",
	created: 0,
	model: "client-model",
	choices: [{ index: 0, message: { role: "assistant", content: null }, finish_reason: "content_filter" }],
	usage: { prompt_tokens: 30, completion_tokens: 0, total_tokens: 30 },
};

/** 上游错误按 chat 的错误结构返回的 Gemini 响应体。 */
const RESPONSE_UPSTREAM_ERROR_BODY = {
	error: { code: 429, message: "Resource has been exhausted (e.g. check quota).", status: "RESOURCE_EXHAUSTED" },
};

/** 旧管线对 RESPONSE_UPSTREAM_ERROR_BODY 的 chat 响应体，created 已归一化。 */
const RESPONSE_UPSTREAM_ERROR_EXPECTED = {
	error: { message: "Resource has been exhausted (e.g. check quota).", type: "rate_limit_error", param: null, code: null },
};

/** 文本增量、用量帧与结束帧的上游事件序列。 */
const STREAM_TEXT_EVENTS: ProtocolEvent[] = [
	{
		data: {
			responseId: "resp-stream-text",
			modelVersion: "gemini-2.5-pro",
			candidates: [{ content: { role: "model", parts: [{ text: "磁盘" }] }, index: 0 }],
		},
	},
	{ data: { candidates: [{ content: { role: "model", parts: [{ text: "使用率" }] }, index: 0 }] } },
	{
		data: {
			candidates: [{ content: { role: "model", parts: [{ text: "62%" }] }, finishReason: "STOP", index: 0 }],
			usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 3, totalTokenCount: 15 },
		},
	},
];

/** 旧管线对 STREAM_TEXT_EVENTS 的 chat 事件序列，created 已归一化。 */
const STREAM_TEXT_EXPECTED: ProtocolEvent[] = [
	{
		data: {
			id: "resp-stream-text",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-text",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { content: "磁盘" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-text",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { content: "使用率" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-text",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { content: "62%" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-text",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		},
	},
	{
		data: {
			id: "resp-stream-text",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [],
			usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 },
		},
	},
	{ data: "[DONE]" },
];

/** 工具调用拆成调用头与参数两帧的上游事件序列。 */
const STREAM_TOOL_CALL_EVENTS: ProtocolEvent[] = [
	{
		data: { responseId: "resp-stream-tool", candidates: [{ content: { role: "model", parts: [{ text: "先查天气。" }] }, index: 0 }] },
	},
	{
		data: {
			candidates: [
				{
					content: {
						role: "model",
						parts: [
							{
								functionCall: { id: "fc_weather_1", name: "get_weather", args: { city: "北京" } },
								thoughtSignature: "c2lnLXRvb2w",
							},
						],
					},
					index: 0,
				},
			],
		},
	},
	{
		data: {
			candidates: [{ content: { role: "model", parts: [] }, finishReason: "STOP", index: 0 }],
			usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 8, thoughtsTokenCount: 2, totalTokenCount: 30 },
		},
	},
];

/** 旧管线对 STREAM_TOOL_CALL_EVENTS 的 chat 事件序列，created 已归一化。 */
const STREAM_TOOL_CALL_EXPECTED: ProtocolEvent[] = [
	{
		data: {
			id: "resp-stream-tool",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-tool",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { content: "先查天气。" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-tool",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [
				{
					index: 0,
					delta: {
						tool_calls: [
							{
								index: 0,
								id: "fc_weather_1__thought__c2lnLXRvb2w",
								type: "function",
								function: { name: "get_weather", arguments: "" },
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
			id: "resp-stream-tool",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [
				{
					index: 0,
					delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":"北京"}' } }] },
					finish_reason: null,
				},
			],
		},
	},
	{
		data: {
			id: "resp-stream-tool",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
		},
	},
	{
		data: {
			id: "resp-stream-tool",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [],
			usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30, completion_tokens_details: { reasoning_tokens: 2 } },
		},
	},
	{ data: "[DONE]" },
];

/** 上游没有结束帧时由 flush 补 stop 与 [DONE]的上游事件序列。 */
const STREAM_NO_FINISH_EVENTS: ProtocolEvent[] = [
	{
		data: { responseId: "resp-stream-open", candidates: [{ content: { role: "model", parts: [{ text: "半句话" }] }, index: 0 }] },
	},
];

/** 旧管线对 STREAM_NO_FINISH_EVENTS 的 chat 事件序列，created 已归一化。 */
const STREAM_NO_FINISH_EXPECTED: ProtocolEvent[] = [
	{
		data: {
			id: "resp-stream-open",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-open",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { content: "半句话" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-open",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		},
	},
	{ data: "[DONE]" },
];

/** 入口声明不需要 [DONE] 时收尾只补结束帧的上游事件序列。 */
const STREAM_NO_DONE_EVENTS: ProtocolEvent[] = [
	{
		data: {
			responseId: "resp-stream-nodone",
			candidates: [
				{
					content: {
						role: "model",
						parts: [{ text: "思考", thought: true, thoughtSignature: "c2lnLXRoaW5r" }, { text: "正文" }],
					},
					index: 0,
				},
			],
		},
	},
];

/** 旧管线对 STREAM_NO_DONE_EVENTS 的 chat 事件序列，created 已归一化。 */
const STREAM_NO_DONE_EXPECTED: ProtocolEvent[] = [
	{
		data: {
			id: "resp-stream-nodone",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-nodone",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { reasoning_content: "思考" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-nodone",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { content: "正文" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-nodone",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		},
	},
];

/** 上游流内错误翻译成 chat 错误帧的上游事件序列。 */
const STREAM_ERROR_EVENTS: ProtocolEvent[] = [
	{
		data: { responseId: "resp-stream-error", candidates: [{ content: { role: "model", parts: [{ text: "开头" }] }, index: 0 }] },
	},
	{ data: { error: { status: "UNAVAILABLE", message: "上游过载" } } },
];

/** 旧管线对 STREAM_ERROR_EVENTS 的 chat 事件序列，created 已归一化。 */
const STREAM_ERROR_EXPECTED: ProtocolEvent[] = [
	{
		data: {
			id: "resp-stream-error",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
		},
	},
	{
		data: {
			id: "resp-stream-error",
			object: "chat.completion.chunk",
			created: 0,
			model: "client-model",
			choices: [{ index: 0, delta: { content: "开头" }, finish_reason: null }],
		},
	},
	{ data: { error: { message: "上游过载", type: "UNAVAILABLE" } } },
	{ data: "[DONE]" },
];

describe("convertRequest", () => {
	it("纯文本多轮对话只保留 user 与 model 两种角色", () => {
		expect(chatToGemini.request(REQUEST_PLAIN_TEXT_BODY, CONTEXT)).toEqual(REQUEST_PLAIN_TEXT_EXPECTED);
	});

	it("system 消息与 instructions 合成 systemInstruction，采样参数进 generationConfig", () => {
		expect(chatToGemini.request(REQUEST_SYSTEM_AND_SAMPLING_BODY, CONTEXT)).toEqual(REQUEST_SYSTEM_AND_SAMPLING_EXPECTED);
	});

	it("工具定义、一次工具调用与工具结果", () => {
		expect(chatToGemini.request(REQUEST_TOOLS_BODY, CONTEXT)).toEqual(REQUEST_TOOLS_EXPECTED);
	});

	it("图片与文件按 Gemini 的 inlineData / fileData 表达", () => {
		expect(chatToGemini.request(REQUEST_MEDIA_BODY, CONTEXT)).toEqual(REQUEST_MEDIA_EXPECTED);
	});

	it("历史思考不回放，allowed_tools 收窄工具声明，无主工具结果降级为文本", () => {
		expect(chatToGemini.request(REQUEST_THINKING_AND_ALLOWED_TOOLS_BODY, CONTEXT)).toEqual(REQUEST_THINKING_AND_ALLOWED_TOOLS_EXPECTED);
	});

	// max 是客户端表达「最强一档」的通用写法。它查不到预算时只剩 includeThoughts，
	// 上游会按自己的默认等级跑，调用方以为开到最大，实际拿到的是默认值。
	it.each([
		["max", 32768],
		["xhigh", 24576],
	] as const)("思考档位 %s 换算成 %i token 预算", (effort, budget) => {
		const converted = chatToGemini.request(
			{ ...REQUEST_SYSTEM_AND_SAMPLING_BODY, reasoning_effort: effort },
			CONTEXT,
		) as unknown as Record<string, unknown>;
		expect(converted["generationConfig"]).toMatchObject({
			thinkingConfig: { thinkingBudget: budget, includeThoughts: true },
		});
	});
});

describe("convertResponse", () => {
	it("纯文本响应与用量", () => {
		expect(zeroCreated(chatToGemini.response(RESPONSE_TEXT_BODY, CONTEXT))).toEqual(RESPONSE_TEXT_EXPECTED);
	});

	it("截断结束原因与思考、缓存用量", () => {
		expect(zeroCreated(chatToGemini.response(RESPONSE_LENGTH_AND_USAGE_BODY, CONTEXT))).toEqual(RESPONSE_LENGTH_AND_USAGE_EXPECTED);
	});

	it("思考片段与带签名的工具调用", () => {
		expect(zeroCreated(chatToGemini.response(RESPONSE_TOOL_CALL_BODY, CONTEXT))).toEqual(RESPONSE_TOOL_CALL_EXPECTED);
	});

	it("响应里的图片与文件统一放进 content 片段数组", () => {
		expect(zeroCreated(chatToGemini.response(RESPONSE_MEDIA_BODY, CONTEXT))).toEqual(RESPONSE_MEDIA_EXPECTED);
	});

	it("整轮被安全策略拦截时正文为空并报 content_filter", () => {
		expect(zeroCreated(chatToGemini.response(RESPONSE_SAFETY_BLOCK_BODY, CONTEXT))).toEqual(RESPONSE_SAFETY_BLOCK_EXPECTED);
	});

	it("上游错误按 chat 的错误结构返回", () => {
		expect(zeroCreated(chatToGemini.response(RESPONSE_UPSTREAM_ERROR_BODY, CONTEXT))).toEqual(RESPONSE_UPSTREAM_ERROR_EXPECTED);
	});
});

describe("createStreamConverter", () => {
	it("文本增量、用量帧与结束帧", () => {
		const stream = chatToGemini.stream(CONTEXT);
		const actual: ProtocolEvent[] = [];
		for (const event of STREAM_TEXT_EVENTS) {
			actual.push(...stream.push(event));
		}
		actual.push(...stream.flush());
		expect(zeroCreated(actual)).toEqual(STREAM_TEXT_EXPECTED);
	});

	it("工具调用拆成调用头与参数两帧", () => {
		const stream = chatToGemini.stream(CONTEXT);
		const actual: ProtocolEvent[] = [];
		for (const event of STREAM_TOOL_CALL_EVENTS) {
			actual.push(...stream.push(event));
		}
		actual.push(...stream.flush());
		expect(zeroCreated(actual)).toEqual(STREAM_TOOL_CALL_EXPECTED);
	});

	it("上游没有结束帧时由 flush 补 stop 与 [DONE]", () => {
		const stream = chatToGemini.stream(CONTEXT);
		const actual: ProtocolEvent[] = [];
		for (const event of STREAM_NO_FINISH_EVENTS) {
			actual.push(...stream.push(event));
		}
		actual.push(...stream.flush());
		expect(zeroCreated(actual)).toEqual(STREAM_NO_FINISH_EXPECTED);
	});

	it("入口声明不需要 [DONE] 时收尾只补结束帧", () => {
		const stream = chatToGemini.stream({ ...CONTEXT, includeDone: false });
		const actual: ProtocolEvent[] = [];
		for (const event of STREAM_NO_DONE_EVENTS) {
			actual.push(...stream.push(event));
		}
		actual.push(...stream.flush());
		expect(zeroCreated(actual)).toEqual(STREAM_NO_DONE_EXPECTED);
	});

	it("上游流内错误翻译成 chat 错误帧", () => {
		const stream = chatToGemini.stream(CONTEXT);
		const actual: ProtocolEvent[] = [];
		for (const event of STREAM_ERROR_EVENTS) {
			actual.push(...stream.push(event));
		}
		actual.push(...stream.flush());
		expect(zeroCreated(actual)).toEqual(STREAM_ERROR_EXPECTED);
	});
});
