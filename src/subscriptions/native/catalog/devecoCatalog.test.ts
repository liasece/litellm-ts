/**
 * DevEco Code 账号目录解析测试。
 *
 * 目录是账号级的，而且同一个 model_id 可能跨组重复、黑名单会点名不可用模型；
 * 这里守住这些真实上游形状，避免请求侧把已被禁用的模型继续放出去。
 */

import {
	DEVECO_FALLBACK_MODELS,
	devecoCatalogModels,
	fetchDevecoModelConfig,
	parseDevecoModelConfig,
	parseDevecoReasoningEfforts,
} from "./devecoCatalog";

/** 一份带分组、重复、黑名单与思考档位的目录。 */
const PAYLOAD = {
	code: 200,
	body: {
		version: "1",
		inner_models: [
			{
				protocol: "chat",
				group_name: "DeepSeek",
				group_name_cn: "深度求索",
				model_configs: [
					{
						id: "1",
						model_id: "DeepSeek-V4.1-Flash-1017",
						thinking_mode: "on",
						tool_call_mode: "tool_calls",
						reasoning_effort: '{"level":["low","high"],"default":"high"}',
						context_window: 131072,
						output: 16384,
						input_modalities: ["text", "image", "unknown"],
					},
					{
						id: "2",
						model_id: "blocked-model",
					},
				],
			},
			{
				protocol: "chat",
				group_name: "GLM",
				model_configs: [
					{
						id: "3",
						model_id: "GLM-5.3",
						thinking_mode: "off",
						tool_call_mode: "none",
						reasoning_effort: ["low", "medium"],
						context_window: 0,
						output: "4096",
						input_modalities: [],
					},
				],
				task_default_model_map: { blacklist: "blocked-model, another" },
			},
		],
	},
};

describe("parseDevecoModelConfig", () => {
	it("拆分组、去重、排除黑名单并归一化字段", () => {
		const entries = parseDevecoModelConfig(PAYLOAD);
		expect(entries.map((entry) => entry.id)).toEqual(["DeepSeek-V4.1-Flash-1017", "GLM-5.3"]);
		const deepseek = entries[0]!;
		expect(deepseek).toMatchObject({
			group: "DeepSeek",
			groupCn: "深度求索",
			reasoning: true,
			tools: true,
			contextWindow: 131072,
			maxOutputTokens: 16384,
			reasoningLevels: ["low", "high"],
			defaultReasoningEffort: "high",
			inputModalities: ["text", "image"],
		});
		const glm = entries[1]!;
		expect(glm).toMatchObject({
			reasoning: false,
			tools: false,
			contextWindow: 32768,
			maxOutputTokens: 4096,
			inputModalities: ["text"],
		});
	});

	it("拒绝非 200 与缺少 inner_models 的响应", () => {
		expect(() => parseDevecoModelConfig({ code: 401, message: "expired" })).toThrow("code 401");
		expect(() => parseDevecoModelConfig({ code: 200, body: {} })).toThrow("inner_models");
	});

	it("同一模型跨组重复时后出现的配置覆盖前面的", () => {
		const entries = parseDevecoModelConfig({
			code: 200,
			body: {
				inner_models: [
					{ group_name: "A", model_configs: [{ model_id: "same", thinking_mode: "off", context_window: 1000 }] },
					{ group_name: "B", model_configs: [{ model_id: "same", thinking_mode: "on", context_window: 2000 }] },
				],
			},
		});
		expect(entries).toHaveLength(1);
		expect(entries[0]).toMatchObject({ group: "B", reasoning: true, contextWindow: 2000 });
	});

	it("解析旧数组与非法 JSON 的思考档位", () => {
		expect(parseDevecoReasoningEfforts(["low", "high"])).toEqual({ levels: ["low", "high"] });
		expect(parseDevecoReasoningEfforts("[bad")).toEqual({ levels: [] });
		expect(parseDevecoReasoningEfforts('{"level":["low"],"default":"high"}')).toEqual({ levels: ["low"] });
	});
});

describe("devecoCatalogModels", () => {
	it("保留上游大小写并写全上下文、思考与工具能力", () => {
		const models = devecoCatalogModels(parseDevecoModelConfig(PAYLOAD));
		expect(models[0]).toMatchObject({
			id: "DeepSeek-V4.1-Flash-1017",
			upstreamId: "DeepSeek-V4.1-Flash-1017",
			protocol: "chat",
			metadata: {
				supportsReasoning: true,
				supportsTools: true,
				supportsVision: true,
				defaultReasoningEffort: "high",
				builtin: false,
			},
		});
	});

	it("内置回退只包含公开文档里的两个模型", () => {
		expect(DEVECO_FALLBACK_MODELS.map((model) => model.id)).toEqual(["DeepSeek-V4.1-Flash-1017", "GLM-5.3"]);
	});
});

describe("fetchDevecoModelConfig", () => {
	it("带 Bearer 与客户端版本请求目录", async () => {
		let seenUrl = "";
		let seenHeaders: Record<string, string> = {};
		const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
			seenUrl = String(input);
			seenHeaders = { ...(init?.headers as Record<string, string>) };
			return new Response(JSON.stringify(PAYLOAD), { status: 200 });
		}) as unknown as typeof fetch;
		const entries = await fetchDevecoModelConfig("access-1", fetchImpl);
		expect(entries).toHaveLength(2);
		expect(seenUrl).toContain("/codeGenie/modelConfig?localVersion=0&pluginVersion=CLI.0.3.1-stable");
		expect(seenHeaders["Authorization"]).toBe("Bearer access-1");
	});

	it("HTTP 401 提示重新登录", async () => {
		const fetchImpl = (async (): Promise<Response> => new Response("no", { status: 401 })) as unknown as typeof fetch;
		await expect(fetchDevecoModelConfig("access-1", fetchImpl)).rejects.toThrow("重新登录");
	});
});
