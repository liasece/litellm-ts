/**
 * 回归：Responses Lite 声明放在 additional_tools，且 namespace 内的 custom 工具
 * 需要在 Chat 上游保真往返。这里从入口 Responses body 出发，覆盖请求、历史、
 * 非流式与流式响应四条路径；修复前 CLIProxyAPI 已展示过同样的转换策略。
 */

import { responsesToChat } from "./index";
import type { ProtocolEvent, TranslationContext } from "../../types";

const namespaceTool = {
	type: "namespace",
	name: "functions",
	description: "runner namespace",
	tools: [
		{ type: "function", name: "wait", description: "wait", parameters: { type: "object", properties: {} } },
		{ type: "custom", name: "exec", description: "run free text", format: { type: "text" } },
	],
};
const toolBody: Record<string, unknown> = {
	model: "m",
	input: [
		{
			type: "message",
			role: "user",
			content: [{ type: "input_text", text: "run" }],
		},
		{ type: "additional_tools", tools: [namespaceTool] },
	],
};
const requestContext: TranslationContext = { model: "m", upstreamModel: "up", requestBody: toolBody };

describe("Responses→Chat：additional_tools / namespace / custom", () => {
	test("请求把 additional_tools 中的 namespace 与 custom 转成 chat function，并从消息里移除声明项", () => {
		const out = responsesToChat.request(toolBody, requestContext);
		expect(out.messages).toEqual([{ role: "user", content: "run" }]);
		expect(out.tools).toEqual(expect.any(Array));
		const tools = out.tools as Record<string, unknown>[];
		expect(tools.map((tool) => (tool.function as Record<string, unknown>).name)).toEqual(["functions__wait", "functions__exec"]);
		const exec = tools.find((tool) => (tool.function as Record<string, unknown>).name === "functions__exec")!;
		const fn = exec.function as Record<string, unknown>;
		expect(fn.parameters).toMatchObject({
			type: "object",
			properties: { input: { type: "string" } },
			required: ["input"],
		});
		expect(fn.description).toContain("run free text");
	});

	test("历史 custom_tool_call 包装成 chat 参数，custom_tool_call_output 与调用配对", () => {
		const body = {
			model: "m",
			tools: [namespaceTool],
			input: [
				{ type: "message", role: "user", content: "run" },
				{ type: "custom_tool_call", call_id: "call_1", name: "exec", namespace: "functions", input: "text(1)" },
				{ type: "custom_tool_call_output", call_id: "call_1", output: "ok" },
			],
		};
		const out = responsesToChat.request(body, requestContext);
		expect(out.messages).toEqual([
			{ role: "user", content: "run" },
			{
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: "call_1",
						type: "function",
						function: { name: "functions__exec", arguments: JSON.stringify({ input: "text(1)" }) },
					},
				],
			},
			{ role: "tool", tool_call_id: "call_1", content: "ok" },
		]);
	});

	test("tool_choice 指向 custom / namespace 工具时改写到同一 chat 名字", () => {
		const out = responsesToChat.request(
			{ ...toolBody, tool_choice: { type: "function", name: "exec", namespace: "functions" } },
			requestContext,
		);
		expect(out.tool_choice).toEqual({ type: "function", function: { name: "functions__exec" } });
	});

	test("非流式 chat function_call 被还原成 custom_tool_call + input（而非 arguments）", () => {
		const res = responsesToChat.response(
			{
				id: "chatcmpl_1",
				object: "chat.completion",
				choices: [
					{
						index: 0,
						message: {
							role: "assistant",
							content: null,
							tool_calls: [
								{
									id: "call_1",
									type: "function",
									function: { name: "functions__exec", arguments: JSON.stringify({ input: "text(1)" }) },
								},
							],
						},
						finish_reason: "tool_calls",
					},
				],
			},
			requestContext,
		);
		const output = res.output as Record<string, unknown>[];
		expect(output).toEqual([
			expect.objectContaining({
				type: "custom_tool_call",
				name: "exec",
				namespace: "functions",
				call_id: "call_1",
				input: "text(1)",
			}),
		]);
		expect(output[0]).not.toHaveProperty("arguments");
	});

	test("流式响应不发 function_call_arguments，而是 custom_tool_call_input.done + custom output_item", () => {
		const translator = responsesToChat.stream(requestContext);
		const chatChunk = (delta: Record<string, unknown>, finish_reason: string | null = null): ProtocolEvent => ({
			data: {
				id: "chatcmpl_1",
				object: "chat.completion.chunk",
				choices: [{ index: 0, delta, finish_reason }],
			},
		});
		const events = [
			...translator.push(chatChunk({ role: "assistant" })),
			...translator.push(
				chatChunk({
					tool_calls: [
						{
							index: 0,
							id: "call_1",
							type: "function",
							function: { name: "functions__exec", arguments: "" },
						},
					],
				}),
			),
			...translator.push(
				chatChunk({
					tool_calls: [{ index: 0, function: { arguments: JSON.stringify({ input: "text(1)" }) } }],
				}),
			),
			...translator.push(chatChunk({}, "tool_calls")),
			...translator.flush(),
		] as ProtocolEvent[];
		const payloads = events.map((event) => event.data as Record<string, unknown>);
		expect(payloads.some((payload) => payload.type === "response.function_call_arguments.delta")).toBe(false);
		expect(payloads.some((payload) => payload.type === "response.function_call_arguments.done")).toBe(false);

		const added = payloads.find((payload) => payload.type === "response.output_item.added")!;
		expect(added.item).toMatchObject({
			type: "custom_tool_call",
			name: "exec",
			namespace: "functions",
			call_id: "call_1",
			input: "",
		});
		const inputDone = payloads.find((payload) => payload.type === "response.custom_tool_call_input.done")!;
		expect(inputDone).toMatchObject({
			input: "text(1)",
			item_id: (added.item as Record<string, unknown>).id,
		});
		const done = payloads.find((payload) => payload.type === "response.output_item.done")!;
		expect(done.item).toMatchObject({
			type: "custom_tool_call",
			name: "exec",
			namespace: "functions",
			call_id: "call_1",
			input: "text(1)",
		});
		const completed = payloads.find((payload) => payload.type === "response.completed")!;
		expect(((completed.response as Record<string, unknown>).output as Record<string, unknown>[])[0]).toMatchObject({
			type: "custom_tool_call",
			input: "text(1)",
		});
	});
});
