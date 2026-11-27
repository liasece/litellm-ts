/**
 * OpenCode Go 协议判定：上游条目声明优先，家族前缀兜底。
 *
 * 这些用例来自真实目录：`hungerg-free`、`beam-free`、`iceman-contributor-free` 是
 * 上游新上架、没有已知家族前缀的免费模型；`gpt-6-luna-decision`、`jev-1.14` 声明的是
 * systemone 而不是对话协议。
 */

import { openCodeRouteByFamily, openCodeWireProtocol, openCodeWireProtocolOfApi } from "./opencodeProtocol";

describe("OpenCode Go 协议判定", () => {
	it("recommended_api 是最权威的声明", () => {
		expect(openCodeWireProtocol({ recommended_api: "chat-completions" })).toBe("chat");
		expect(openCodeWireProtocol({ recommended_api: "messages" })).toBe("messages");
		expect(openCodeWireProtocol({ recommended_api: "responses" })).toBe("responses");
	});

	it("没有 recommended_api 时按 api 表取值，多协议有固定优先级", () => {
		expect(openCodeWireProtocol({ api: { "chat-completions": {} } })).toBe("chat");
		expect(openCodeWireProtocol({ api: { messages: {}, "chat-completions": {} } })).toBe("messages");
		expect(openCodeWireProtocol({ api: { responses: {}, messages: {} } })).toBe("responses");
	});

	it("非对话协议与畸形条目不产生协议", () => {
		expect(openCodeWireProtocol({ recommended_api: "systemone", api: { systemone: {} } })).toBeUndefined();
		expect(openCodeWireProtocol({ recommended_api: "interactions", api: { "generate-content": {} } })).toBeUndefined();
		expect(openCodeWireProtocol({ api: "chat-completions" })).toBeUndefined();
		expect(openCodeWireProtocol({})).toBeUndefined();
		expect(openCodeWireProtocol(null)).toBeUndefined();
		expect(openCodeWireProtocol([])).toBeUndefined();
		expect(openCodeWireProtocol("hungerg-free")).toBeUndefined();
	});

	it("API 名称大小写与空白不影响映射", () => {
		expect(openCodeWireProtocolOfApi(" Chat-Completions ")).toBe("chat");
		expect(openCodeWireProtocolOfApi("MESSAGES")).toBe("messages");
		expect(openCodeWireProtocolOfApi("systemone")).toBeUndefined();
	});

	it("家族前缀是最长匹配，未知家族没有兜底协议", () => {
		expect(openCodeRouteByFamily("glm-5.3")).toBe("chat");
		expect(openCodeRouteByFamily("minimax-m3")).toBe("messages");
		expect(openCodeRouteByFamily("gpt-6-luna")).toBe("responses");
		expect(openCodeRouteByFamily("hungerg-free")).toBeUndefined();
		expect(openCodeRouteByFamily("beam-free")).toBeUndefined();
	});
});
