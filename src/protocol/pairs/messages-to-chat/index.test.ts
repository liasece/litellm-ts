/**
 * messages → chat 这一对的回归测试。
 *
 * 期望值是用旧管线（translateRequest / translateResponse / createStreamTranslator）对同一批输入
 * 现跑得到的内联 JSON，随机生成的 ID 已归一化成 <id>；测试只断言本模块的输出，不 import 旧管线，
 * 这样旧实现下线后这份契约仍然守着同样的可观察行为。
 */

import type { ProtocolEvent } from "../../types";
import { messagesToChat } from "./index";

/** 入口模型名与上游模型名不同，用来确认两侧各自写对了自己的模型。 */
const context = { model: "claude-entry", upstreamModel: "upstream-model" };

const GENERATED_ID = /(?:msg|chatcmpl|call|toolu)_[0-9a-f]{32}/g;

/** 把随机生成的 ID 归一化，断言不依赖具体 UUID。 */
function normalizeIds(value: unknown): unknown {
	if (typeof value === "string") {
		return value.replace(GENERATED_ID, "<id>");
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

interface RequestCase {
	readonly name: string;
	readonly body: Record<string, unknown>;
	readonly expected: Record<string, unknown>;
}

interface ResponseCase {
	readonly name: string;
	readonly body: Record<string, unknown>;
	readonly expected: Record<string, unknown>;
}

interface StreamCase {
	readonly name: string;
	readonly events: ProtocolEvent[];
	readonly includeDone?: boolean;
	readonly expected: ProtocolEvent[];
}

describe("messages 请求转 chat 请求", () => {
	const cases: RequestCase[] = [
		{
			name: "纯文本对话",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 1024,
				messages: [
					{ role: "user", content: "你好" },
					{ role: "assistant", content: "你好，有什么可以帮你？" },
					{ role: "user", content: [{ type: "text", text: "介绍一下你自己" }] },
				],
				stream: false,
			},
			expected: {
				model: "upstream-model",
				messages: [
					{ role: "user", content: "你好" },
					{ role: "assistant", content: "你好，有什么可以帮你？" },
					{ role: "user", content: "介绍一下你自己" },
				],
				max_tokens: 1024,
				stream: false,
			},
		},
		{
			name: "带 system 与采样参数",
			body: {
				model: "claude-sonnet-4",
				system: "你是一个严谨的助手。",
				max_tokens: 2048,
				temperature: 0.2,
				top_p: 0.9,
				top_k: 40,
				stop_sequences: ["\n\nHuman:", ""],
				stream: true,
				service_tier: "auto",
				metadata: { user_id: "user-42" },
				messages: [{ role: "user", content: "写一句问候语" }],
			},
			expected: {
				model: "upstream-model",
				messages: [
					{ role: "system", content: "你是一个严谨的助手。" },
					{ role: "user", content: "写一句问候语" },
				],
				max_tokens: 2048,
				temperature: 0.2,
				top_p: 0.9,
				stop: ["\n\nHuman:"],
				stream: true,
				user: "user-42",
				service_tier: "auto",
				metadata: { user_id: "user-42" },
			},
		},
		{
			name: "工具定义与一次工具调用和工具结果",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 1024,
				tools: [
					{
						name: "get_weather",
						description: "查询指定城市的天气",
						input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
						strict: true,
					},
					{ name: "get_time" },
				],
				tool_choice: { type: "tool", name: "get_weather", disable_parallel_tool_use: true },
				messages: [
					{ role: "user", content: "上海现在天气如何？" },
					{
						role: "assistant",
						content: [
							{ type: "text", text: "我先查一下。" },
							{ type: "tool_use", id: "toolu_01", name: "get_weather", input: { city: "上海" } },
						],
					},
					{
						role: "user",
						content: [{ type: "tool_result", tool_use_id: "toolu_01", content: [{ type: "text", text: "晴，26 度" }] }],
					},
					{ role: "assistant", content: "上海现在是晴天，26 度。" },
				],
				stream: false,
			},
			expected: {
				model: "upstream-model",
				messages: [
					{ role: "user", content: "上海现在天气如何？" },
					{
						role: "assistant",
						content: "我先查一下。",
						tool_calls: [{ id: "toolu_01", type: "function", function: { name: "get_weather", arguments: '{"city":"上海"}' } }],
					},
					{ role: "tool", tool_call_id: "toolu_01", content: "晴，26 度" },
					{ role: "assistant", content: "上海现在是晴天，26 度。" },
				],
				tools: [
					{
						type: "function",
						function: {
							name: "get_weather",
							description: "查询指定城市的天气",
							parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
							strict: true,
						},
					},
					{ type: "function", function: { name: "get_time" } },
				],
				tool_choice: { type: "function", function: { name: "get_weather" } },
				parallel_tool_calls: false,
				max_tokens: 1024,
				stream: false,
			},
		},
		{
			name: "图片与文档内容",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 1024,
				system: [{ type: "text", text: "按图片回答问题。", cache_control: { type: "ephemeral" } }],
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "这两张图里有什么？" },
							{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
							{ type: "image", source: { type: "url", url: "https://example.com/cat.jpg" } },
						],
					},
					{
						role: "assistant",
						content: [
							{
								type: "document",
								title: "说明.txt",
								source: { type: "text", media_type: "text/plain", data: "一份纯文本说明" },
							},
							{
								type: "document",
								title: "报告.pdf",
								source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" },
							},
						],
					},
				],
			},
			expected: {
				model: "upstream-model",
				messages: [
					{ role: "system", content: [{ type: "text", text: "按图片回答问题。", cache_control: { type: "ephemeral" } }] },
					{
						role: "user",
						content: [
							{ type: "text", text: "这两张图里有什么？" },
							{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=" } },
							{ type: "image_url", image_url: { url: "https://example.com/cat.jpg" } },
						],
					},
					{
						role: "assistant",
						content: [
							{ type: "text", text: "一份纯文本说明" },
							{ type: "file", file: { file_data: "data:application/pdf;base64,JVBERi0=", filename: "报告.pdf" } },
						],
					},
				],
				max_tokens: 1024,
				stream: false,
			},
		},
		{
			name: "思考历史与思考预算",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 4096,
				thinking: { type: "enabled", budget_tokens: 2048 },
				messages: [
					{ role: "user", content: "证明根号二是无理数。" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "先假设可以写成最简分数。", signature: "sig-abc" },
							{ type: "redacted_thinking", data: "cmVkYWN0ZWQ=" },
							{ type: "text", text: "反证法如下……" },
						],
					},
				],
			},
			expected: {
				model: "upstream-model",
				messages: [
					{ role: "user", content: "证明根号二是无理数。" },
					{ role: "assistant", content: "反证法如下……", reasoning_content: "先假设可以写成最简分数。" },
				],
				max_tokens: 4096,
				stream: false,
				reasoning_effort: "low",
			},
		},
		{
			name: "提示缓存与相邻同角色合并",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 1024,
				messages: [
					{ role: "user", content: [{ type: "text", text: "第一段", cache_control: { type: "ephemeral", ttl: "1h" } }] },
					{ role: "user", content: "第二段", cache_control: { type: "ephemeral" } },
					{ role: "assistant", content: "" },
					{ role: "assistant", content: [{ type: "text", text: "收到。" }] },
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_missing", content: "孤立结果" }] },
				],
			},
			expected: {
				model: "upstream-model",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "第一段", cache_control: { type: "ephemeral", ttl: "1h" } },
							{ type: "text", text: "第二段" },
						],
					},
					{ role: "assistant", content: "收到。" },
					{ role: "user", content: "孤立结果" },
				],
				max_tokens: 1024,
				stream: false,
			},
		},
		{
			name: "结构化输出补 response_format.json_schema.name",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 1024,
				messages: [{ role: "user", content: "给个标题" }],
				output_config: {
					effort: "high",
					format: {
						type: "json_schema",
						schema: {
							type: "object",
							required: ["title"],
							properties: { title: { type: "string" } },
							additionalProperties: false,
						},
					},
				},
				stream: false,
			},
			expected: {
				model: "upstream-model",
				messages: [{ role: "user", content: "给个标题" }],
				max_tokens: 1024,
				stream: false,
				response_format: {
					type: "json_schema",
					json_schema: {
						name: "structured_output",
						schema: {
							type: "object",
							required: ["title"],
							properties: { title: { type: "string" } },
							additionalProperties: false,
						},
					},
				},
				reasoning_effort: "high",
			},
		},
		{
			name: "非官方 Chat 出口清除 Claude Code 计费头 system 块并保留其它块",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 1024,
				stream: false,
				system: [
					{
						type: "text",
						text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;\n",
					},
					{ type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } },
					{ type: "text", text: "按公司规则回答" },
				],
				messages: [{ role: "user", content: "hi" }],
			},
			expected: {
				model: "upstream-model",
				messages: [
					{
						role: "system",
						content: [
							{ type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } },
							{ type: "text", text: "按公司规则回答" },
						],
					},
					{ role: "user", content: "hi" },
				],
				max_tokens: 1024,
				stream: false,
			},
		},
		{
			name: "只有计费头时不留下空 system 消息",
			body: {
				model: "claude-sonnet-4",
				max_tokens: 1024,
				stream: false,
				system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=cli;" }],
				messages: [{ role: "user", content: "hi" }],
			},
			expected: {
				model: "upstream-model",
				messages: [{ role: "user", content: "hi" }],
				max_tokens: 1024,
				stream: false,
			},
		},
	];

	for (const item of cases) {
		it(item.name, () => {
			expect(normalizeIds(messagesToChat.request(item.body, context))).toEqual(item.expected);
		});
	}
});

describe("chat 响应转 messages 响应", () => {
	const cases: ResponseCase[] = [
		{
			name: "纯文本响应与用量",
			body: {
				id: "chatcmpl-1",
				object: "chat.completion",
				created: 1700000000,
				model: "upstream-model",
				choices: [{ index: 0, message: { role: "assistant", content: "你好，我是模型。" }, finish_reason: "stop" }],
				usage: { prompt_tokens: 10, completion_tokens: 6, total_tokens: 16 },
			},
			expected: {
				id: "msg_chatcmpl-1",
				type: "message",
				role: "assistant",
				model: "claude-entry",
				content: [{ type: "text", text: "你好，我是模型。" }],
				stop_reason: "end_turn",
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 6 },
			},
		},
		{
			name: "工具调用与结束原因",
			body: {
				id: "chatcmpl-2",
				created: 1700000001,
				model: "upstream-model",
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{ id: "call_abc", type: "function", function: { name: "get_weather", arguments: '{"city":"上海"}' } },
								{ id: "call/bad__thought__sig-9", type: "function", function: { name: "get_time", arguments: "not-json" } },
							],
						},
						finish_reason: "tool_calls",
					},
				],
				usage: {
					prompt_tokens: 20,
					completion_tokens: 9,
					prompt_tokens_details: { cached_tokens: 4 },
					completion_tokens_details: { reasoning_tokens: 3 },
				},
			},
			expected: {
				id: "msg_chatcmpl-2",
				type: "message",
				role: "assistant",
				model: "claude-entry",
				content: [
					{ type: "tool_use", id: "call_abc", name: "get_weather", input: { city: "上海" } },
					{ type: "tool_use", id: "call_bad", name: "get_time", input: {} },
				],
				stop_reason: "tool_use",
				stop_sequence: null,
				usage: { input_tokens: 16, output_tokens: 9, cache_read_input_tokens: 4 },
			},
		},
		{
			name: "思考、拒答与缓存用量",
			body: {
				id: "chatcmpl-3",
				created: 1700000002,
				model: "upstream-model",
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							reasoning_content: "让我想想。",
							thinking_blocks: [
								{ type: "thinking", thinking: "让我想想。" },
								{ type: "thinking", thinking: "再补充一句。" },
							],
							content: "答案在这里。",
							refusal: "后半段我不便回答。",
						},
						finish_reason: "length",
					},
				],
				usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
			},
			expected: {
				id: "msg_chatcmpl-3",
				type: "message",
				role: "assistant",
				model: "claude-entry",
				content: [
					{ type: "thinking", thinking: "让我想想。" },
					{ type: "thinking", thinking: "再补充一句。" },
					{ type: "text", text: "答案在这里。" },
					{ type: "text", text: "后半段我不便回答。" },
				],
				stop_reason: "max_tokens",
				stop_sequence: null,
				usage: { input_tokens: 75, output_tokens: 50, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
			},
		},
		{
			name: "图片与文件内容",
			body: {
				id: "chatcmpl-4",
				created: 1700000003,
				model: "upstream-model",
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: [
								{ type: "text", text: "图片如下：" },
								{ type: "image_url", image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "low" } },
								{ type: "image_url", image_url: { url: "https://example.com/a.png" } },
								{ type: "file", file: { file_id: "file-1", filename: "报告.pdf" } },
								{ type: "file", file: { file_data: "data:application/pdf;base64,JVBERi0=", filename: "副本.pdf" } },
							],
						},
						finish_reason: "stop",
					},
				],
				usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
			},
			expected: {
				id: "msg_chatcmpl-4",
				type: "message",
				role: "assistant",
				model: "claude-entry",
				content: [
					{ type: "text", text: "图片如下：" },
					{ type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } },
					{ type: "image", source: { type: "url", url: "https://example.com/a.png" } },
					{ type: "document", source: { type: "file", file_id: "file-1" }, title: "报告.pdf" },
					{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "JVBERi0=" }, title: "副本.pdf" },
				],
				stop_reason: "end_turn",
				stop_sequence: null,
				usage: { input_tokens: 3, output_tokens: 2 },
			},
		},
		{
			name: "上游错误载荷归一化",
			body: { type: "error", error: { type: "RESOURCE_EXHAUSTED", message: "请求过于频繁" } },
			expected: { type: "error", error: { type: "rate_limit_error", message: "请求过于频繁" } },
		},
		{
			name: "字符串错误载荷",
			body: { error: "upstream exploded" },
			expected: { type: "error", error: { type: "upstream_error", message: "上游请求失败" } },
		},
	];

	for (const item of cases) {
		it(item.name, () => {
			expect(normalizeIds(messagesToChat.response(item.body, context))).toEqual(item.expected);
		});
	}
});

describe("chat 流式事件转 messages 流式事件", () => {
	const cases: StreamCase[] = [
		{
			name: "文本增量与结束帧",
			events: [
				{
					data: {
						id: "chatcmpl-9",
						object: "chat.completion.chunk",
						created: 1700000009,
						model: "upstream-model",
						choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
					},
				},
				{ data: { id: "chatcmpl-9", choices: [{ index: 0, delta: { content: "你" }, finish_reason: null }] } },
				{ data: { id: "chatcmpl-9", choices: [{ index: 0, delta: { content: "好" }, finish_reason: null }] } },
				{ data: { id: "chatcmpl-9", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
				{ data: "[DONE]" },
			],
			expected: [
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							id: "chatcmpl-9",
							type: "message",
							role: "assistant",
							model: "claude-entry",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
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
					data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } },
				},
				{ event: "message_stop", data: { type: "message_stop" } },
			],
		},
		{
			name: "工具调用增量与迟到的工具名",
			events: [
				{ data: { id: "chatcmpl-10", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] } },
				{
					data: {
						id: "chatcmpl-10",
						choices: [
							{
								index: 0,
								delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { arguments: '{"city"' } }] },
								finish_reason: null,
							},
						],
					},
				},
				{
					data: {
						id: "chatcmpl-10",
						choices: [
							{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: ':"上海"}' } }] }, finish_reason: null },
						],
					},
				},
				{
					data: {
						id: "chatcmpl-10",
						choices: [
							{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: "get_weather" } }] }, finish_reason: null },
						],
					},
				},
				{ data: { id: "chatcmpl-10", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] } },
			],
			expected: [
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							id: "chatcmpl-10",
							type: "message",
							role: "assistant",
							model: "claude-entry",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
					},
				},
				{
					event: "content_block_start",
					data: {
						type: "content_block_start",
						index: 0,
						content_block: { type: "tool_use", id: "call_1", name: "get_weather", input: {} },
					},
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":"上海"}' } },
				},
				{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
				{
					event: "message_delta",
					data: { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 0 } },
				},
				{ event: "message_stop", data: { type: "message_stop" } },
			],
		},
		{
			name: "思考与拒答增量",
			events: [
				{ data: { choices: [{ index: 0, delta: { reasoning_content: "先分析。" } }] } },
				{ data: { choices: [{ index: 0, delta: { content: "结论是" } }] } },
				{ data: { choices: [{ index: 0, delta: { content: "这样。" } }] } },
				{ data: { choices: [{ index: 0, delta: { refusal: "其余不便回答。" } }] } },
				{ data: { choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] } },
			],
			expected: [
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							id: "<id>",
							type: "message",
							role: "assistant",
							model: "claude-entry",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
					},
				},
				{
					event: "content_block_start",
					data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "先分析。" } },
				},
				{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
				{
					event: "content_block_start",
					data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "结论是" } },
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "这样。" } },
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "其余不便回答。" } },
				},
				{ event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
				{
					event: "message_delta",
					data: { type: "message_delta", delta: { stop_reason: "refusal", stop_sequence: null }, usage: { output_tokens: 0 } },
				},
				{ event: "message_stop", data: { type: "message_stop" } },
			],
		},
		{
			name: "用量分片与 includeDone",
			events: [
				{ data: { id: "chatcmpl-11", choices: [{ index: 0, delta: { content: "hi" } }] } },
				{ data: { id: "chatcmpl-11", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] } },
				{
					data: {
						id: "chatcmpl-11",
						choices: [],
						usage: { prompt_tokens: 7, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 3 } },
					},
				},
			],
			includeDone: true,
			expected: [
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							id: "chatcmpl-11",
							type: "message",
							role: "assistant",
							model: "claude-entry",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
					},
				},
				{
					event: "content_block_start",
					data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } },
				},
				{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
				{
					event: "message_delta",
					data: {
						type: "message_delta",
						delta: { stop_reason: "end_turn", stop_sequence: null },
						usage: { input_tokens: 4, output_tokens: 2, cache_read_input_tokens: 3 },
					},
				},
				{ event: "message_stop", data: { type: "message_stop" } },
			],
		},
		{
			name: "上游错误帧",
			events: [
				{ data: { choices: [{ index: 0, delta: { content: "说到一半" } }] } },
				{ data: { error: { message: "上游过载", type: "overloaded_error" } } },
			],
			expected: [
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							id: "<id>",
							type: "message",
							role: "assistant",
							model: "claude-entry",
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: { input_tokens: 0, output_tokens: 0 },
						},
					},
				},
				{
					event: "content_block_start",
					data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				},
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "说到一半" } },
				},
				{ event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
				{ event: "error", data: { type: "error", error: { type: "overloaded_error", message: "上游过载" } } },
			],
		},
	];

	for (const item of cases) {
		it(item.name, () => {
			const translator = messagesToChat.stream({ ...context, includeDone: item.includeDone });
			const frames: ProtocolEvent[] = [];
			for (const event of item.events) {
				frames.push(...translator.push(event));
			}
			frames.push(...translator.flush());
			expect(normalizeIds(frames)).toEqual(item.expected);
		});
	}
});
