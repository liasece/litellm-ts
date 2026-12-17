import express from "express";
import request from "supertest";
import { dbConfigProvider } from "../../core/config/DbConfigProvider";
import { upstreamExchangeScope } from "../../middleware/UpstreamExchangeScope";
import { SpendUseCase } from "../../usecases/spend/SpendUseCase";
import type { Router as LiteLLMRouter } from "../../router/Router";
import type { Deployment } from "../../types/router";
import { registerCodexApiRoutes } from "./CodexApiEndpoints";

function deployment(modelName: string, contextWindow: number): Deployment {
	return {
		model_name: modelName,
		litellm_params: {
			model: `openai/${modelName}`,
			input_cost_per_token: 0.001,
			output_cost_per_token: 0.002,
		},
		model_info: {
			id: `${modelName}-deployment`,
			supports_reasoning: true,
			max_input_tokens: contextWindow,
		},
	};
}

function makeRouter(completion: jest.Mock, authorizedModels: string[] | null = null): LiteLLMRouter {
	const deployments = [deployment("solar", 500_000), deployment("deepseek-v4", 128_000)];
	const known = new Set(deployments.map((entry) => entry.model_name).concat(authorizedModels ?? []));
	return {
		completion: completion,
		hasModel: (model: string) => known.has(model),
		getDeployments: () => deployments,
		getModelGroupAliasTargets: () => [],
		supportsNativeResponses: () => false,
	} as unknown as LiteLLMRouter;
}

/**
 * ConfigRepository 与 DbConfigProvider 都按全表扫描读取；写路径是 insert/onConflictDoUpdate。
 * 这个最小内存库复刻两条路径，测试不启动 Postgres 也能观察配置落库与目录刷新。
 */
function makeConfigDb(initial: Record<string, unknown> = {}) {
	const store = new Map<string, unknown>(Object.entries(initial));
	const rows = (): Array<{ param_name: string; param_value: unknown }> =>
		Array.from(store, ([param_name, param_value]) => ({ param_name, param_value }));
	const selectAll = (): Promise<Array<{ param_name: string; param_value: unknown }>> => Promise.resolve(rows());
	const db = {
		select: () => ({
			from: () => {
				const promise = selectAll();
				return Object.assign(promise, { where: () => promise, limit: () => promise });
			},
		}),
		insert: () => ({
			values: (row: { param_name: string; param_value: unknown }) => ({
				onConflictDoUpdate: () => {
					store.set(row.param_name, row.param_value);
					return Promise.resolve();
				},
			}),
		}),
	};
	return { db: db, store: store };
}

function buildApp(router: LiteLLMRouter, db: unknown, authModels?: string[]): express.Express {
	const app = express();
	app.use(upstreamExchangeScope);
	app.use(express.json());
	app.use((req, _res, next) => {
		req.auth = {
			api_key: "sk-test",
			user_id: "user-1",
			...(authModels === undefined ? {} : { models: authModels }),
		} as never;
		next();
	});
	const expressRouter = express.Router();
	registerCodexApiRoutes(expressRouter, router, db as never);
	app.use(expressRouter);
	return app;
}

const aliasConfig = {
	default_model: "deepseek-v4",
	aliases: { "gpt-6.3-astra": "solar" },
};

describe("Codex API endpoints", () => {
	beforeEach(() => {
		jest.spyOn(dbConfigProvider, "getParam").mockResolvedValue({});
		jest.spyOn(SpendUseCase.prototype, "begin").mockResolvedValue(undefined);
	});
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("serves every configured Codex default slug with target deployment metadata", async () => {
		const { db } = makeConfigDb({ general_settings: { codex_api: aliasConfig } });
		const app = buildApp(makeRouter(jest.fn()), db);

		const response = await request(app).get("/codex-api/v1/models?client_version=0.178.0").expect(200);
		const models = response.body.models as Array<{ slug: string; display_name: string; context_window: number; visibility: string }>;
		expect(models).toHaveLength(31);
		expect(models.find((model) => model.slug === "gpt-6.3-astra")).toMatchObject({
			display_name: "GPT-6.3-Astra",
			context_window: 500_000,
		});
		expect(models.find((model) => model.slug === "gpt-6.2-sol")).toMatchObject({
			display_name: "GPT-6.2-Sol",
			context_window: 128_000,
		});
		expect(models.find((model) => model.slug === "codex-auto-review")?.visibility).toBe("hide");
	});

	it("authorizes the public Codex slug and routes the mapped target model", async () => {
		const completion = jest.fn().mockResolvedValue({
			id: "completion",
			model: "solar",
			choices: [{ message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
		const { db } = makeConfigDb({ general_settings: { codex_api: aliasConfig } });
		const app = buildApp(makeRouter(completion), db, ["gpt-6.3-astra"]);

		const catalog = await request(app).get("/codex-api/v1/models").expect(200);
		expect(catalog.body.models.map((model: { slug: string }) => model.slug)).toEqual(["gpt-6.3-astra"]);

		await request(app).post("/codex-api/v1/responses").send({ model: "gpt-6.2-sol", input: "hi", store: false }).expect(401);

		await request(app).post("/codex-api/v1/responses").send({ model: "gpt-6.3-astra", input: "hi", store: false }).expect(200);
		expect(completion.mock.calls[0]?.[0]).toBe("solar");

		const counted = await request(app)
			.post("/codex-api/v1/responses/input_tokens")
			.send({ model: "gpt-6.3-astra", input: "hi" })
			.expect(200);
		expect(counted.body.input_tokens).toBeGreaterThan(0);
	});

	it("returns a clear 400 when a requested Codex default has no configured target", async () => {
		const { db } = makeConfigDb({ general_settings: {} });
		const app = buildApp(makeRouter(jest.fn()), db);

		const response = await request(app)
			.post("/codex-api/v1/responses")
			.send({ model: "gpt-6.3-astra", input: "hi", store: false })
			.expect(400);
		expect(response.body.error.message).toContain("not configured");
	});
});
