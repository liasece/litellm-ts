import { isAnthropicBillingHeaderText, stripAnthropicBillingHeaderFromMessagesBody } from "./anthropicBillingHeader";

describe("Claude Code 计费头 system 块", () => {
	it("只把整条计费头文本认作计费头，不命中正文里的同名字符串", () => {
		expect(isAnthropicBillingHeaderText("x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;")).toBe(true);
		expect(isAnthropicBillingHeaderText("  x-anthropic-billing-header: cc_version=2.1.290.d63; cc_entrypoint=cli; cch=abcde;\n")).toBe(
			true,
		);
		expect(isAnthropicBillingHeaderText("x-anthropic-billing-header: 只是提到这个名字\n第二行")).toBe(false);
		expect(isAnthropicBillingHeaderText("前一句 x-anthropic-billing-header: cc_version=1;")).toBe(false);
		expect(isAnthropicBillingHeaderText("普通的 system 提示")).toBe(false);
	});

	it("字符串 system 整条是计费头时删除字段，且不改原请求体", () => {
		const original: Record<string, unknown> = {
			model: "claude",
			system: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;\n",
			messages: [{ role: "user", content: "hi" }],
		};
		const stripped = stripAnthropicBillingHeaderFromMessagesBody(original);
		expect(stripped).not.toHaveProperty("system");
		expect(stripped["messages"]).toBe(original["messages"]);
		expect(original["system"]).toBe("x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;\n");
	});

	it("从 system 数组只删计费头，保留其它块的顺序与 cache_control", () => {
		const cached = { type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } };
		const trailing = { type: "text", text: "按公司规则回答" };
		const original: Record<string, unknown> = {
			system: [
				{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;" },
				cached,
				trailing,
				{ type: "image", source: { type: "url", url: "https://example.com/a.png" } },
			],
			messages: [{ role: "user", content: [{ type: "text", text: "x-anthropic-billing-header: 正文里不删" }] }],
		};
		const stripped = stripAnthropicBillingHeaderFromMessagesBody(original);
		expect(stripped["system"]).toEqual([
			cached,
			trailing,
			{ type: "image", source: { type: "url", url: "https://example.com/a.png" } },
		]);
		expect((stripped["system"] as unknown[])[0]).toBe(cached);
		expect((original["system"] as unknown[]).length).toBe(4);
		expect(stripped["messages"]).toBe(original["messages"]);
	});

	it("没有匹配时原样返回；全部删空时删除 system 字段", () => {
		const untouched: Record<string, unknown> = { system: [{ type: "text", text: "规则" }], messages: [] };
		expect(stripAnthropicBillingHeaderFromMessagesBody(untouched)).toBe(untouched);
		const onlyHeader: Record<string, unknown> = {
			system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;" }],
			max_tokens: 10,
		};
		const stripped = stripAnthropicBillingHeaderFromMessagesBody(onlyHeader);
		expect(stripped).toEqual({ max_tokens: 10 });
	});
});
