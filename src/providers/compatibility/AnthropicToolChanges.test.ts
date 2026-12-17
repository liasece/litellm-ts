/** Anthropic Messages 对话中途工具变更的上游兼容降级测试。 */

import { applyAnthropicMessagesCompatibility } from "./AnthropicMessagesCompatibility";
import { applyAnthropicToolChangeCompatibility } from "./AnthropicToolChanges";

function definition(name: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { name, description: `${name} description`, input_schema: { type: "object", properties: {} }, ...extra };
}

function addition(name: string): Record<string, unknown> {
	return { type: "tool_addition", tool: { type: "tool_definition", definition: definition(name) } };
}

function system(content: unknown[]): Record<string, unknown> {
	return { role: "system", content };
}

describe("applyAnthropicToolChangeCompatibility", () => {
	it("DeepSeek reference：内联定义提升到顶层，块改为引用并延迟到原位置加载", () => {
		const inline = addition("mcp__claude-vscode__suggestSession");
		const body = {
			model: "deepseek-v4-flash",
			system: [{ type: "text", text: "You are Claude Code." }],
			tools: [definition("Read")],
			messages: [
				{ role: "user", content: "hi" },
				system([{ type: "text", text: "The following tools just became available." }, inline]),
			],
		};
		const originalSystem = body.messages[1];

		const result = applyAnthropicToolChangeCompatibility(body, "reference");
		const resultMessages = result.messages as unknown[];

		expect(result.tools).toEqual([definition("Read"), { ...definition("mcp__claude-vscode__suggestSession"), defer_loading: true }]);
		expect(resultMessages[1]).toEqual({
			role: "system",
			content: [
				{ type: "text", text: "The following tools just became available." },
				{ type: "tool_addition", tool: { type: "tool_reference", name: "mcp__claude-vscode__suggestSession" } },
			],
		});
		expect(body.tools).toHaveLength(1);
		expect(body.messages[1]).toBe(originalSystem);
		expect(inline["tool"]).toEqual({ type: "tool_definition", definition: definition("mcp__claude-vscode__suggestSession") });
	});

	it("顶层已有同名工具时不重复声明，重复的内联定义只补一次", () => {
		const body = {
			tools: [definition("Read"), definition("Edit", { description: "custom" })],
			messages: [system([addition("Read"), addition("Edit"), addition("Edit"), addition("New")])],
		};

		const result = applyAnthropicToolChangeCompatibility(body, "reference");

		expect(result.tools).toEqual([
			definition("Read"),
			definition("Edit", { description: "custom" }),
			{ ...definition("New"), defer_loading: true },
		]);
		expect(result.messages).toEqual([
			{
				role: "system",
				content: [
					{ type: "tool_addition", tool: { type: "tool_reference", name: "Read" } },
					{ type: "tool_addition", tool: { type: "tool_reference", name: "Edit" } },
					{ type: "tool_addition", tool: { type: "tool_reference", name: "Edit" } },
					{ type: "tool_addition", tool: { type: "tool_reference", name: "New" } },
				],
			},
		]);
	});

	it("提升的定义带 defer_loading 时去掉 cache_control", () => {
		const inline = addition("New");
		(inline["tool"] as Record<string, Record<string, unknown>>)["definition"]!["cache_control"] = { type: "ephemeral" };

		const result = applyAnthropicToolChangeCompatibility({ tools: [definition("Read")], messages: [system([inline])] }, "reference");
		const tools = result.tools as Array<Record<string, unknown>>;

		expect(tools[1]).toEqual({ ...definition("New"), defer_loading: true });
	});

	it("全为延迟加载时把第一个补入工具改为立即可用，且删除 tool_removal", () => {
		const body = {
			tools: [{ ...definition("Read"), defer_loading: true }],
			messages: [
				system([
					{ type: "tool_removal", tool: { type: "tool_reference", name: "Read" } },
					addition("New"),
					{ type: "text", text: "keep" },
				]),
			],
		};

		const result = applyAnthropicToolChangeCompatibility(body, "reference");
		const tools = result.tools as Array<Record<string, unknown>>;

		expect(tools[0]?.["defer_loading"]).toBe(true);
		expect(tools[1]).toEqual(definition("New"));
		expect(result.messages).toEqual([
			system([
				{ type: "tool_addition", tool: { type: "tool_reference", name: "New" } },
				{ type: "text", text: "keep" },
			]),
		]);
	});

	it("MiniMax strip：删除变更块、提前提供工具，并移除顶层 defer_loading", () => {
		const body = {
			tools: [{ ...definition("Read"), defer_loading: true }, definition("Edit")],
			messages: [
				{ role: "user", content: "hi" },
				system([
					{ type: "text", text: "tools" },
					addition("New"),
					{ type: "tool_addition", tool: { type: "tool_reference", name: "Read" } },
				]),
				system([{ type: "tool_removal", tool: { type: "tool_reference", name: "Read" } }]),
			],
		};

		const result = applyAnthropicToolChangeCompatibility(body, "strip");

		expect(result.tools).toEqual([definition("Read"), definition("Edit"), definition("New")]);
		expect(result.messages).toEqual([{ role: "user", content: "hi" }, system([{ type: "text", text: "tools" }])]);
	});

	it("没有命中时不复制 body；没有 messages 时原样返回", () => {
		const body = { model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] };
		expect(applyAnthropicToolChangeCompatibility(body, "reference")).toBe(body);

		const noMessages = { model: "deepseek-v4-flash" };
		expect(applyAnthropicToolChangeCompatibility(noMessages, "strip")).toBe(noMessages);
	});
});

describe("applyAnthropicMessagesCompatibility 的开关", () => {
	const body = {
		model: "upstream-model",
		tools: [definition("Read")],
		messages: [system([addition("New")])],
	};

	it("未声明能力时不做工具变更降级", () => {
		expect(applyAnthropicMessagesCompatibility(body, "claude-opus-5", undefined)).toEqual(body);
	});

	it("声明了 reference 的出口才按 DeepSeek 形态降级", () => {
		const result = applyAnthropicMessagesCompatibility(body, "deepseek-v4-flash", { toolChanges: "reference" });

		expect(result.messages).toEqual([system([{ type: "tool_addition", tool: { type: "tool_reference", name: "New" } }])]);
		expect(result.tools).toEqual([definition("Read"), { ...definition("New"), defer_loading: true }]);
	});

	it("声明了 strip 的出口删除整个变更块", () => {
		const result = applyAnthropicMessagesCompatibility(body, "minimax-m4", { toolChanges: "strip" });

		expect(result.messages).toEqual([]);
		expect(result.tools).toEqual([definition("Read"), definition("New")]);
	});
});
