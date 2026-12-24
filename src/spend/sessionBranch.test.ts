import { buildSessionPath, lineageBlockId, type SessionInput } from "./sessionBranch";

const message = (content: string) => ({ role: "user", content });
const input: SessionInput = {
	request_id: "req",
	call_type: "amessages",
	api_key: "key-a",
	groupKey: "s:group",
	messages: [message("a"), message("b")],
	proxy_server_request: {},
};
describe("session prefix identity", () => {
	it("separates block identity from order, repeated messages and ownership", () => {
		const base = buildSessionPath(input)!.prefixes;
		const fork = buildSessionPath({ ...input, messages: [message("a"), message("a")] })!.prefixes;
		expect(fork[0]).toBe(base[0]);
		expect(fork[1]).not.toBe(base[1]);
		expect(fork[1]).not.toBe(fork[0]);
		for (const change of [{ api_key: "key-b" }, { team_id: "team" }, { user: "another" }, { groupKey: "s:other" }])
			expect(buildSessionPath({ ...input, ...change })!.prefixes[0]).not.toBe(base[0]);
	});
	it("normalizes protocol annotations but keeps tool arguments", () => {
		expect(lineageBlockId(message("a"))).toBe(
			lineageBlockId({ role: "user", content: [{ type: "text", text: "a", cache_control: { type: "ephemeral" } }] }),
		);
		const tool = (value: unknown) => lineageBlockId({ role: "assistant", content: [{ type: "tool_use", input: value }] });
		expect(tool({ cache_control: true })).not.toBe(tool({ cache_control: false }));
		expect(tool({ content: "a" })).not.toBe(tool({ content: [{ type: "text", text: "a" }] }));
	});
	it("does not invent a conversation from embeddings, completion batches or redacted metadata", () => {
		expect(buildSessionPath({ ...input, call_type: "embedding", messages: [1, 2] })).toBeNull();
		expect(buildSessionPath({ ...input, call_type: "acompletion", messages: ["abc"] })).toBeNull();
		expect(buildSessionPath({ ...input, groupKey: undefined })).toBeNull();
		expect(buildSessionPath({ ...input, messages: {} })).toBeNull();
	});
	it("recovery uses the same input and system as ordinary settlement", () => {
		const proxy_server_request = { body: { system: "instruction", messages: input.messages } };
		expect(buildSessionPath({ ...input, proxy_server_request, messages: {} })).toEqual(
			buildSessionPath({ ...input, proxy_server_request }),
		);
		expect(buildSessionPath({ ...input, proxy_server_request })).not.toEqual(buildSessionPath(input));
	});
	it("isolates incremental Responses and accepts string input", () => {
		const run = (previous: string) =>
			buildSessionPath({
				...input,
				call_type: "aresponses",
				messages: {},
				proxy_server_request: { body: { input: "question", previous_response_id: previous } },
			});
		expect(run("one")).not.toBeNull();
		expect(run("one")).not.toEqual(run("two"));
	});
});
