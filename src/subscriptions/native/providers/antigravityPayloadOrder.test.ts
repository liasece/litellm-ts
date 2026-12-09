/**
 * Antigravity 请求体字段顺序测试。
 *
 * 用例守住两类边界：官方信封与 request 的字段顺序要还原，而用户数据（工具参数、schema
 * 属性名）的顺序不能被改动，因为那会改变语义。
 */

import { orderAntigravityEnvelope } from "./antigravityPayloadOrder";

describe("orderAntigravityEnvelope", () => {
	it("信封按官方顺序排列，未列出的键排在已知键之后", () => {
		const ordered = orderAntigravityEnvelope({
			requestType: "agent",
			requestId: "agent-1",
			project: "proj-1",
			extra: "x",
			request: {},
			model: "gemini-3-flash",
			userAgent: "antigravity",
		});

		expect(Object.keys(ordered)).toEqual(["project", "requestId", "request", "model", "userAgent", "requestType", "extra"]);
	});

	it("request 内的字段按官方顺序排列", () => {
		const ordered = orderAntigravityEnvelope({
			request: {
				toolConfig: { functionCallingConfig: { mode: "AUTO" } },
				generationConfig: { maxOutputTokens: 128 },
				sessionId: "-1",
				contents: [],
				labels: {},
			},
		});
		const request = ordered["request"] as Record<string, unknown>;

		expect(Object.keys(request)).toEqual(["contents", "labels", "generationConfig", "sessionId", "toolConfig"]);
	});

	it("contents/parts 与工具声明递归排序", () => {
		const ordered = orderAntigravityEnvelope({
			request: {
				contents: [
					{
						parts: [{ functionCall: { args: { b: 1, a: 2 }, name: "run", id: "call-1" } }],
						role: "model",
					},
				],
				tools: [{ functionDeclarations: [{ description: "d", name: "run", parameters: { type: "object", description: "p" } }] }],
			},
		});
		const request = ordered["request"] as Record<string, unknown>;
		const contents = request["contents"] as Record<string, unknown>[];
		const part = (contents[0]?.["parts"] as Record<string, unknown>[])[0] as Record<string, unknown>;
		const call = part["functionCall"] as Record<string, unknown>;

		expect(Object.keys(contents[0] ?? {})).toEqual(["role", "parts"]);
		expect(Object.keys(part)).toEqual(["functionCall"]);
		// 工具调用参数是用户数据，键序必须原样保留。
		expect(Object.keys(call["args"] as Record<string, unknown>)).toEqual(["b", "a"]);
		expect(String(call["id"])).toBe("call-1");
		expect(Object.keys(call)).toEqual(["id", "name", "args"]);

		const tools = request["tools"] as Record<string, unknown>[];
		const declarations = tools[0]?.["functionDeclarations"] as Record<string, unknown>[];
		expect(Object.keys(declarations[0] ?? {})).toEqual(["name", "description", "parameters"]);
		expect(Object.keys((declarations[0]?.["parameters"] ?? {}) as Record<string, unknown>)).toEqual(["type", "description"]);
	});

	it("schema 的 properties 按名字原样保留，内部 schema 仍要排序", () => {
		const ordered = orderAntigravityEnvelope({
			request: {
				tools: [
					{
						functionDeclarations: [
							{
								name: "run",
								parameters: {
									type: "object",
									properties: {
										zeta: { required: ["a"], type: "object" },
										alpha: { type: "string", description: "d" },
									},
								},
							},
						],
					},
				],
			},
		});
		const request = ordered["request"] as Record<string, unknown>;
		const tools = request["tools"] as Record<string, unknown>[];
		const declarations = tools[0]?.["functionDeclarations"] as Record<string, unknown>[];
		const properties = (declarations[0]?.["parameters"] as Record<string, unknown>)["properties"] as Record<
			string,
			Record<string, unknown>
		>;

		expect(Object.keys(properties)).toEqual(["zeta", "alpha"]);
		expect(Object.keys(properties["zeta"] ?? {})).toEqual(["type", "required"]);
		expect(Object.keys(properties["alpha"] ?? {})).toEqual(["type", "description"]);
	});

	it("不修改传入的对象", () => {
		const source = { requestType: "agent", request: { sessionId: "-1", contents: [] }, project: "p" };

		orderAntigravityEnvelope(source);

		expect(Object.keys(source)).toEqual(["requestType", "request", "project"]);
		expect(Object.keys(source.request)).toEqual(["sessionId", "contents"]);
	});
});
