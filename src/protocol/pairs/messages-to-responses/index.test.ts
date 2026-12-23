/**
 * messages → responses 这一对的测试。
 *
 * 期望值全部由旧管线（已删除的 IR 实现）现跑生成后内联，
 * 随机生成的 ID 归一化成 <generated>；这里不 import 旧管线，只断言本模块的输出。
 * 覆盖请求侧的系统提示、工具往返、图片、思考与结构化输出，响应侧的用量与结束原因，
 * 以及流式侧的正文增量、工具调用增量与结束帧。
 */

import { messagesToResponses } from "./index";
import type { ProtocolEvent, TranslationContext } from "../../types";

const CONTEXT: TranslationContext = { model: "claude-visible", upstreamModel: "gpt-upstream" };

const ID_PATTERN = /[0-9a-f]{32}/;

/**
 * 递归归一化随机生成的 ID，避免断言依赖 randomUUID。
 * @param value - 任意 JSON 值
 */
function normalize(value: unknown): unknown {
	if (typeof value === "string") {
		return ID_PATTERN.test(value) ? value.replace(/[0-9a-f]{32}/g, "<generated>") : value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => normalize(item));
	}
	if (typeof value === "object" && value !== null) {
		const record = value as Record<string, unknown>;
		const output: Record<string, unknown> = {};
		for (const key of Object.keys(record).sort()) {
			output[key] = normalize(record[key]);
		}
		return output;
	}
	return value;
}

/**
 * 跑完一条上游流并收集全部入口事件。
 * @param events - 上游 SSE 事件序列
 */
function runStream(events: readonly ProtocolEvent[]): ProtocolEvent[] {
	const translator = messagesToResponses.stream(CONTEXT);
	const frames: ProtocolEvent[] = [];
	for (const event of events) {
		frames.push(...translator.push(event));
	}
	frames.push(...translator.flush());
	return normalize(frames) as ProtocolEvent[];
}

describe("messages → responses 请求", () => {
	it("纯文本对话：保留 max_tokens 与默认 stream=false", () => {
		const body = {
			model: "claude-3",
			max_tokens: 128,
			messages: [
				{
					role: "user",
					content: "你好",
				},
			],
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					content: [
						{
							text: "你好",
							type: "input_text",
						},
					],
					role: "user",
					type: "message",
				},
			],
			max_output_tokens: 128,
			model: "gpt-upstream",
			stream: false,
		});
	});

	it("系统提示块加采样参数、停止序列与流式标记", () => {
		const body = {
			model: "claude-3",
			system: [
				{
					type: "text",
					text: "你是简洁的助手",
					cache_control: {
						type: "ephemeral",
					},
				},
			],
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "解释一下闭包",
						},
					],
				},
			],
			max_tokens: 1024,
			temperature: 0.3,
			top_p: 0.9,
			top_k: 4,
			stop_sequences: ["END"],
			stream: true,
			metadata: {
				user_id: "user-1",
			},
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					content: [
						{
							text: "解释一下闭包",
							type: "input_text",
						},
					],
					role: "user",
					type: "message",
				},
			],
			instructions: "你是简洁的助手",
			max_output_tokens: 1024,
			metadata: {
				user_id: "user-1",
			},
			model: "gpt-upstream",
			stream: true,
			temperature: 0.3,
			top_p: 0.9,
			user: "user-1",
		});
	});

	it("非官方 Responses 出口清除 Claude Code 计费头 system 块", () => {
		const body = {
			model: "claude-3",
			max_tokens: 128,
			system: [
				{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;" },
				{ type: "text", text: "按公司规则回答", cache_control: { type: "ephemeral" } },
			],
			messages: [{ role: "user", content: "hi" }],
		};
		const output = messagesToResponses.request(body, CONTEXT);
		expect(output["instructions"]).toBe("按公司规则回答");
		expect(JSON.stringify(output)).not.toContain("x-anthropic-billing-header");
		expect(JSON.stringify(body)).toContain("x-anthropic-billing-header");
	});

	it("工具定义、工具调用与成对的工具结果：结果塌缩成字符串", () => {
		const body = {
			model: "claude-3",
			max_tokens: 512,
			tools: [
				{
					name: "get_weather",
					description: "查天气",
					input_schema: {
						type: "object",
						properties: {
							city: {
								type: "string",
							},
						},
						required: ["city"],
						additionalProperties: false,
					},
					strict: true,
				},
			],
			tool_choice: {
				type: "auto",
			},
			messages: [
				{
					role: "user",
					content: "上海天气",
				},
				{
					role: "assistant",
					content: [
						{
							type: "text",
							text: "我查一下",
						},
						{
							type: "tool_use",
							id: "toolu_1",
							name: "get_weather",
							input: {
								city: "上海",
							},
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_1",
							content: [
								{
									type: "text",
									text: "晴，25 度",
								},
							],
						},
					],
				},
			],
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					content: [
						{
							text: "上海天气",
							type: "input_text",
						},
					],
					role: "user",
					type: "message",
				},
				{
					content: [
						{
							text: "我查一下",
							type: "output_text",
						},
					],
					role: "assistant",
					type: "message",
				},
				{
					arguments: '{"city":"上海"}',
					call_id: "toolu_1",
					name: "get_weather",
					type: "function_call",
				},
				{
					call_id: "toolu_1",
					output: "晴，25 度",
					type: "function_call_output",
				},
			],
			max_output_tokens: 512,
			model: "gpt-upstream",
			stream: false,
			tool_choice: "auto",
			tools: [
				{
					description: "查天气",
					name: "get_weather",
					parameters: {
						additionalProperties: false,
						properties: {
							city: {
								type: "string",
							},
						},
						required: ["city"],
						type: "object",
					},
					strict: true,
					type: "function",
				},
			],
		});
	});

	it("图片与文档：data URL、远程地址与文件 ID 各自落到 Responses 的媒体项", () => {
		const body = {
			model: "claude-3",
			messages: [
				{
					role: "user",
					content: [
						{
							type: "text",
							text: "看图",
						},
						{
							type: "image",
							source: {
								type: "base64",
								media_type: "image/png",
								data: "iVBORw0KGgo=",
							},
						},
						{
							type: "image",
							source: {
								type: "url",
								url: "https://example.com/a.jpg",
							},
						},
						{
							type: "document",
							title: "spec.pdf",
							source: {
								type: "base64",
								media_type: "application/pdf",
								data: "JVBERi0=",
							},
						},
					],
				},
			],
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					content: [
						{
							text: "看图",
							type: "input_text",
						},
						{
							image_url: "data:image/png;base64,iVBORw0KGgo=",
							type: "input_image",
						},
						{
							image_url: "https://example.com/a.jpg",
							type: "input_image",
						},
						{
							file_data: "data:application/pdf;base64,JVBERi0=",
							filename: "spec.pdf",
							type: "input_file",
						},
					],
					role: "user",
					type: "message",
				},
			],
			model: "gpt-upstream",
			stream: false,
		});
	});

	it("思考块与预算：签名保留，预算折算成 effort，redacted 思考丢弃", () => {
		const body = {
			model: "claude-3",
			max_tokens: 4096,
			thinking: {
				type: "enabled",
				budget_tokens: 2048,
			},
			messages: [
				{
					role: "user",
					content: "难题",
				},
				{
					role: "assistant",
					content: [
						{
							type: "thinking",
							thinking: "先分解问题",
							signature: "sig-abc",
						},
						{
							type: "thinking",
							thinking: "",
						},
						{
							type: "redacted_thinking",
							data: "opaque",
						},
						{
							type: "text",
							text: "答案",
						},
					],
				},
			],
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					content: [
						{
							text: "难题",
							type: "input_text",
						},
					],
					role: "user",
					type: "message",
				},
				{
					encrypted_content: "sig-abc",
					summary: [
						{
							text: "先分解问题",
							type: "summary_text",
						},
					],
					type: "reasoning",
				},
				{
					summary: [],
					type: "reasoning",
				},
				{
					content: [
						{
							text: "答案",
							type: "output_text",
						},
					],
					role: "assistant",
					type: "message",
				},
			],
			max_output_tokens: 4096,
			model: "gpt-upstream",
			reasoning: {
				effort: "low",
			},
			stream: false,
		});
	});

	it("结构化输出与 Claude Code 会话：缺名补默认名，session_id 变成 prompt_cache_key", () => {
		const body = {
			model: "claude-3",
			metadata: {
				user_id: '{"device_id":"dev-1","session_id":"sess-42"}',
			},
			service_tier: "auto",
			output_config: {
				format: {
					type: "json_schema",
					schema: {
						type: "object",
						properties: {
							answer: {
								type: "string",
							},
						},
					},
				},
			},
			messages: [
				{
					role: "user",
					content: "给个 JSON",
				},
			],
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					content: [
						{
							text: "给个 JSON",
							type: "input_text",
						},
					],
					role: "user",
					type: "message",
				},
			],
			metadata: {
				user_id: '{"device_id":"dev-1","session_id":"sess-42"}',
			},
			model: "gpt-upstream",
			prompt_cache_key: "sess-42",
			service_tier: "auto",
			stream: false,
			text: {
				format: {
					name: "structured_output",
					schema: {
						properties: {
							answer: {
								type: "string",
							},
						},
						type: "object",
					},
					strict: false,
					type: "json_schema",
				},
			},
			user: '{"device_id":"dev-1","session_id":"sess-42"}',
		});
	});

	it("找不到前置调用的工具结果降级成用户消息", () => {
		const body = {
			messages: [
				{
					role: "assistant",
					content: [
						{
							type: "tool_use",
							id: "toolu_9",
							name: "f",
							input: {},
						},
					],
				},
				{
					role: "user",
					content: [
						{
							type: "tool_result",
							tool_use_id: "toolu_other",
							content: "没有对应调用",
						},
					],
				},
			],
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					arguments: "{}",
					call_id: "toolu_9",
					name: "f",
					type: "function_call",
				},
				{
					content: [
						{
							text: "没有对应调用",
							type: "input_text",
						},
					],
					role: "user",
					type: "message",
				},
			],
			model: "gpt-upstream",
			stream: false,
		});
	});

	it("allowed_tools 工具选择与 tool 角色消息", () => {
		const body = {
			tools: [
				{
					name: "a",
				},
				{
					name: "b",
				},
			],
			tool_choice: {
				type: "allowed_tools",
				mode: "required",
				tools: [
					{
						name: "a",
					},
				],
			},
			messages: [
				{
					role: "tool",
					content: [
						{
							type: "tool_result",
							tool_use_id: "t",
							content: [
								{
									type: "text",
									text: "x",
								},
							],
						},
					],
				},
			],
		};
		expect(normalize(messagesToResponses.request(body, CONTEXT))).toEqual({
			input: [
				{
					content: [
						{
							text: "x",
							type: "input_text",
						},
					],
					role: "user",
					type: "message",
				},
			],
			model: "gpt-upstream",
			stream: false,
			tool_choice: {
				allowed_tools: {
					mode: "required",
					tools: [
						{
							name: "a",
							type: "function",
						},
					],
				},
				type: "allowed_tools",
			},
			tools: [
				{
					name: "a",
					parameters: {
						properties: {},
						type: "object",
					},
					type: "function",
				},
				{
					name: "b",
					parameters: {
						properties: {},
						type: "object",
					},
					type: "function",
				},
			],
		});
	});
});

describe("messages → responses 响应", () => {
	it("纯文本响应：缓存命中的输入从 input_tokens 里扣除", () => {
		const body = {
			id: "resp_abc",
			status: "completed",
			output: [
				{
					type: "message",
					role: "assistant",
					content: [
						{
							type: "output_text",
							text: "你好",
						},
					],
				},
			],
			usage: {
				input_tokens: 100,
				output_tokens: 20,
				total_tokens: 120,
				input_tokens_details: {
					cached_tokens: 30,
					cache_creation_tokens: 10,
				},
			},
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			content: [
				{
					text: "你好",
					type: "text",
				},
			],
			id: "msg_resp_abc",
			model: "claude-visible",
			role: "assistant",
			stop_reason: "end_turn",
			stop_sequence: null,
			type: "message",
			usage: {
				cache_creation_input_tokens: 10,
				cache_read_input_tokens: 30,
				input_tokens: 60,
				output_tokens: 20,
			},
		});
	});

	it("思考与工具调用：reasoning 的加密内容落到 signature，stop_reason 是 tool_use", () => {
		const body = {
			id: "resp_tool",
			status: "completed",
			output: [
				{
					type: "reasoning",
					summary: [
						{
							type: "summary_text",
							text: "需要调用工具",
						},
					],
					encrypted_content: "enc-token",
				},
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "正在查询",
						},
					],
				},
				{
					type: "function_call",
					call_id: "call_1",
					name: "get_weather",
					arguments: '{"city":"上海"}',
				},
			],
			usage: {
				input_tokens: 12,
				output_tokens: 8,
			},
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			content: [
				{
					signature: "enc-token",
					thinking: "需要调用工具",
					type: "thinking",
				},
				{
					text: "正在查询",
					type: "text",
				},
				{
					id: "call_1",
					input: {
						city: "上海",
					},
					name: "get_weather",
					type: "tool_use",
				},
			],
			id: "msg_resp_tool",
			model: "claude-visible",
			role: "assistant",
			stop_reason: "tool_use",
			stop_sequence: null,
			type: "message",
			usage: {
				input_tokens: 12,
				output_tokens: 8,
			},
		});
	});

	it("响应里的图片与文件：data URL 拆成 base64 source", () => {
		const body = {
			id: "resp_media",
			status: "completed",
			output: [
				{
					type: "message",
					content: [
						{
							type: "input_image",
							image_url: {
								url: "data:image/png;base64,QUJD",
								detail: "high",
							},
						},
						{
							type: "input_file",
							file_id: "file-1",
						},
						{
							type: "input_file",
							file_data: "https://example.com/spec.pdf",
							filename: "spec.pdf",
						},
					],
				},
			],
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			content: [
				{
					source: {
						data: "QUJD",
						media_type: "image/png",
						type: "base64",
					},
					type: "image",
				},
				{
					source: {
						file_id: "file-1",
						type: "file",
					},
					type: "document",
				},
				{
					source: {
						type: "url",
						url: "https://example.com/spec.pdf",
					},
					title: "spec.pdf",
					type: "document",
				},
			],
			id: "msg_resp_media",
			model: "claude-visible",
			role: "assistant",
			stop_reason: "end_turn",
			stop_sequence: null,
			type: "message",
			usage: {
				input_tokens: 0,
				output_tokens: 0,
			},
		});
	});

	it("未完成（超长）：相邻正文合并成一个 text 块，stop_reason 是 max_tokens", () => {
		const body = {
			id: "resp_cut",
			status: "incomplete",
			incomplete_details: {
				reason: "max_output_tokens",
			},
			output: [
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "前半",
						},
					],
				},
				{
					type: "message",
					content: [
						{
							type: "output_text",
							text: "后半",
						},
					],
				},
			],
			usage: {
				input_tokens: 5,
				output_tokens: 3,
			},
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			content: [
				{
					text: "前半后半",
					type: "text",
				},
			],
			id: "msg_resp_cut",
			model: "claude-visible",
			role: "assistant",
			stop_reason: "max_tokens",
			stop_sequence: null,
			type: "message",
			usage: {
				input_tokens: 5,
				output_tokens: 3,
			},
		});
	});

	it("内容过滤：拒答片段变成 text 块，stop_reason 是 refusal", () => {
		const body = {
			id: "resp_filter",
			status: "incomplete",
			incomplete_details: {
				reason: "content_filter",
			},
			output: [
				{
					type: "message",
					content: [
						{
							type: "refusal",
							refusal: "不能回答",
						},
					],
				},
			],
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			content: [
				{
					text: "不能回答",
					type: "text",
				},
			],
			id: "msg_resp_filter",
			model: "claude-visible",
			role: "assistant",
			stop_reason: "refusal",
			stop_sequence: null,
			type: "message",
			usage: {
				input_tokens: 0,
				output_tokens: 0,
			},
		});
	});

	it("失败状态没有错误载荷时仍按消息翻译：没有工具调用得到 end_turn", () => {
		const body = {
			id: "resp_failed",
			status: "failed",
			output: [],
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			content: [],
			id: "msg_resp_failed",
			model: "claude-visible",
			role: "assistant",
			stop_reason: "end_turn",
			stop_sequence: null,
			type: "message",
			usage: {
				input_tokens: 0,
				output_tokens: 0,
			},
		});
	});

	it("响应正文是裸字符串时同样落成 text 块", () => {
		const body = {
			id: "resp_str",
			status: "completed",
			output: [{ type: "message", content: "裸字符串正文" }],
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			content: [
				{
					text: "裸字符串正文",
					type: "text",
				},
			],
			id: "msg_resp_str",
			model: "claude-visible",
			role: "assistant",
			stop_reason: "end_turn",
			stop_sequence: null,
			type: "message",
			usage: {
				input_tokens: 0,
				output_tokens: 0,
			},
		});
	});

	it("错误载荷走 Messages 的 error 结构", () => {
		const body = {
			error: {
				type: "invalid_request_error",
				message: "请求非法",
			},
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			error: {
				message: "请求非法",
				type: "invalid_request_error",
			},
			type: "error",
		});
	});

	it("Google 风格错误码归一到 rate_limit_error", () => {
		const body = {
			error: {
				code: "RESOURCE_EXHAUSTED",
				message: "限流",
			},
		};
		expect(normalize(messagesToResponses.response(body, CONTEXT))).toEqual({
			error: {
				message: "限流",
				type: "rate_limit_error",
			},
			type: "error",
		});
	});
});

describe("messages → responses 流式", () => {
	it("正文增量与收尾用量", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_1",
						model: "gpt-upstream",
					},
				},
			},
			{
				data: {
					type: "response.output_item.added",
					output_index: 0,
					item: {
						type: "message",
						id: "msg_0",
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "你",
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "好",
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 50,
							output_tokens: 7,
							total_tokens: 57,
							input_tokens_details: {
								cached_tokens: 20,
							},
						},
					},
				},
			},
		];
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_1",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "你",
						type: "text_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					delta: {
						text: "好",
						type: "text_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "end_turn",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						cache_read_input_tokens: 20,
						input_tokens: 30,
						output_tokens: 7,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("思考增量后接正文：先开 thinking 块再开 text 块", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_2",
					},
				},
			},
			{
				data: {
					type: "response.reasoning_summary_text.delta",
					delta: "思考",
				},
			},
			{
				data: {
					type: "response.reasoning_text.delta",
					delta: "更多",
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
						usage: {
							input_tokens: 3,
							output_tokens: 4,
						},
					},
				},
			},
		];
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_2",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						thinking: "",
						type: "thinking",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						thinking: "思考",
						type: "thinking_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					delta: {
						thinking: "更多",
						type: "thinking_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 1,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "答案",
						type: "text_delta",
					},
					index: 1,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 1,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "end_turn",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						input_tokens: 3,
						output_tokens: 4,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("工具调用增量：added、多次参数增量与 done 各出一段帧", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_3",
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "查询中",
				},
			},
			{
				data: {
					type: "response.output_item.added",
					output_index: 1,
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
					output_index: 1,
					delta: '{"city"',
				},
			},
			{
				data: {
					type: "response.function_call_arguments.delta",
					output_index: 1,
					delta: ':"上海"}',
				},
			},
			{
				data: {
					type: "response.output_item.done",
					output_index: 1,
					item: {
						type: "function_call",
						call_id: "call_1",
						name: "get_weather",
						arguments: '{"city":"上海"}',
					},
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 9,
							output_tokens: 2,
						},
					},
				},
			},
		];
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_3",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "查询中",
						type: "text_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					content_block: {
						id: "call_1",
						input: {},
						name: "get_weather",
						type: "tool_use",
					},
					index: 1,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						partial_json: '{"city"',
						type: "input_json_delta",
					},
					index: 1,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					delta: {
						partial_json: ':"上海"}',
						type: "input_json_delta",
					},
					index: 1,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 1,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "tool_use",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						input_tokens: 9,
						output_tokens: 2,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("只有参数增量的工具调用：先补工具块开始帧", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_4",
					},
				},
			},
			{
				data: {
					type: "response.function_call_arguments.delta",
					output_index: 0,
					delta: "{",
				},
			},
			{
				data: {
					type: "response.function_call_arguments.delta",
					output_index: 0,
					delta: "}",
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
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_4",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						id: "call_<generated>",
						input: {},
						name: "",
						type: "tool_use",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						partial_json: "{",
						type: "input_json_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					delta: {
						partial_json: "}",
						type: "input_json_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					delta: {
						stop_reason: "tool_use",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						output_tokens: 0,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("只在 done 里给完整参数的工具调用", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_5",
					},
				},
			},
			{
				data: {
					type: "response.output_item.done",
					output_index: 0,
					item: {
						type: "function_call",
						call_id: "call_z",
						name: "h",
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
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_5",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						id: "call_z",
						input: {},
						name: "h",
						type: "tool_use",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						partial_json: '{"q":1}',
						type: "input_json_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "tool_use",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						output_tokens: 0,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("内容过滤导致的未完成：stop_reason 是 refusal", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_6",
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "被截断",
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
						usage: {
							input_tokens: 2,
							output_tokens: 3,
						},
					},
				},
			},
		];
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_6",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "被截断",
						type: "text_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "refusal",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						input_tokens: 2,
						output_tokens: 3,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("上游失败：错误帧后终止，后续事件不再输出", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_7",
					},
				},
			},
			{
				data: {
					type: "response.text.delta",
					delta: "ignored",
				},
			},
			{
				data: {
					type: "response.failed",
					response: {
						status: "failed",
						error: {
							code: "server_error",
							message: "上游崩了",
						},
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
			{
				data: {
					type: "response.output_text.delta",
					delta: "late",
				},
			},
		];
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_7",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					error: {
						message: "上游崩了",
						type: "server_error",
					},
					type: "error",
				},
				event: "error",
			},
		]);
	});

	it("没有 response.created 时在首个增量处补 message_start，非 JSON 数据与 ping 被忽略", () => {
		const events: ProtocolEvent[] = [
			{
				data: {
					type: "ping",
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "x",
				},
			},
			{
				data: "[DONE]",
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
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "msg_<generated>",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "x",
						type: "text_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "end_turn",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						output_tokens: 0,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("结束帧之后到达的用量分片仍会进 message_delta", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_8",
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "x",
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 1,
							output_tokens: 1,
						},
					},
				},
			},
			{
				data: {
					type: "response.completed",
					response: {
						status: "completed",
						usage: {
							input_tokens: 5,
							output_tokens: 9,
							input_tokens_details: {
								cached_tokens: 2,
							},
						},
					},
				},
			},
		];
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_8",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "x",
						type: "text_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "end_turn",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						cache_read_input_tokens: 2,
						input_tokens: 3,
						output_tokens: 9,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});

	it("文本、思考、文本交替：内容块按顺序开关", () => {
		const events: ProtocolEvent[] = [
			{
				event: "response.created",
				data: {
					type: "response.created",
					response: {
						id: "resp_stream_9",
					},
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "一",
				},
			},
			{
				data: {
					type: "response.reasoning_summary_text.delta",
					delta: "想",
				},
			},
			{
				data: {
					type: "response.output_text.delta",
					delta: "二",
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
		expect(runStream(events)).toEqual([
			{
				data: {
					message: {
						content: [],
						id: "resp_stream_9",
						model: "claude-visible",
						role: "assistant",
						stop_reason: null,
						stop_sequence: null,
						type: "message",
						usage: {
							input_tokens: 0,
							output_tokens: 0,
						},
					},
					type: "message_start",
				},
				event: "message_start",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 0,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "一",
						type: "text_delta",
					},
					index: 0,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 0,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					content_block: {
						thinking: "",
						type: "thinking",
					},
					index: 1,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						thinking: "想",
						type: "thinking_delta",
					},
					index: 1,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 1,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					content_block: {
						text: "",
						type: "text",
					},
					index: 2,
					type: "content_block_start",
				},
				event: "content_block_start",
			},
			{
				data: {
					delta: {
						text: "二",
						type: "text_delta",
					},
					index: 2,
					type: "content_block_delta",
				},
				event: "content_block_delta",
			},
			{
				data: {
					index: 2,
					type: "content_block_stop",
				},
				event: "content_block_stop",
			},
			{
				data: {
					delta: {
						stop_reason: "end_turn",
						stop_sequence: null,
					},
					type: "message_delta",
					usage: {
						output_tokens: 0,
					},
				},
				event: "message_delta",
			},
			{
				data: {
					type: "message_stop",
				},
				event: "message_stop",
			},
		]);
	});
});
