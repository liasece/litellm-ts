import { classifyStreamChunk, hasCommittedStreamOutput, hasSemanticStreamOutput, StreamSessionState } from "./StreamSemantics";

describe("unified stream semantics", () => {
	it.each([
		["Responses reasoning delta", { type: "response.reasoning.delta", delta: "思考" }],
		["Responses reasoning summary done", { type: "response.reasoning_summary_text.done", text: "摘要" }],
		["Chat reasoning", { choices: [{ delta: { reasoning_content: "思考" }, finish_reason: null }] }],
		["Anthropic thinking", { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "思考" } }],
		["Anthropic signature", { type: "content_block_delta", delta: { type: "signature_delta", signature: "sig" } }],
	] as const)("%s is semantic output but not a committed answer", (_name, chunk) => {
		expect(hasSemanticStreamOutput(chunk)).toBe(true);
		expect(hasCommittedStreamOutput(chunk)).toBe(false);
		expect(classifyStreamChunk(chunk).terminal).toBe(false);
	});

	it.each([
		["Responses lifecycle", { type: "response.queued", response: { status: "queued" } }],
		["Responses empty done", { type: "response.output_text.done", text: "" }],
		["Responses reasoning item done", { type: "response.output_item.done", item: { type: "reasoning", id: "rs" } }],
		["Chat role envelope", { choices: [{ delta: { role: "assistant" }, finish_reason: null }] }],
		["Chat finish-only", { choices: [{ delta: {}, finish_reason: "stop" }] }],
		["Chat usage-only", { choices: [], usage: { total_tokens: 1 } }],
		["Anthropic envelope", { type: "message_start", message: { id: "msg" } }],
		["Anthropic empty delta", { type: "content_block_delta", delta: { type: "text_delta", text: "" } }],
	] as const)("%s is not semantic output and not a committed answer", (_name, chunk) => {
		expect(hasSemanticStreamOutput(chunk)).toBe(false);
		expect(hasCommittedStreamOutput(chunk)).toBe(false);
	});

	it.each([
		["Responses text", { type: "response.output_text.delta", delta: "答案" }],
		["Responses tool args", { type: "response.function_call_arguments.delta", delta: '{"x":1}' }],
		["Responses unknown payload", { type: "response.future_event", text: "答案" }],
		["Chat content", { choices: [{ delta: { content: "答案" }, finish_reason: null }] }],
		["Chat tool call", { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: "f" } }] }, finish_reason: null }] }],
		["Anthropic text", { type: "content_block_delta", delta: { type: "text_delta", text: "答案" } }],
		["Anthropic tool args", { type: "content_block_delta", delta: { type: "input_json_delta", partial_json: '{"x":1}' } }],
	] as const)("%s is semantic output and commits the answer", (_name, chunk) => {
		expect(hasSemanticStreamOutput(chunk)).toBe(true);
		expect(hasCommittedStreamOutput(chunk)).toBe(true);
	});

	it("classifies known terminal and error events explicitly", () => {
		expect(classifyStreamChunk({ type: "response.failed", response: { error: { code: "model_unavailable" } } })).toMatchObject({
			kind: "error",
			terminal: true,
			visibleAnswer: false,
		});
		expect(classifyStreamChunk({ type: "message_stop" })).toMatchObject({ kind: "terminal", terminal: true });
		expect(classifyStreamChunk({ type: "error", error: { type: "overloaded_error" } })).toMatchObject({
			kind: "error",
			terminal: true,
		});
		expect(
			classifyStreamChunk({ type: "response.completed", response: { output: [{ type: "message", content: [{ text: "ok" }] }] } }),
		).toMatchObject({
			kind: "terminal",
			terminal: true,
			semanticOutput: true,
			visibleAnswer: false,
		});
	});

	it("locks the session only on a visible answer and records the locking event", () => {
		const session = new StreamSessionState();
		session.observe({ type: "response.queued", sequence_number: 0 });
		session.observe({ type: "response.reasoning.delta", sequence_number: 1, delta: "思考" });
		expect(session.answerLocked).toBe(false);
		expect(session.semanticOutputSeen).toBe(true);
		session.observe({ type: "response.output_text.delta", sequence_number: 2, delta: "答案" });
		expect(session.answerLocked).toBe(true);
		expect(session.lockedBy).toEqual({ eventType: "response.output_text.delta", kind: "answer", sequenceNumber: 2 });
	});
});
