import { buildSessionPath, type SessionInput } from "./sessionBranch";
import { geminiSessionMessages } from "./sessionProtocol";
import { collectSpendLogBlocks, restoreSpendLogPayload } from "./SpendLogBlocks";
import { describeSessionMessages } from "./sessionContinuity";

const base = { request_id: "r", groupKey: "s:thread", api_key: "owner", call_type: "acompletion" };
const user = { role: "user", content: "task" };
const call = { type: "function_call", name: "fetch", call_id: "call", arguments: "{}" };
const result = { type: "function_call_output", call_id: "call", output: "value" };
const input = [user, call, result, { role: "user", content: "continue" }];
function row(url: string, body: Record<string, unknown>, messages: unknown, call_type = "acompletion"): SessionInput {
	return { ...base, call_type, messages, proxy_server_request: { url, body } };
}

describe("conversation snapshot across protocol and storage boundaries", () => {
	it.each(["/v1/responses", "/backend-api/codex/responses", "/v1/responses/compact", "/backend-api/codex/responses/compact"])(
		"%s shares the HTTP path for native, legacy and recovered input",
		(url) => {
			const body = { input, instructions: "system" };
			const http = buildSessionPath(row("/codex-api/v1/responses", body, input, "aresponses"))!;
			expect(http.prefixes).toHaveLength(5);
			for (const stored of [input, body, {}]) {
				const native = buildSessionPath(row(url + "/?client=example", body, stored));
				expect(native?.prefixes).toEqual(http.prefixes);
				expect(native?.kind).toBe(url.endsWith("compact") ? "compact" : "main");
			}
			const encoded = collectSpendLogBlocks({ messages: {}, proxyServerRequest: { url, body } });
			const blockMap = new Map(encoded.blocks.map((block) => [block.blockId, block.payload]));
			const restored = restoreSpendLogPayload(
				{ messages: encoded.messages, proxy_server_request: encoded.proxyServerRequest },
				(id) => blockMap.get(id),
			);
			expect(restored.missingBlockIds).toHaveLength(0);
			expect(
				buildSessionPath({ ...base, messages: restored.messages, proxy_server_request: restored.proxyServerRequest })?.prefixes,
			).toEqual(http.prefixes);
		},
	);
	it("supports string input and a request-only legacy snapshot", () => {
		const original = buildSessionPath(row("/responses", { input: "question" }, "question", "aresponses"));
		expect(original?.prefixes).toHaveLength(1);
		expect(buildSessionPath(row("/v1/responses/compact", { input: "question" }, {}))?.prefixes).toEqual(original?.prefixes);
		expect(buildSessionPath({ ...base, messages: { input }, proxy_server_request: {} })?.prefixes).toHaveLength(4);
	});
	it("links the most recent explicit compaction, even beyond the sixteenth item, independently of assistant output", () => {
		const old = { type: "compaction", encrypted_content: "first-capsule" };
		const now = { ...old, encrypted_content: "second-capsule" };
		const previous = buildSessionPath({
			...row("/v1/responses/compact", { input }, input),
			response: { output: [old, now, { role: "assistant", content: "text" }] },
		});
		const next = describeSessionMessages([old, ...Array(35).fill(user), now, result], false);
		expect(next.checkpointIndex).toBe(36);
		expect(next.checkpoint).toBeDefined();
		expect(next.checkpoint).toBe(previous?.outputCheckpoint);
		expect(
			buildSessionPath({
				...row("/v1/responses/compact", { input }, input),
				response: { output: [{ type: "reasoning", encrypted_content: "second-capsule" }] },
			})?.outputCheckpoint,
		).toBeUndefined();
	});
	it("maps Gemini parts without losing function calls or treating different instructions as the same history", () => {
		const content = { parts: [{ text: "ask" }] },
			answer = { role: "model", parts: [{ functionCall: { name: "search", args: { q: "query" } } }] };
		const initial = { contents: content, systemInstruction: { parts: [{ text: "guide" }] } };
		const single = buildSessionPath(row("/v1beta/models/demo:generateContent", initial, content));
		expect(single?.prefixes).toHaveLength(2);
		const contents = [{ role: "user", ...content }, answer];
		const endpoint = "/v1beta/models/demo:streamGenerateContent?alt=sse";
		const body = { contents, system_instruction: initial.systemInstruction };
		const extended = buildSessionPath(row(endpoint, body, {}));
		expect(extended?.prefixes.slice(0, 2)).toEqual(single?.prefixes);
		expect(extended?.messages[1]).toEqual(answer);
		expect(
			buildSessionPath(row(endpoint, { ...body, system_instruction: { parts: [{ text: "different" }] } }, contents))?.prefixes[0],
		).not.toBe(single?.prefixes[0]);
		expect(geminiSessionMessages(content)).toEqual([contents[0]]);
		expect(content).not.toHaveProperty("role");
	});
	it.each([
		"/v1/completions",
		"/v1/alpha/search",
		"/v1/videos",
		"/v1/tts",
		"/v1/embeddings",
		"/v1/responses/input_tokens",
		"/v1beta/models/demo:countTokens",
	])("keeps non-conversations out of the tree: %s", (url) => {
		const body = { input, contents: input, messages: input };
		expect(buildSessionPath(row(url, body, body))).toBeNull();
	});
	it.each([
		"/v1/chat/completions",
		"/engines/x/chat/completions",
		"/openai/deployments/x/chat/completions",
		"/cursor/chat/completions",
		"/v1/messages",
	])("keeps ordinary dialogue working for %s", (url) => {
		expect(buildSessionPath(row(url, { messages: [user] }, {}))?.messages).toEqual([user]);
	});
});
