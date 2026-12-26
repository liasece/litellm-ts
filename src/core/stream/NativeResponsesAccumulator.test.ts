import { NativeResponsesAccumulator } from "./NativeResponsesAccumulator";

function outputItems(snapshot: Record<string, unknown> | null): Array<Record<string, unknown>> {
	expect(snapshot).not.toBeNull();
	return (snapshot as Record<string, unknown>)["output"] as Array<Record<string, unknown>>;
}

function messageText(item: Record<string, unknown>): string {
	return ((item["content"] as Array<Record<string, unknown>>) ?? [])
		.map((part) => (typeof part["text"] === "string" ? part["text"] : ""))
		.join("");
}

describe("NativeResponsesAccumulator", () => {
	it("增量与 completed output 描述同一段文本时只保留一份", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.created", response: { id: "resp_1", model: "m", status: "in_progress" } });
		accumulator.accumulate({ type: "response.output_text.delta", item_id: "msg_1", delta: "你好" });
		accumulator.accumulate({
			type: "response.output_item.done",
			item: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "你好" }],
			},
		});
		accumulator.accumulate({
			type: "response.completed",
			response: {
				id: "resp_1",
				model: "m",
				status: "completed",
				output: [
					{
						id: "msg_1",
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "你好" }],
					},
				],
			},
		});

		const messages = outputItems(accumulator.snapshot()).filter((item) => item["type"] === "message");
		expect(messages).toHaveLength(1);
		expect(messageText(messages[0]!)).toBe("你好");
	});

	it("只观察到增量时补一条合成消息", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.created", response: { id: "resp_2", model: "m", status: "in_progress" } });
		accumulator.accumulate({ type: "response.output_text.delta", item_id: "msg_2", delta: "只有增量" });

		const messages = outputItems(accumulator.snapshot()).filter((item) => item["type"] === "message");
		expect(messages).toHaveLength(1);
		expect(messageText(messages[0]!)).toBe("只有增量");
	});

	it("推理增量与 reasoning item 重复时也只保留一份", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.created", response: { id: "resp_3", model: "m", status: "in_progress" } });
		accumulator.accumulate({ type: "response.reasoning_summary_text.delta", item_id: "rs_3", delta: "先看颜色" });
		accumulator.accumulate({
			type: "response.completed",
			response: {
				id: "resp_3",
				model: "m",
				status: "completed",
				output: [
					{
						id: "rs_3",
						type: "reasoning",
						summary: [{ type: "summary_text", text: "先看颜色" }],
					},
				],
			},
		});

		const reasoning = outputItems(accumulator.snapshot()).filter((item) => item["type"] === "reasoning");
		expect(reasoning).toHaveLength(1);
	});

	it("终态事件保留上游完整响应，供内部调用审计行保存真实响应", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.created", response: { id: "resp_4", model: "m", status: "in_progress" } });
		accumulator.accumulate({ type: "response.output_text.delta", item_id: "msg_4", delta: "完成" });
		accumulator.accumulate({
			type: "response.completed",
			response: {
				id: "resp_4",
				object: "response",
				model: "m",
				status: "completed",
				output: [
					{
						id: "msg_4",
						type: "message",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "完成" }],
					},
				],
				usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
			},
		});

		expect(accumulator.finalResponse()).toMatchObject({
			id: "resp_4",
			object: "response",
			status: "completed",
			usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
		});
		// snapshot 仍是网关内部的部分响应视图，不能替代上游终态响应。
		expect(accumulator.snapshot()?.["status"]).toBe("in_progress");
	});

	it("失败帧的空占位不能清空推理，日志补齐内容而上游审计仍保留原帧", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.reasoning_text.delta", item_id: "r1", delta: "先" });
		accumulator.accumulate({ type: "response.reasoning_text.delta", item_id: "r1", delta: "分析" });
		const terminal = {
			status: "failed",
			error: { code: "server_error", message: "中断" },
			output: [{ id: "r1", type: "reasoning", status: "in_progress", content: [{ type: "reasoning_text", text: "" }] }],
		};
		accumulator.accumulate({ type: "response.failed", response: terminal });
		expect(accumulator.failureSnapshot(terminal)).toEqual({
			...terminal,
			output: [{ ...terminal.output[0], content: [{ type: "reasoning_text", text: "先分析" }] }],
		});
		expect(accumulator.finalResponse()).toEqual(terminal);
		expect(terminal.output[0]?.content[0]?.text).toBe("");
	});

	it("失败终态只重复部分正文时，按顺序保留已完成的推理、整段正文和新一轮未完成的摘要", () => {
		const accumulator = new NativeResponsesAccumulator();
		const first = { id: "r1", type: "reasoning", summary: [{ type: "summary_text", text: "第一段" }] };
		accumulator.accumulate({ type: "response.reasoning_summary_text.delta", item_id: "r1", delta: "第一段" });
		accumulator.accumulate({ type: "response.output_item.done", item: first });
		accumulator.accumulate({ type: "response.output_text.delta", item_id: "m1", delta: "已经写出" });
		accumulator.accumulate({ type: "response.reasoning_summary_text.delta", item_id: "r2", delta: "第二段" });
		const terminal = {
			status: "failed",
			error: { message: "超时" },
			output: [{ id: "m1", type: "message", content: [{ type: "output_text", text: "已经" }] }],
		};
		accumulator.accumulate({ type: "response.failed", response: terminal });
		expect(accumulator.failureSnapshot(terminal)).toMatchObject({
			error: terminal.error,
			output: [
				first,
				{ id: "m1", content: [{ text: "已经写出" }] },
				{ id: "r2", summary: [{ type: "summary_text", text: "第二段" }] },
			],
		});
	});

	it("连接中断时网关的空失败响应保留已经完成的输出项，不伪造上游终态", () => {
		const accumulator = new NativeResponsesAccumulator();
		const item = { type: "message", content: [{ type: "output_text", text: "输出" }] };
		accumulator.accumulate({ type: "response.output_item.done", item });
		const terminal = { status: "failed", error: { message: "连接中断" }, output: [] };
		expect(accumulator.failureSnapshot(terminal)).toEqual({ ...terminal, output: [item] });
		expect(accumulator.finalResponse()).toBeUndefined();
	});

	it("首个增量下标不为零时，匿名分片仍然归入同一输出，失败时按原序合并", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.output_text.delta", output_index: 1, delta: "已经" });
		accumulator.accumulate({ type: "response.output_text.delta", output_index: 1, delta: "写出" });
		const first = { type: "reasoning", summary: [{ type: "summary_text", text: "第一段" }] };
		accumulator.accumulate({ type: "response.output_item.done", output_index: 0, item: first });
		expect(outputItems(accumulator.failureSnapshot({ status: "failed" }))).toMatchObject([
			first,
			{ type: "message", content: [{ text: "已经写出" }] },
		]);
	});

	it("成功终态保留增量正文，但不会重新执行已被省略的工具调用", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.output_text.delta", output_index: 0, delta: "已经写出" });
		accumulator.accumulate({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", name: "search" } });
		const terminal = { status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: "" }] }] };
		accumulator.accumulate({ type: "response.completed", response: terminal });
		expect(outputItems(accumulator.snapshot())).toMatchObject([{ type: "message", content: [{ text: "已经写出" }] }]);
		expect(accumulator.finalResponse()).toEqual(terminal);
	});

	it("没有终态事件时不伪造上游响应", () => {
		const accumulator = new NativeResponsesAccumulator();
		accumulator.accumulate({ type: "response.created", response: { id: "resp_5", model: "m", status: "in_progress" } });
		accumulator.accumulate({ type: "response.output_text.delta", item_id: "msg_5", delta: "未完成" });

		expect(accumulator.finalResponse()).toBeUndefined();
	});
});
