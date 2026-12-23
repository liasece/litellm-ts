/**
 * `supported_endpoints` → 线协议的映射。
 *
 * 这条规则被目录解析、上游元信息解析与请求侧路由三处共用，任何一处漏读都会让
 * 「只能用 chat」的条目被送去 `/responses` 并被上游 400 拒绝（生产实证：
 * `stealth/crux-alpha:free`）。这里只测规则本身，三处的接线由各自测试覆盖。
 */

import { commandCodeWireProtocolFromEntry } from "./commandcodeEndpoints";

describe("CommandCode supported_endpoints 映射", () => {
	it("单端点按声明返回对应协议", () => {
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/chat/completions"] })).toBe("chat");
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/messages"] })).toBe("messages");
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/responses"] })).toBe("responses");
	});

	it("多端点按 responses → messages → chat 的优先级取值", () => {
		// 三种都声明时保留 responses：能原样承载 namespace 工具与思考摘要，与既有默认一致。
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/chat/completions", "/responses", "/messages"] })).toBe(
			"responses",
		);
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/chat/completions", "/messages"] })).toBe("messages");
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/chat/completions", "/responses"] })).toBe("responses");
	});

	it("容忍 /v1 前缀、大小写、尾斜杠与查询串", () => {
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/v1/chat/completions"] })).toBe("chat");
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/V1/Messages/"] })).toBe("messages");
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/responses?beta=1"] })).toBe("responses");
	});

	it("没有可承接的对话端点时返回 undefined", () => {
		// 非对话端点不能硬套一个对话协议，交给调用方按「不支持」处理。
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: ["/embeddings"] })).toBeUndefined();
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: [] })).toBeUndefined();
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: "not-an-array" })).toBeUndefined();
		expect(commandCodeWireProtocolFromEntry({})).toBeUndefined();
		expect(commandCodeWireProtocolFromEntry(null)).toBeUndefined();
		expect(commandCodeWireProtocolFromEntry("/chat/completions")).toBeUndefined();
	});

	it("忽略数组里的非字符串项", () => {
		expect(commandCodeWireProtocolFromEntry({ supported_endpoints: [null, 42, "/messages"] })).toBe("messages");
	});
});
