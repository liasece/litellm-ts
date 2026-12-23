/** 目标上游不能解密 encrypted_content 时的 input 改写。 */

import { stripEncryptedReasoningContent } from "./EncryptedReasoningReplay";

describe("stripEncryptedReasoningContent", () => {
	it("只删 reasoning/compaction 项的密文，保留 summary 与其它项", () => {
		const input = [
			{
				type: "reasoning",
				id: "rs_1",
				summary: [{ type: "summary_text", text: "上一轮的结论" }],
				encrypted_content: "gAAAA-foreign",
			},
			{ type: "compaction", id: "cmp_1", encrypted_content: "Q-PaDg-foreign" },
			{ role: "user", content: "继续" },
			{ type: "function_call", call_id: "c1", name: "apply_patch", arguments: "{}" },
		];
		const body = { model: "qwen4-35b-a3b", input: input, include: ["reasoning.encrypted_content"] };
		const result = stripEncryptedReasoningContent(body);
		expect(result.input).toEqual([
			{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "上一轮的结论" }] },
			{ type: "compaction", id: "cmp_1" },
			{ role: "user", content: "继续" },
			{ type: "function_call", call_id: "c1", name: "apply_patch", arguments: "{}" },
		]);
		// 其它字段原样保留：客户端仍在要求加密内容，目标忽略即可。
		expect(result.include).toEqual(["reasoning.encrypted_content"]);
	});

	it("不改动入参，调用方共享的历史数组保持原样", () => {
		const reasoning = { type: "reasoning", encrypted_content: "gAAAA-foreign" };
		const input = [reasoning];
		stripEncryptedReasoningContent({ input: input });
		expect(input[0]).toBe(reasoning);
		expect(reasoning).toHaveProperty("encrypted_content", "gAAAA-foreign");
	});

	it("没有可删字段时返回同一对象", () => {
		const body = { input: [{ role: "user", content: "hi" }] };
		expect(stripEncryptedReasoningContent(body)).toBe(body);
		expect(stripEncryptedReasoningContent({ input: "hi" })).toEqual({ input: "hi" });
	});

	it("不碰类型不是 reasoning/compaction 的同名字段", () => {
		const body = { input: [{ type: "message", encrypted_content: "keep-me" }] };
		expect(stripEncryptedReasoningContent(body)).toBe(body);
	});
});
