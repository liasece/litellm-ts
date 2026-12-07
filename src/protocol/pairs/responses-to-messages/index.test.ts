/**
 * Responses ↔ Messages 直转模块的行为测试。
 *
 * 期望值由旧 IR 管线现跑生成：时钟固定成同一个时刻，上游给的 ID 都带固定前缀，所以断言里
 * 不需要再做随机值归一化。测试只 import 新模块，用来锁住重构前后逐字段一致；旧管线的对照
 * 只在生成阶段发生。
 *
 * 覆盖点按「两侧表达能力不对称的地方」挑：请求方向的系统提示合并、工具定义与调用/结果配对、
 * 图片与文件的双向编码、推理项与 thinking 块、以及三处不能直译的取舍（max_tokens 缺省、
 * 结构化输出降级、思考开启时丢弃采样参数）；响应方向的输出项顺序与共用序号、用量合并、
 * 结束原因到状态与 incomplete_details 的映射；流式方向的开场帧、正文增量、工具参数增量、
 * 推理增量与终止帧。
 */

import type { ProtocolEvent } from "../../types";
import { responsesToMessages } from "./index";

/** 测试用的模型映射。 */
const context = { model: "client-model", upstreamModel: "upstream-model" };

beforeEach(() => {
	// 响应里的 created_at / completed_at 都取当前秒，固定时钟后断言才能写死。
	jest.spyOn(Date, "now").mockReturnValue(1700000000000);
});

afterEach(() => {
	jest.restoreAllMocks();
});

/**
 * 跑完整条上游流并在末尾冲刷。
 * @param events - 上游事件
 */
function runStream(events: ProtocolEvent[]): ProtocolEvent[] {
	const translator = responsesToMessages.stream(context);
	const outgoing: ProtocolEvent[] = [];
	for (const event of events) {
		outgoing.push(...translator.push(event));
	}
	outgoing.push(...translator.flush());
	return outgoing;
}

describe("responses → messages request", () => {
	it("纯文本输入落成 user 文本块，并补默认 max_tokens", () => {
		expect(responsesToMessages.request({ model: "client-model", input: "hello" }, context)).toEqual({
			model: "upstream-model",
			max_tokens: 32000,
			messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }],
			stream: false,
		});
	});

	it("instructions 与 developer 消息合并成 system 数组", () => {
		// 两处系统内容都进 system 字段，顺序按 instructions 优先；它们不占 messages 的位置。
		const body: Record<string, unknown> = {
			model: "client-model",
			instructions: "be terse",
			input: [
				{ type: "message", role: "developer", content: "follow the rules" },
				{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
			],
		};
		expect(responsesToMessages.request(body, context)).toEqual({
			model: "upstream-model",
			max_tokens: 32000,
			messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
			system: [
				{ type: "text", text: "be terse" },
				{ type: "text", text: "follow the rules" },
			],
			stream: false,
		});
	});

	it("工具定义、函数调用与函数结果落成配对的 tool_use / tool_result", () => {
		const body: Record<string, unknown> = {
			model: "client-model",
			max_output_tokens: 512,
			tools: [
				{
					type: "function",
					name: "get_weather",
					description: "look up",
					parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
					strict: true,
				},
			],
			tool_choice: "required",
			input: [
				{ type: "message", role: "user", content: "weather?" },
				{ type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
				{ type: "function_call_output", call_id: "call_1", output: "sunny" },
			],
		};
		expect(responsesToMessages.request(body, context)).toEqual({
			model: "upstream-model",
			max_tokens: 512,
			messages: [
				{ role: "user", content: [{ type: "text", text: "weather?" }] },
				{
					role: "assistant",
					content: [{ type: "tool_use", id: "call_1", name: "get_weather", input: { city: "Paris" } }],
				},
				{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "sunny" }] },
			],
			tools: [
				{
					name: "get_weather",
					description: "look up",
					input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
					strict: true,
				},
			],
			tool_choice: { type: "any" },
			stream: false,
		});
	});

	it("内联图片与文件拆成 base64 来源的 image / document 块", () => {
		const body: Record<string, unknown> = {
			model: "client-model",
			input: [
				{
					type: "message",
					role: "user",
					content: [
						{ type: "input_image", image_url: "data:image/png;base64,QUJD" },
						{ type: "input_file", filename: "spec.pdf", file_data: "data:application/pdf;base64,UFJPSg==" },
					],
				},
			],
		};
		expect(responsesToMessages.request(body, context)).toEqual({
			model: "upstream-model",
			max_tokens: 32000,
			messages: [
				{
					role: "user",
					content: [
						{ type: "image", source: { type: "base64", media_type: "image/png", data: "QUJD" } },
						{
							type: "document",
							source: { type: "base64", media_type: "application/pdf", data: "UFJPSg==" },
							title: "spec.pdf",
						},
					],
				},
			],
			stream: false,
		});
	});

	it("推理项的摘要与签名回放成 thinking 块，并换算思考预算", () => {
		const body: Record<string, unknown> = {
			model: "client-model",
			reasoning: { effort: "high" },
			input: [
				{ type: "message", role: "user", content: "plan it" },
				{ type: "reasoning", summary: [{ type: "summary_text", text: "step one" }], encrypted_content: "sig-1" },
			],
		};
		expect(responsesToMessages.request(body, context)).toEqual({
			model: "upstream-model",
			max_tokens: 32000,
			messages: [
				{ role: "user", content: [{ type: "text", text: "plan it" }] },
				{ role: "assistant", content: [{ type: "thinking", thinking: "step one", signature: "sig-1" }] },
			],
			stream: false,
			thinking: { type: "enabled", budget_tokens: 16384 },
		});
	});

	it("思考开启时抬高 max_tokens 且不写采样参数", () => {
		// minimal 预算 1024 加上 1024 的余量超过请求的 1200，所以 max_tokens 被抬到 2048；
		// 思考开启时 Anthropic 拒绝自定义采样参数，temperature/top_p 因此不出现。
		const body: Record<string, unknown> = {
			model: "client-model",
			max_output_tokens: 1200,
			temperature: 0.3,
			top_p: 0.7,
			reasoning: { effort: "minimal" },
			metadata: { user_id: "user-9" },
			stream: true,
			input: [{ type: "message", role: "user", content: "count" }],
		};
		expect(responsesToMessages.request(body, context)).toEqual({
			model: "upstream-model",
			max_tokens: 2048,
			messages: [{ role: "user", content: [{ type: "text", text: "count" }] }],
			stream: true,
			metadata: { user_id: "user-9" },
			thinking: { type: "enabled", budget_tokens: 1024 },
		});
	});

	it("结构化输出格式降级成单条 system 文本", () => {
		const body: Record<string, unknown> = {
			model: "client-model",
			text: { format: { type: "json_schema", name: "answer", schema: { type: "object", properties: { n: { type: "number" } } } } },
			input: "give me n",
		};
		expect(responsesToMessages.request(body, context)).toEqual({
			model: "upstream-model",
			max_tokens: 32000,
			messages: [{ role: "user", content: [{ type: "text", text: "give me n" }] }],
			system: 'Respond only with valid JSON that conforms to this JSON schema:\n{"type":"object","properties":{"n":{"type":"number"}}}',
			stream: false,
		});
	});
});

describe("messages → responses response", () => {
	it("纯文本响应摊成一个 message 输出项并合并用量", () => {
		const body: Record<string, unknown> = {
			id: "msg_1",
			type: "message",
			role: "assistant",
			model: "upstream-model",
			content: [{ type: "text", text: "Hello there" }],
			stop_reason: "end_turn",
			usage: { input_tokens: 7, output_tokens: 3 },
		};
		expect(responsesToMessages.response(body, context)).toEqual({
			id: "resp_msg_1",
			object: "response",
			created_at: 1700000000,
			completed_at: 1700000000,
			status: "completed",
			error: null,
			incomplete_details: null,
			instructions: null,
			model: "client-model",
			output: [
				{
					id: "resp_msg_1_message_0",
					type: "message",
					status: "completed",
					role: "assistant",
					content: [{ type: "output_text", annotations: [], logprobs: [], text: "Hello there" }],
				},
			],
			parallel_tool_calls: true,
			previous_response_id: null,
			reasoning: { effort: null, summary: null },
			store: false,
			temperature: 1,
			text: { format: { type: "text" } },
			tool_choice: "auto",
			tools: [],
			top_p: 1,
			truncation: "disabled",
			usage: {
				input_tokens: 7,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens: 3,
				output_tokens_details: { reasoning_tokens: 0 },
				total_tokens: 10,
			},
			user: null,
			metadata: {},
		});
	});

	it("推理、正文与工具调用按固定顺序摊成三类输出项，序号共用同一计数", () => {
		const body: Record<string, unknown> = {
			id: "msg_2",
			type: "message",
			role: "assistant",
			model: "upstream-model",
			content: [
				{ type: "thinking", thinking: "look up the weather", signature: "sig-2" },
				{ type: "text", text: "Let me check." },
				{ type: "tool_use", id: "toolu_9", name: "get_weather", input: { city: "Paris" } },
			],
			stop_reason: "tool_use",
			usage: { input_tokens: 20, output_tokens: 12, cache_read_input_tokens: 5 },
		};
		const result = responsesToMessages.response(body, context);
		expect(result["output"]).toEqual([
			{
				id: "resp_msg_2_reasoning_0",
				type: "reasoning",
				status: "completed",
				summary: [{ type: "summary_text", text: "look up the weather" }],
				encrypted_content: "sig-2",
			},
			{
				id: "resp_msg_2_message_1",
				type: "message",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", annotations: [], logprobs: [], text: "Let me check." }],
			},
			{
				id: "resp_msg_2_function_2",
				type: "function_call",
				status: "completed",
				call_id: "toolu_9",
				name: "get_weather",
				arguments: '{"city":"Paris"}',
			},
		]);
		// 缓存命中要加回输入，再单独写进 input_tokens_details，否则总量对不上。
		expect(result["usage"]).toEqual({
			input_tokens: 25,
			input_tokens_details: { cached_tokens: 5 },
			output_tokens: 12,
			output_tokens_details: { reasoning_tokens: 0 },
			total_tokens: 37,
		});
		expect(result["status"]).toBe("completed");
	});

	it("max_tokens 结束原因落成 incomplete 与 max_output_tokens", () => {
		const body: Record<string, unknown> = {
			id: "msg_3",
			content: [{ type: "text", text: "truncated" }],
			stop_reason: "max_tokens",
			usage: { input_tokens: 4, output_tokens: 6 },
		};
		const result = responsesToMessages.response(body, context);
		expect(result["status"]).toBe("incomplete");
		expect(result["completed_at"]).toBeNull();
		expect(result["incomplete_details"]).toEqual({ reason: "max_output_tokens" });
	});

	it("拒绝结束原因落成 incomplete 与 content_filter", () => {
		const body: Record<string, unknown> = {
			id: "msg_4",
			content: [{ type: "text", text: "not allowed" }],
			stop_reason: "refusal",
			usage: { input_tokens: 2, output_tokens: 2 },
		};
		const result = responsesToMessages.response(body, context);
		expect(result["status"]).toBe("incomplete");
		expect(result["incomplete_details"]).toEqual({ reason: "content_filter" });
		// 拒答在 Responses 的 message 项里没有独立块位，正文原样保留为 output_text。
		expect(result["output"]).toEqual([
			{
				id: "resp_msg_4_message_0",
				type: "message",
				status: "completed",
				role: "assistant",
				content: [{ type: "output_text", annotations: [], logprobs: [], text: "not allowed" }],
			},
		]);
	});

	it("错误载荷按 Responses 的错误结构外发", () => {
		expect(responsesToMessages.response({ type: "error", error: { type: "overloaded_error", message: "busy" } }, context)).toEqual({
			error: { code: "overloaded_error", message: "busy", param: null },
		});
	});
});

describe("messages → responses stream", () => {
	it("正文增量走 output_text.delta，收尾发 response.completed", () => {
		const events = runStream([
			{
				data: {
					type: "message_start",
					message: { id: "msg_1", model: "upstream-model", usage: { input_tokens: 10, output_tokens: 1 } },
				},
			},
			{ data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
			{ data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } } },
			{ data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } } },
			{ data: { type: "content_block_stop", index: 0 } },
			{
				data: {
					type: "message_delta",
					delta: { stop_reason: "end_turn", stop_sequence: null },
					usage: { output_tokens: 5 },
				},
			},
			{ data: { type: "message_stop" } },
		]);
		expect(events.map((event) => event.event)).toEqual([
			"response.created",
			"response.in_progress",
			"response.output_item.added",
			"response.content_part.added",
			"response.output_text.delta",
			"response.output_text.delta",
			"response.output_text.done",
			"response.content_part.done",
			"response.output_item.done",
			"response.completed",
		]);
		const deltas = events.filter((event) => event.event === "response.output_text.delta");
		expect(deltas.map((event) => (event.data as Record<string, unknown>)["delta"])).toEqual(["Hel", "lo"]);
		const terminal = events.at(-1)!;
		expect((terminal.data as Record<string, unknown>)["type"]).toBe("response.completed");
		const response = (terminal.data as Record<string, unknown>)["response"] as Record<string, unknown>;
		expect(response["id"]).toBe("resp_msg_1");
		expect(response["status"]).toBe("completed");
		// 用量取分片最大值合并：输入只有 message_start 给过，输出被 message_delta 抬高。
		expect(response["usage"]).toEqual({
			input_tokens: 10,
			input_tokens_details: { cached_tokens: 0 },
			output_tokens: 5,
			output_tokens_details: { reasoning_tokens: 0 },
			total_tokens: 15,
		});
	});

	it("工具参数分片走 function_call_arguments.delta，结束帧带完整参数", () => {
		const events = runStream([
			{
				data: {
					type: "message_start",
					message: { id: "msg_2", model: "upstream-model", usage: { input_tokens: 10, output_tokens: 1 } },
				},
			},
			{
				data: {
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id: "toolu_9", name: "get_weather", input: {} },
				},
			},
			{ data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"city":' } } },
			{ data: { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '"Paris"}' } } },
			{ data: { type: "content_block_stop", index: 0 } },
			{ data: { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 5 } } },
			{ data: { type: "message_stop" } },
		]);
		const added = events.find((event) => event.event === "response.output_item.added")!;
		expect((added.data as Record<string, unknown>)["item"]).toEqual({
			id: "resp_msg_2_function_0",
			type: "function_call",
			status: "in_progress",
			call_id: "toolu_9",
			name: "get_weather",
			arguments: "",
		});
		const deltas = events.filter((event) => event.event === "response.function_call_arguments.delta");
		expect(deltas.map((event) => (event.data as Record<string, unknown>)["delta"])).toEqual(['{"city":', '"Paris"}']);
		const done = events.find(
			(event) => event.event === "response.output_item.done" && (event.data as Record<string, unknown>)["output_index"] === 0,
		)!;
		expect(((done.data as Record<string, unknown>)["item"] as Record<string, unknown>)["arguments"]).toBe('{"city":"Paris"}');
		const terminal = events.at(-1)!;
		expect((terminal.data as Record<string, unknown>)["type"]).toBe("response.completed");
	});

	it("思考增量与签名分别落成 reasoning 增量与 encrypted_content", () => {
		const events = runStream([
			{
				data: {
					type: "message_start",
					message: { id: "msg_3", model: "upstream-model", usage: { input_tokens: 8, output_tokens: 0 } },
				},
			},
			{ data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } } },
			{ data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } } },
			{ data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-3" } } },
			{ data: { type: "content_block_stop", index: 0 } },
			{ data: { type: "content_block_start", index: 1, content_block: { type: "text", text: "done" } } },
			{ data: { type: "content_block_stop", index: 1 } },
			{ data: { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } } },
			{ data: { type: "message_stop" } },
		]);
		const deltas = events.filter((event) => event.event === "response.reasoning_summary_text.delta");
		expect(deltas.map((event) => (event.data as Record<string, unknown>)["delta"])).toEqual(["plan"]);
		const terminal = events.at(-1)!;
		const response = (terminal.data as Record<string, unknown>)["response"] as Record<string, unknown>;
		expect((response["output"] as Record<string, unknown>[]).map((item) => item["type"])).toEqual(["reasoning", "message"]);
		expect((response["output"] as Record<string, unknown>[])[0]).toEqual({
			id: "resp_msg_3_reasoning_0",
			type: "reasoning",
			status: "completed",
			summary: [{ type: "summary_text", text: "plan" }],
			encrypted_content: "sig-3",
		});
		expect((response["output"] as Record<string, unknown>[])[1]).toEqual({
			id: "resp_msg_3_message_1",
			type: "message",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", annotations: [], logprobs: [], text: "done" }],
		});
	});
});
