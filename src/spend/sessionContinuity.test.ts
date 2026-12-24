import {
	describeSessionMessages,
	isDshClient,
	isDshPrunedToolMessage,
	isPrunedToolContinuation,
	sessionCheckpointId,
	summaryResponseId,
} from "./sessionContinuity";

const user = (content: unknown) => ({ role: "user", content });
const text = (value: string) => ({ type: "input_text", text: value });
const note = "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.";
const instruction =
	"You are performing a CONTEXT CHECKPOINT COMPACTION.\n- Output only the checkpoint text: do not call any tool.\n<compacted-summary>";
const summary = "first line\nsecond line";

describe("session checkpoints", () => {
	it("only recognizes a Harness agent in the downstream headers", () => {
		expect(isDshClient({ headers: { "user-agent": "deepseek-harness/1.2.3" } })).toBe(true);
		expect(isDshClient({ headers: { "User-Agent": "DeepSeek Harness Desktop" } })).toBe(true);
		expect(isDshClient({ body: { "user-agent": "deepseek-harness" } })).toBe(false);
	});
	it("matches the landed checkpoint against only the final assistant text, independent of block framing", () => {
		const checkpoint = user([text(note + "\n\n<compacted-summary>"), text("\n" + summary), text("</compacted-summary>")]);
		const result = describeSessionMessages([{ role: "developer", content: "rules" }, checkpoint, user("continue")], true);
		const id = summaryResponseId({
			output: [
				{ role: "assistant", content: [{ type: "output_text", text: "intermediate" }] },
				{ type: "reasoning", summary: [text("thinking")] },
				{ role: "assistant", content: [{ type: "output_text", text: "first line\r\nsecond line" }] },
			],
			output_text: "intermediate\n" + summary,
		});
		expect(result).toMatchObject({ kind: "main", checkpoint: id, checkpointIndex: 1, checkpointKind: "dsh" });
		expect(id).toBe(sessionCheckpointId(summary));
		expect(id).toBe(summaryResponseId({ choices: [{ message: { content: summary } }] }));
		expect(id).toBe(
			summaryResponseId({
				content: [
					{ type: "thinking", thinking: "private" },
					{ type: "text", text: summary },
				],
			}),
		);
		expect(describeSessionMessages([checkpoint], false).checkpoint).toBeUndefined();
		expect(describeSessionMessages([user("<compacted-summary>quoted</compacted-summary>")], true).checkpoint).toBeUndefined();
	});
	it("recognizes only the final user directive and does not confuse the summary instruction with its result", () => {
		const messages = [user("task"), user([text(instruction)])];
		expect(describeSessionMessages(messages, true)).toEqual({ kind: "summary", hasPrunedToolResult: false });
		expect(describeSessionMessages([...messages, user("continue")], true).kind).toBe("main");
		expect(describeSessionMessages(messages, false).kind).toBe("main");
		const suggest = user(
			'请根据上面的对话，给出最多 2 条我接下来最可能发送的消息候选，按可能性从高到低排列。\n只输出 JSON：{"suggestions":["候选一","候选二"]}',
		);
		expect(describeSessionMessages([suggest], true).kind).toBe("suggestion");
		expect(describeSessionMessages([suggest], false).kind).toBe("main");
	});
	it("ties a Codex compaction only to its matching opaque payload", () => {
		const item = { type: "compaction", encrypted_content: "opaque-test-content" };
		const id = summaryResponseId({ output: [item] });
		expect(id).toBeDefined();
		expect(describeSessionMessages([item], false)).toMatchObject({ checkpoint: id, checkpointKind: "codex" });
		expect(describeSessionMessages([{ ...item, type: "reasoning" }], false).checkpoint).toBeUndefined();
		expect(describeSessionMessages([{ ...item, encrypted_content: "" }], false).checkpoint).toBeUndefined();
	});
});

describe("Harness tool result pruning", () => {
	const original = "🌍start" + "output".repeat(1600) + "end";
	const pruned = "🌍start\n\n[... tool result middle pruned ...]\n\nend";
	const tool = (content: string, id = "call") => ({ role: "tool", tool_call_id: id, content });
	it("requires the same call and exact surviving head and tail, never treating a user quote as a result", () => {
		expect(isPrunedToolContinuation(tool(original), tool(pruned))).toBe(true);
		expect(isPrunedToolContinuation(tool(original), tool(pruned, "different"))).toBe(false);
		expect(isPrunedToolContinuation(tool(original), tool(pruned + "x"))).toBe(false);
		expect(isPrunedToolContinuation(tool(original), tool("x" + pruned))).toBe(false);
		expect(isPrunedToolContinuation(tool(pruned), tool(pruned))).toBe(false);
		expect(isDshPrunedToolMessage(user(pruned))).toBe(false);
		expect(isPrunedToolContinuation(user(original), user(pruned))).toBe(false);
	});
	it("preserves non-text content and user messages alongside Anthropic and Responses tool results", () => {
		const anthropic = (content: string, sibling = "ok") => user([{ type: "tool_result", tool_use_id: "call", content }, text(sibling)]);
		const response = (output: string, image = "image") => ({
			type: "function_call_output",
			call_id: "call",
			output: [text(output), { type: "input_image", image_url: image }],
		});
		expect(isPrunedToolContinuation(anthropic(original), anthropic(pruned))).toBe(true);
		expect(isPrunedToolContinuation(anthropic(original), anthropic(pruned, "changed"))).toBe(false);
		expect(isPrunedToolContinuation(response(original), response(pruned))).toBe(true);
		expect(isPrunedToolContinuation(response(original), response(pruned, "changed"))).toBe(false);
		expect(describeSessionMessages([anthropic(pruned)], true).hasPrunedToolResult).toBe(true);
		expect(describeSessionMessages([response(pruned)], false).hasPrunedToolResult).toBe(false);
	});
});
