import { PlaceholderCodec } from "../privacy/PlaceholderCodec";
import { classifyAnthropicContinuation } from "./anthropicSnapshot";

const codec = new PlaceholderCodec();
const raw = "synthetic-value";
const token = codec.token("CUSTOM", raw);
const text = (value: string) => ({ type: "text", text: value });
const user = (content: unknown) => ({ role: "user", content });
const assistant = (content: unknown) => ({ role: "assistant", content });
const call = (id: string) => assistant([{ type: "tool_use", id, name: "lookup", input: { value: 1 } }]);
const reply = (id: string, value: string) => user([{ type: "tool_result", tool_use_id: id, content: [text(value)] }]);
const system = [text("shared assistant rules"), text("earlier tasks")];
const snapshot = (messages: unknown[], instructions = system) => ({
	groupKey: "s:example",
	scopeId: "owner",
	system: instructions,
	messages,
});
const tail = [call("b"), reply("b", "result"), call("c"), reply("c", "result")];
const payload = (v: string) =>
	JSON.stringify(Array.from({ length: 12 }, (_, index) => ({ file: index, content: "repo " + v + "/sample" })));
const history = (v: string) => [user("start"), call("a"), reply("a", payload(v)), ...tail];

describe("Anthropic 历史快照的连续性", () => {
	it("反复脱敏或还原多处工具结果时核对每个占位符和后续工具调用，不依赖前次请求失败", () => {
		const plain = snapshot(history(raw));
		const masked = snapshot(history(token));
		expect(classifyAnthropicContinuation(plain, masked)).toBe("tool-retry");
		expect(classifyAnthropicContinuation(masked, plain)).toBe("tool-retry");
		expect(classifyAnthropicContinuation(plain, plain)).toBeUndefined();
		expect(classifyAnthropicContinuation(plain, { ...masked, scopeId: "other" })).toBeUndefined();
		expect(classifyAnthropicContinuation(plain, { ...masked, groupKey: "s:other" })).toBeUndefined();
	});
	it("任一占位符不匹配、调用标识变化或工具输出另有改动时保留分叉", () => {
		const original = snapshot(history(raw));
		for (const result of [
			reply("a", payload(token).replace(token, codec.token("CUSTOM", "unrelated"))),
			reply("different", payload(token)),
			reply("a", payload(token) + "!"),
			user([{ type: "tool_result", tool_use_id: "a", content: [text(payload(token))], is_error: true }]),
		]) {
			expect(classifyAnthropicContinuation(original, snapshot([user("start"), call("a"), result, ...tail]))).toBeUndefined();
		}
	});
	it("只承认后续多个不同调用及对应结果，不能用相同调用重放充数", () => {
		const shortened = (v: string) => snapshot([...history(v).slice(0, 5), call("b"), reply("b", "result")]);
		expect(classifyAnthropicContinuation(shortened(raw), shortened(token))).toBeUndefined();
		expect(classifyAnthropicContinuation(snapshot(history(raw)), snapshot(history(token).slice(0, -2)))).toBeUndefined();
	});
	it("同一段历史的用户和思考块可验证转写，工具参数保持严格一致", () => {
		const input = (v: string, arg: string) =>
			snapshot([
				user(v),
				assistant([
					{ type: "thinking", thinking: v },
					{ type: "tool_use", id: "a", name: "lookup", input: { arg } },
				]),
				reply("a", "done"),
				...tail,
			]);
		expect(classifyAnthropicContinuation(input(raw, raw), input(token, raw))).toBe("tool-retry");
		expect(classifyAnthropicContinuation(input(raw, raw), input(token, token))).toBeUndefined();
	});
	it("系统指令更新时要求完整历史、准确复述的上一轮响应、同一模板以及后续用户输入", () => {
		const previous = snapshot(history(raw));
		const response = assistant([{ type: "thinking", thinking: "deliberation" }, text("prior answer")]);
		const replay = assistant([{ signature: "", thinking: "deliberation", type: "thinking" }, text("prior answer")]);
		const updated = [system[0]!, text("updated task notes")];
		const next = snapshot([...previous.messages, replay, user("continue")], updated);
		expect(classifyAnthropicContinuation(previous, next, response)).toBe("system-update");
		expect(classifyAnthropicContinuation(previous, next)).toBeUndefined();
		expect(classifyAnthropicContinuation(previous, next, assistant([text("prior answer")]))).toBeUndefined();
		expect(classifyAnthropicContinuation(previous, { ...next, system: [text("other rules"), updated[1]!] }, response)).toBeUndefined();
		expect(classifyAnthropicContinuation(previous, snapshot([...previous.messages, replay], updated), response)).toBeUndefined();
		expect(
			classifyAnthropicContinuation(previous, snapshot([user("edit"), ...next.messages.slice(1)], updated), response),
		).toBeUndefined();
	});
	it("去除摘要指令后不能靠相同的原始尾项引用掩盖变更", () => {
		const before = { ...snapshot(history(raw)), blockRefs: ["a", "b", "r1", "d", "e", "f", "g"] };
		const after = {
			...snapshot([...history(token).slice(0, -1), reply("c", "edited")]),
			blockRefs: ["a", "b", "r2", "d", "e", "f", "g"],
		};
		expect(classifyAnthropicContinuation(before, after)).toBeUndefined();
	});
});

it("摘要移动工具缓存锚点时，脱敏仍可核实，工具参数则不能跳过", () => {
	const next = history(token);
	next[5] = assistant([{ type: "tool_use", id: "c", name: "lookup", input: { value: 1 }, cache_control: { type: "ephemeral" } }]);
	expect(classifyAnthropicContinuation(snapshot(history(raw)), snapshot(next))).toBe("tool-retry");
	next[5] = assistant([{ type: "tool_use", id: "c", name: "lookup", input: { value: 2 }, cache_control: { type: "ephemeral" } }]);
	expect(classifyAnthropicContinuation(snapshot(history(raw)), snapshot(next))).toBeUndefined();
});

it("摘要省略或恢复旧思考时工具调用与后续结果必须相同", () => {
	const after = history(raw);
	const before = history(raw);
	before[1] = assistant([
		{ type: "thinking", thinking: "earlier thoughts" },
		{ type: "tool_use", id: "a", name: "lookup", input: { value: 1 } },
	]);
	expect(classifyAnthropicContinuation(snapshot(before), snapshot(after))).toBeUndefined();
	expect(classifyAnthropicContinuation(snapshot(before), { ...snapshot(after), kind: "summary" })).toBe("tool-retry");
	expect(classifyAnthropicContinuation(snapshot(after), { ...snapshot(before), kind: "summary" })).toBe("tool-retry");
	expect(classifyAnthropicContinuation(snapshot(before), snapshot([...after, user("continue")]))).toBe("tool-retry");
	after[1] = call("changed");
	expect(classifyAnthropicContinuation(snapshot(before), { ...snapshot(after), kind: "summary" })).toBeUndefined();
});

describe("Messages 客户端恢复占位", () => {
	const policy = [...system, text("earlier policy")];
	const updated = [...system, text("updated policy")];
	const marker = assistant([text("No response requested.")]);
	const follow = user([text("continue")]);
	const toolAnswer = { ...call("pending"), stop_reason: "tool_use" };
	it("只在完整继承多组工具往返且上次未输出普通回答时恢复", () => {
		const previous = snapshot(history(raw), policy);
		const resumed = snapshot([...previous.messages, marker, follow], updated);
		expect(classifyAnthropicContinuation(previous, resumed, toolAnswer)).toBe("client-resume");
		for (const answer of [
			undefined,
			assistant([text("prior answer")]),
			{ ...toolAnswer, content: [text("real answer"), { type: "tool_use", id: "pending" }] },
		]) {
			expect(classifyAnthropicContinuation(previous, resumed, answer)).toBeUndefined();
		}
		for (const changed of [
			snapshot([...previous.messages, assistant([text("No response requested. Extra")]), follow], updated),
			snapshot([...previous.messages, marker, reply("other", "output")], updated),
			snapshot([...history(token), marker, follow], updated),
			snapshot([...previous.messages, marker, follow], [system[0]!, text("new"), policy[2]!]),
			snapshot([...previous.messages, marker, follow, user("unrelated")], updated),
		])
			expect(classifyAnthropicContinuation(previous, changed, toolAnswer)).toBeUndefined();
	});
	it("中断首问必须有明确断连记录和重复的任务段落", () => {
		const a = "first section ".repeat(30),
			b = "second section ".repeat(30);
		const first = user([text(a + "\n\n" + b)]);
		const previous = { ...snapshot([first], policy), clientDisconnected: true };
		const retry = (v: string) => snapshot([first, marker, user([text(v)])], updated);
		const next = retry("updated\n\n" + a + "\n\n" + b);
		expect(classifyAnthropicContinuation(previous, next)).toBe("client-resume");
		const plain = a + "\n\n" + b;
		const replay = snapshot([user(plain), ...next.messages.slice(1)], updated);
		const cached = { ...previous, messages: [user([{ ...text(plain), cache_control: { type: "ephemeral" } }])] };
		expect(classifyAnthropicContinuation(cached, replay)).toBe("client-resume");
		expect(
			classifyAnthropicContinuation({ ...previous, messages: [user([{ ...text(plain), citations: ["extra"] }])] }, replay),
		).toBeUndefined();
		expect(classifyAnthropicContinuation(previous, snapshot([user(plain + "!"), ...next.messages.slice(1)], updated))).toBeUndefined();
		expect(classifyAnthropicContinuation({ ...previous, clientDisconnected: false }, next)).toBeUndefined();
		expect(classifyAnthropicContinuation(previous, retry(a + "\n\n" + a))).toBeUndefined();
		expect(classifyAnthropicContinuation(previous, retry("unrelated"))).toBeUndefined();
		expect(classifyAnthropicContinuation({ ...previous, scopeId: "other" }, next)).toBeUndefined();
	});
});

it("重启或仅思考的无正文回答只关联原工具结果后的匹配重试，不吞用户补充", () => {
	const prior = snapshot(history(raw));
	const retry = (msg: string) => {
		const msgs = history(raw);
		const last = msgs.at(-1)!;
		return snapshot([...msgs.slice(0, -1), user([...(Array.isArray(last.content) ? last.content : []), text(msg)])]);
	};
	const cut = "Your response was cut off. Resume directly from where it stopped. No recap. Do not repeat the request from the start.";
	const blank = "[Your previous response had no visible output. Please continue and provide a user-visible response.]";
	const empty = { ...assistant([{ type: "thinking", thinking: "partial" }]), stop_reason: "end_turn" };
	const restart = { ...prior, serverRestart: true };
	expect(classifyAnthropicContinuation(restart, retry(cut))).toBe("response-retry");
	expect(classifyAnthropicContinuation(prior, retry(cut))).toBeUndefined();
	expect(classifyAnthropicContinuation(restart, retry(cut + " Also change the file."))).toBeUndefined();
	expect(classifyAnthropicContinuation(prior, retry(blank), empty)).toBe("response-retry");
	expect(classifyAnthropicContinuation(prior, retry(blank), { ...empty, content: [text("real")] })).toBeUndefined();
	const changed = retry(cut);
	changed.messages[2] = reply("a", "different");
	expect(classifyAnthropicContinuation(restart, changed)).toBeUndefined();
});
