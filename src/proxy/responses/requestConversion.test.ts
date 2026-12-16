import { ApiError } from "../../core/api/ApiError";
import { buildResponsesMessages, collectResponsesToolDeclarations } from "./requestConversion";
import { buildResponsesToolRegistry } from "./toolRegistry";

describe("Responses additional_tools", () => {
	test("合并顶层与 additional_tools 声明，后声明生效并保留首次位置", () => {
		const declarations = collectResponsesToolDeclarations({
			tools: [
				{ type: "function", name: "clock", description: "old", parameters: { type: "object" } },
				{
					type: "namespace",
					name: "functions",
					description: "first",
					tools: [{ type: "function", name: "wait", description: "Wait", parameters: { type: "object" } }],
				},
			],
			input: [
				{ type: "message", role: "user", content: "hi" },
				{
					type: "additional_tools",
					id: "at_1",
					role: "developer",
					tools: [
						{ type: "function", name: "clock", description: "new", parameters: { type: "object", properties: {} } },
						{
							type: "namespace",
							name: "functions",
							description: "second",
							tools: [
								{ type: "function", name: "wait", description: "Wait v2", parameters: { type: "object" } },
								{ type: "function", name: "cancel", description: "Cancel", parameters: { type: "object" } },
							],
						},
						{ type: "function", name: "search", description: "Search", parameters: { type: "object" } },
					],
				},
			],
		});

		expect(declarations.topLevel).toHaveLength(2);
		expect(declarations.hasTools).toBe(true);
		expect(declarations.effective).toEqual([
			{ type: "function", name: "clock", description: "new", parameters: { type: "object", properties: {} } },
			{
				type: "namespace",
				name: "functions",
				description: "first",
				tools: [
					{ type: "function", name: "wait", description: "Wait v2", parameters: { type: "object" } },
					{ type: "function", name: "cancel", description: "Cancel", parameters: { type: "object" } },
				],
			},
			{ type: "function", name: "search", description: "Search", parameters: { type: "object" } },
		]);

		const registry = buildResponsesToolRegistry(declarations);
		expect(registry.responsesTools).toEqual(declarations.topLevel);
		expect(registry.chatTools.map((tool) => (tool["function"] as Record<string, unknown>)["name"])).toEqual([
			"clock",
			"functions__wait",
			"functions__cancel",
			"search",
		]);
		expect(registry.toChatName("wait", "functions")).toBe("functions__wait");
	});

	test("additional_tools 条目缺少 tools 数组时报 400", () => {
		expect(() => collectResponsesToolDeclarations({ input: [{ type: "additional_tools" }] })).toThrow(
			"Invalid 'input[0].tools': expected an array",
		);
		expect(() => collectResponsesToolDeclarations({ input: [{ type: "additional_tools", tools: null }] })).toThrow(ApiError);
	});

	test("additional_tools 条目不会被当成 developer 消息", () => {
		const input = [
			{ type: "message", role: "user", content: "hi" },
			{ type: "additional_tools", role: "developer", tools: [{ type: "function", name: "clock" }] },
		];
		const registry = buildResponsesToolRegistry(collectResponsesToolDeclarations({ input }));

		expect(buildResponsesMessages(input, undefined, registry)).toEqual([{ role: "user", content: "hi" }]);
	});

	test("工具执行轨迹与上下文胶囊不进入 chat 消息", () => {
		const input = [
			{ type: "message", role: "user", content: "run" },
			{ type: "custom_tool_call", id: "ctc_1", call_id: "call_1", name: "exec", input: "await tools.wait()" },
			{ type: "custom_tool_call_output", call_id: "call_1", output: "done" },
			{ type: "web_search_call", id: "ws_1", status: "completed" },
			{ type: "tool_search_call", id: "tsc_1", status: "completed" },
			{ type: "tool_search_output", call_id: "call_search", output: "tools" },
			{ type: "compaction", encrypted_content: "capsule" },
			{ type: "message", role: "assistant", content: "ok" },
		];
		const registry = buildResponsesToolRegistry(collectResponsesToolDeclarations({ input }));

		expect(buildResponsesMessages(input, undefined, registry)).toEqual([
			{ role: "user", content: "run" },
			{ role: "assistant", content: "ok" },
		]);
	});
});
