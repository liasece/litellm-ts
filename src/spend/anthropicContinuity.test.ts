import { describeAnthropicContinuity } from "./anthropicContinuity";
import { sessionCheckpointId } from "./sessionContinuity";

const user = (content: unknown) => ({ role: "user", content });
const text = (value: string) => ({ type: "text", text: value });
const tool = { type: "tool_result", tool_use_id: "result", content: "a tool returned a result" };
const command = [
	"Your task is to create a detailed summary of the conversation so far.",
	"Your summary should include unresolved work.",
	"<analysis>example</analysis>\n<summary>example</summary>",
	"Please provide your summary based on the conversation so far.",
].join("\n");
const directive = "CRITICAL: Respond with TEXT ONLY. Do NOT call any tools.\n" + command;
const initial = user("first request");
const merged = user([tool, text(directive)]);
const summary = "two tasks\nnext step";
const response = {
	stop_reason: "end_turn",
	content: [
		{ type: "thinking", thinking: "not the answer" },
		text("<analysis>excluded</analysis>\n<summary>\ntwo tasks\r\n"),
		text("next step\n</summary>"),
	],
};
function continued(body: string) {
	return (
		"This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\n" +
		body +
		"\n\nIf you need specific details from before compaction (details), read the full transcript at: /tmp/test.jsonl\n\nContinue the conversation from where it left off without asking the user any questions, as if the break never happened."
	);
}

describe("Claude Code Messages 会话连续性", () => {
	it("合并到 user 末尾的维护指令不应吞掉前面的工具结果，也不改原始消息", () => {
		const source = describeAnthropicContinuity([initial, merged], response, "success");
		expect(source).toEqual({
			kind: "summary",
			sourceMessages: [initial, user([tool])],
			outputCheckpoint: sessionCheckpointId(summary),
		});
		expect(merged.content).toEqual([tool, text(directive)]);
		expect(describeAnthropicContinuity([merged], undefined, undefined, false)).toEqual({
			kind: "summary",
			sourceMessages: [user([tool])],
		});
	});
	it("正文和摘要任务合并时只移除追加的一个分隔换行", () => {
		const messages = [initial, { role: "assistant", content: "reply" }];
		const mergedText = user([text("kept \n\n"), text(directive)]);
		expect(describeAnthropicContinuity([...messages, mergedText], response).sourceMessages).toEqual([
			...messages,
			user([text("kept \n")]),
		]);
	});
	it("尾部系统消息仍参与归属，后续助手或用户消息不会回溯旧任务", () => {
		const system = { role: "system", content: "live policy" };
		expect(describeAnthropicContinuity([initial, merged, system], response).sourceMessages).toEqual([initial, user([tool]), system]);
		expect(describeAnthropicContinuity([initial, merged, { role: "assistant", content: "reply" }], response).kind).toBe("main");
	});
	it.each([command, [text(directive)]])("单独追加维护请求时保留完整前序消息", (content) => {
		const history = [initial, { role: "assistant", content: "done" }];
		expect(describeAnthropicContinuity([...history, user(content)], response)).toMatchObject({
			kind: "summary",
			sourceMessages: history,
		});
	});
	it("新快照必须与最终可见摘要的完整内容一致，不受首尾换行和分块影响", () => {
		const result = describeAnthropicContinuity([initial, merged], response);
		for (const content of [continued(summary), [text(continued(summary).replaceAll("\n", "\r\n"))]]) {
			expect(describeAnthropicContinuity([user(content), user("follow up")])).toEqual({
				kind: "main",
				checkpointIndex: 0,
				checkpoint: result.outputCheckpoint,
			});
		}
		expect(describeAnthropicContinuity([user(continued(summary + " extra"))]).checkpoint).not.toBe(result.outputCheckpoint);
		expect(describeAnthropicContinuity([user(continued(summary))], undefined, undefined, false)).toEqual({ kind: "main" });
	});
	it.each(["failure", "cancelled", "aborted", "in_progress"])("%s 不发布可被后续请求匹配的检查点", (status) => {
		expect(describeAnthropicContinuity([merged], response, status)).toEqual({ kind: "summary", sourceMessages: [user([tool])] });
	});
	it.each([
		{ ...response, stop_reason: "max_tokens" },
		{ ...response, error: { type: "unavailable" } },
		{ ...response, role: "user" },
		{ content: "<summary>truncated" },
		{ content: "<summary> </summary>" },
		{ content: "<analysis><summary>quoted</summary></analysis>" },
		{ content: [{ type: "thinking", thinking: "<summary>hidden</summary>" }] },
		{ content: "<summary>quoted</summary> and more" },
	])("截断、出错或仅在思考中出现的摘要不可续接", (invalid) => {
		expect(describeAnthropicContinuity([merged], invalid).outputCheckpoint).toBeUndefined();
	});
	it.each(
		[
			[initial, user("quoted:\n" + directive)],
			[initial, user([text("Review this prompt"), text(directive)])],
			[initial, user("Your task is to create a detailed summary of the conversation so far.")],
			[initial, user([{ ...tool, content: directive }])],
			[merged, user("real request")],
			[initial, { role: "assistant", content: directive }],
			[user(directive)],
			[user("quote: " + continued(summary))],
			[user(continued(summary) + "\nCan you critique that summary?")],
			[user([tool, text(continued(summary))])],
			[initial, user(continued(summary))],
			[user(continued("  "))],
		].map((messages) => ({ messages })),
	)("普通请求与引文不触发归并", ({ messages }) => {
		expect(describeAnthropicContinuity(messages, response, "success")).toEqual({ kind: "main" });
	});
});
