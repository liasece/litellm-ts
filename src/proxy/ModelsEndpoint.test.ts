import type { Request } from "express";
import { ModelsController } from "./ModelsEndpoint";
import { Router } from "../router/Router";
import { RoutingStrategyName } from "../types/router";
import { dbConfigProvider } from "../core/config/DbConfigProvider";

/** 列表端点可能返回的两种形状：OpenAI 兼容列表，或 Anthropic/Claude Code 协商后的列表。 */
type ModelList = Awaited<ReturnType<ModelsController["listModels"]>>;
/** 只有 OpenAI 兼容形状带 `object: "list"`；Codex 目录只出现在这一支。 */
type OpenAiModelList = Extract<ModelList, { object: "list" }>;

/**
 * 伪造一个 Codex 客户端的请求对象。
 *
 * 只有 Codex 客户端会拿到 `models` 目录，所以凡是断言目录内容的用例都要带上它的身份头，
 * 否则测的就不是真实客户端的响应。`extra` 可覆盖头或补上 auth 之类的字段。
 */
function codexRequest(extra: Record<string, unknown> = {}): Request {
	const headers: Record<string, string> = { "user-agent": "codex_cli_rs/0.60.0 (Mac OS; arm64)" };
	return { get: (name: string) => headers[name.toLowerCase()], ...extra } as unknown as Request;
}

/**
 * 断言拿到的确实是 OpenAI 兼容列表，并把联合类型收窄。
 *
 * `listModels(request)` 的返回类型同时覆盖 Anthropic 协商形状，带 Codex 头的请求不会走那一支；
 * 在这里断言一次，后续对 `models` 目录和模型字段的断言就不用每行都强转。
 * @param response - 列表响应
 */
function openAiList(response: ModelList): OpenAiModelList {
	if (!("object" in response) || response.object !== "list") {
		throw new Error("expected the OpenAI-compatible model list, got the Anthropic shape");
	}
	return response;
}

function makeController(): { controller: ModelsController; router: Router } {
	const router = new Router({
		model_list: [
			{
				model_name: "secure-model",
				litellm_params: {
					model: "openai/gpt-4o",
					api_key: "sk-model-secret",
					api_token: "token-secret",
					max_tokens: 1024,
					extra_headers: { Authorization: "Bearer header-secret", "x-api-key": "nested-api-key" },
				},
				model_info: { id: "deployment-1", password: "model-info-secret" } as never,
			},
		],
		routing_strategy: RoutingStrategyName.SimpleShuffle,
		num_retries: 0,
	});
	return { controller: new ModelsController(router), router: router };
}

describe("ModelsEndpoint 单模型详情安全响应", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it.each(["long", "short"] as const)("%s 路径递归掩码秘密且不修改 Router deployment", async (pathKind) => {
		const { controller, router } = makeController();
		const req = { params: { model_id: "secure-model" } } as never;
		const response = pathKind === "long" ? await controller.getModel(req) : await controller.getModelShort(req);
		const serialized = JSON.stringify(response);

		expect(serialized).not.toContain("sk-model-secret");
		expect(serialized).not.toContain("token-secret");
		expect(serialized).not.toContain("header-secret");
		expect(serialized).not.toContain("nested-api-key");
		expect(serialized).not.toContain("model-info-secret");
		expect(response.litellm_params.api_key).toBe("********");
		expect(response.litellm_params.api_token).toBe("********");
		expect(response.litellm_params.max_tokens).toBe(1024);
		expect(response.litellm_params.extra_headers).toEqual({ Authorization: "********", "x-api-key": "********" });
		expect((response.model_info as Record<string, unknown>).password).toBe("********");

		const deployment = router.getDeployments()[0]!;
		expect(deployment.litellm_params.api_key).toBe("sk-model-secret");
		expect(deployment.litellm_params.api_token).toBe("token-secret");
		expect(deployment.litellm_params.extra_headers?.Authorization).toBe("Bearer header-secret");
		expect((deployment.model_info as Record<string, unknown>).password).toBe("model-info-secret");
	});

	it("在模型列表和详情中把已启用的内置视觉报告为图片输入能力", async () => {
		jest.spyOn(dbConfigProvider, "getParam").mockResolvedValue({
			vision: { enabled: true, handler_model: "vision-worker" },
		});
		const router = new Router({
			model_list: [
				{
					model_name: "text-with-vision",
					litellm_params: { model: "deepseek/text-model" },
					model_info: {
						supports_vision: false,
						supports_function_calling: true,
						enabled_builtin_capabilities: ["vision"],
					},
				},
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const controller = new ModelsController(router);

		const list = openAiList(await controller.listModels(codexRequest()));
		expect(list.data).toEqual([
			expect.objectContaining({
				id: "text-with-vision",
				supports_vision: true,
				input_modalities: ["text", "image"],
			}),
		]);
		expect(list.models).toEqual([
			expect.objectContaining({
				slug: "text-with-vision",
				input_modalities: ["text", "image"],
			}),
		]);
		expect(list.models?.[0]?.base_instructions.length).toBeGreaterThan(1_000);

		const detail = await controller.getModel({ params: { model_id: "text-with-vision" } } as never);
		expect(detail.model_info?.supports_vision).toBe(true);
		expect(router.getDeployments()[0]?.model_info?.supports_vision).toBe(false);
	});
});

describe("negotiated discovery and access scope", () => {
	it("only lists accessible discoverable logical models and emits Anthropic display names", async () => {
		const router = new Router({
			model_list: [
				{
					model_name: "visible",
					litellm_params: { model: "openai/gpt-6-sol" },
					model_info: { display_name: "Coding", service_tiers: ["priority"] },
				},
				{ model_name: "other", litellm_params: { model: "openai/gpt-6-sol" } },
				{ model_name: "hidden", litellm_params: { model: "openai/gpt-6-sol" }, model_info: { discoverable: false } },
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const controller = new ModelsController(router);
		const req = {
			auth: { models: ["visible", "hidden"] },
			get: (name: string) => (name === "anthropic-version" ? "2023-06-01" : undefined),
		} as never;
		const native = await controller.listModels(req);
		expect(native).toMatchObject({
			has_more: false,
			first_id: "visible",
			last_id: "visible",
			data: [{ id: "visible", display_name: "Coding", type: "model" }],
		});
		const legacy = openAiList(await controller.listModels(codexRequest()));
		expect(legacy.models?.find((model) => model.slug === "visible")?.service_tiers).toEqual([
			{ id: "priority", name: "priority", description: "" },
		]);
		expect(legacy.data.map((model) => model.id)).not.toContain("hidden");
	});

	it("Codex 目录只发给 Codex 客户端，其他调用方只拿 OpenAI 列表", async () => {
		const router = new Router({
			model_list: [{ model_name: "visible", litellm_params: { model: "openai/gpt-6-sol" } }],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const controller = new ModelsController(router);

		// 目录条目带 base_instructions 这类大字段，普通客户端不消费，不该为它付带宽。
		await expect(controller.listModels()).resolves.not.toHaveProperty("models");
		await expect(controller.listModels(codexRequest())).resolves.toHaveProperty("models");
		// originator 也是 Codex 的身份来源：订阅侧按同样的口径识别客户端。
		const originatorOnly = { get: (name: string) => (name === "originator" ? "codex_cli_rs" : undefined) } as never;
		await expect(controller.listModels(originatorOnly)).resolves.toHaveProperty("models");
	});
});

describe("OpenAI model shape and capacity extensions", () => {
	it("emits standard Model fields plus stable capacity metadata", async () => {
		const router = new Router({
			model_list: [
				{
					model_name: "capacity-model",
					litellm_params: { model: "openai/gpt-capacity" },
					model_info: {
						created: 1_700_000_000,
						shutdown_date: "2026-10-23",
						max_input_tokens: 128_000,
						max_output_tokens: 16_384,
					},
				},
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const controller = new ModelsController(router);

		const first = await controller.listModels();
		const second = await controller.listModels();
		expect(first.object).toBe("list");
		expect(first.data).toHaveLength(1);
		expect(first.data[0]).toMatchObject({
			id: "capacity-model",
			object: "model",
			created: 1_700_000_000,
			owned_by: "openai",
			shutdown_date: "2026-10-23",
			context_window: 128_000,
			max_output_tokens: 16_384,
		});
		expect(second.data[0]?.created).toBe(first.data[0]?.created);

		const detail = await controller.getModel({ params: { model_id: "capacity-model" } } as never);
		expect(detail).toMatchObject({
			id: "capacity-model",
			object: "model",
			created: 1_700_000_000,
			owned_by: "openai",
			shutdown_date: "2026-10-23",
			context_window: 128_000,
			max_output_tokens: 16_384,
		});
	});

	it("keeps created stable and reports null extensions when metadata is absent", async () => {
		const router = new Router({
			model_list: [
				{
					model_name: "unknown-model",
					litellm_params: { model: "unknown/unknown-model" },
				},
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const controller = new ModelsController(router);

		const first = await controller.listModels();
		const second = await controller.listModels();
		expect(first.data[0]?.created).toBe(second.data[0]?.created);
		expect(first.data[0]).toMatchObject({
			id: "unknown-model",
			object: "model",
			owned_by: "unknown",
			shutdown_date: null,
			context_window: null,
			max_output_tokens: null,
		});
	});
});

/**
 * 别名是一个可以独立调用的模型名，所以它必须出现在模型列表里。
 * 修复前别名完全没有行：只授了别名的密钥拿到空列表，明明能调用却看不到任何模型。
 */
describe("别名出现在模型发现面", () => {
	function makeAliasRouter(): Router {
		return new Router({
			model_list: [
				{
					model_name: "minimax",
					litellm_params: { model: "openai/minimax", custom_llm_provider: "openai" },
					model_info: { id: "deployment-minimax", max_input_tokens: 200_000, max_output_tokens: 8_000 },
				},
				{
					model_name: "deepseek",
					litellm_params: { model: "openai/deepseek", custom_llm_provider: "openai" },
				},
			],
			model_group_alias: {
				cheap: "minimax",
				"cost-aware": { model: "deepseek" },
				multi: { targets: ["minimax"], names: ["multi-a", "multi-b"] },
				"hidden-one": { model: "minimax", hidden: true },
				dangling: "no-such-group",
			},
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		} as never);
	}

	it("列表按别名自己的名字给出一行，元信息照抄目标模型组", async () => {
		const controller = new ModelsController(makeAliasRouter());
		const list = openAiList(await controller.listModels(codexRequest()));

		const aliasRow = list.data.find((model) => model.id === "cheap");
		const targetRow = list.data.find((model) => model.id === "minimax");
		expect(aliasRow).toBeDefined();
		expect(targetRow).toBeDefined();
		// 别名和它指向的模型组看起来完全一样，只有名字不同。
		expect(aliasRow).toMatchObject({
			object: "model",
			owned_by: targetRow!.owned_by,
			context_window: targetRow!.context_window,
			max_output_tokens: targetRow!.max_output_tokens,
			supports_vision: targetRow!.supports_vision,
			input_modalities: targetRow!.input_modalities,
		});
		expect(aliasRow!.context_window).toBe(200_000);
		// Codex 目录同步出现，否则 Codex 客户端拿不到别名的上下文窗口。
		expect(list.models?.find((model) => model.slug === "cheap")?.context_window).toBe(200_000);
	});

	it("多名字 alias 的每个名字都独立成行，元信息与主名字一致", async () => {
		const controller = new ModelsController(makeAliasRouter());
		const list = openAiList(await controller.listModels(codexRequest()));
		const primary = list.data.find((model) => model.id === "multi");

		for (const id of ["multi", "multi-a", "multi-b"]) {
			const row = list.data.find((model) => model.id === id);
			expect(row).toBeDefined();
			expect(row).toMatchObject({
				owned_by: primary!.owned_by,
				context_window: primary!.context_window,
				max_output_tokens: primary!.max_output_tokens,
				input_modalities: primary!.input_modalities,
			});
			expect(list.models?.find((model) => model.slug === id)).toBeDefined();
			await expect(controller.getModel({ params: { model_id: id } } as never)).resolves.toMatchObject({ id: id });
		}
	});

	it("隐藏别名只路由不列出，悬空别名不列出", async () => {
		const controller = new ModelsController(makeAliasRouter());
		const list = openAiList(await controller.listModels(codexRequest()));
		const ids = list.data.map((model) => model.id);

		expect(ids).toContain("cheap");
		expect(ids).toContain("cost-aware");
		expect(ids).not.toContain("hidden-one");
		expect(ids).not.toContain("dangling");
		expect(list.models?.map((model) => model.slug)).not.toContain("hidden-one");
	});

	it("按别名查询详情返回它的目标部署，id 仍是别名", async () => {
		const controller = new ModelsController(makeAliasRouter());
		const detail = await controller.getModel({ params: { model_id: "cheap" } } as never);

		expect(detail.id).toBe("cheap");
		expect(detail.context_window).toBe(200_000);
		expect(detail.litellm_params.model).toBe("openai/minimax");
		// 隐藏别名可以按名字访问：隐藏只影响列表，不影响调用。
		await expect(controller.getModel({ params: { model_id: "hidden-one" } } as never)).resolves.toMatchObject({
			id: "hidden-one",
		});
	});

	it("只授了别名的密钥能在列表里看到该别名", async () => {
		const controller = new ModelsController(makeAliasRouter());
		const request = { auth: { models: ["cheap"] } } as never;

		const list = await controller.listModels(request);
		expect(list.data.map((model) => model.id)).toEqual(["cheap"]);
		await expect(controller.getModel({ params: { model_id: "cheap" }, auth: { models: ["cheap"] } } as never)).resolves.toMatchObject({
			id: "cheap",
		});
		// 没有该别名权限的密钥查不到它。
		await expect(controller.getModel({ params: { model_id: "cheap" }, auth: { models: ["minimax"] } } as never)).rejects.toMatchObject({
			statusCode: 404,
		});
	});

	it("多名字 alias 的授权按名字独立判断，不会因分组共享配置而扩大范围", async () => {
		const controller = new ModelsController(makeAliasRouter());
		const request = { auth: { models: ["multi-a"] } } as never;

		const list = await controller.listModels(request);
		expect(list.data.map((model) => model.id)).toEqual(["multi-a"]);
		await expect(
			controller.getModel({ params: { model_id: "multi-a" }, auth: { models: ["multi-a"] } } as never),
		).resolves.toMatchObject({ id: "multi-a" });
		await expect(
			controller.getModel({ params: { model_id: "multi-b" }, auth: { models: ["multi-a"] } } as never),
		).rejects.toMatchObject({ statusCode: 404 });
	});
});

describe("思考档位声明", () => {
	it("Gemini 3/4 声明完整档位，客户端不会在发请求前砍掉 xhigh 与 max", async () => {
		const router = new Router({
			model_list: [
				{
					model_name: "gemini-4-hydrogen",
					litellm_params: { model: "gemini-4-hydrogen-high", custom_llm_provider: "antigravity-subscription" },
					model_info: { supports_reasoning: true, force_reasoning_effort: "max" } as never,
				},
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const controller = new ModelsController(router);

		const list = openAiList(await controller.listModels(codexRequest()));
		expect(list.data[0]?.supports_reasoning).toBe(true);
		expect(list.data[0]?.supported_reasoning_levels.map((level) => level.effort)).toEqual(["low", "medium", "high", "xhigh", "max"]);
		// Codex 目录与 OpenAI 列表必须同源，否则两个客户端看到的档位不一样。
		expect(list.models?.[0]?.supported_reasoning_levels.map((level) => level.effort)).toEqual([
			"low",
			"medium",
			"high",
			"xhigh",
			"max",
		]);
	});

	it("不接受思考档位的模型给出空表，避免客户端误发 reasoning_effort", async () => {
		const router = new Router({
			model_list: [{ model_name: "plain-model", litellm_params: { model: "openai/gpt-4o" } }],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const controller = new ModelsController(router);

		const list = openAiList(await controller.listModels());
		expect(list.data[0]?.supports_reasoning).toBe(false);
		expect(list.data[0]?.supported_reasoning_levels).toEqual([]);
	});
});
