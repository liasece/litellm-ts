import { describe, expect, it } from "vitest";
import type { LogEntry } from "../support/LogsModels";
import { modelIdentity } from "./LogsPresentationLogic";

function log(overrides: Partial<LogEntry> = {}): LogEntry {
	return {
		request_id: "req-1",
		call_type: "acompletion",
		api_key: "key",
		spend: 0,
		total_tokens: 0,
		prompt_tokens: 0,
		completion_tokens: 0,
		startTime: "2026-11-23T00:00:00Z",
		endTime: "2026-11-23T00:00:01Z",
		model: "MiniMax-M3",
		...overrides,
	} as LogEntry;
}

describe("modelIdentity 执行模型", () => {
	it("优先采用列表下发的 upstream_model，而不是仍带别名的请求模型", () => {
		const identity = modelIdentity(
			log({
				upstream_model: "MiniMax-M3.1-Flash",
				metadata: { resolved_model_group: "MiniMax-M3" },
				proxy_server_request: { upstream_request: { body: { model: "MiniMax-M3" } } },
			}),
		);
		expect(identity.executed).toBe("MiniMax-M3.1-Flash");
	});

	it("没有 upstream_model 时采用服务端最终解析的模型组", () => {
		const identity = modelIdentity(
			log({
				metadata: { resolved_model_group: "MiniMax-M3.1-Flash" },
				proxy_server_request: { upstream_request: { body: { model: "MiniMax-M3" } } },
			}),
		);
		expect(identity.executed).toBe("MiniMax-M3.1-Flash");
	});

	it("没有 resolved_model_group 时取 alias 解析链的末项", () => {
		const identity = modelIdentity(
			log({
				metadata: {
					model_resolution_chain: [
						{
							fallback_index: 0,
							input_model: "MiniMax-M3",
							resolved_model: "MiniMax-M3.1-Flash",
							resolution_path: ["MiniMax-M3", "minimax-latest-anthropic", "MiniMax-M3.1-Flash"],
						},
					],
				},
			}),
		);
		expect(identity.executed).toBe("MiniMax-M3.1-Flash");
	});

	it("详情里有上游正文时用正文，历史行两者都缺失时才回退请求模型", () => {
		expect(
			modelIdentity(
				log({
					proxy_server_request: { upstream_request: { body: { model: "MiniMax-M3.1-Flash" } } },
				}),
			).executed,
		).toBe("MiniMax-M3.1-Flash");
		expect(modelIdentity(log()).executed).toBe("MiniMax-M3");
	});
});
