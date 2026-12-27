/**
 * AnthropicUpstreamDispatch 单元测试
 *
 * 覆盖：
 * - stripProviderPrefix：provider 前缀剥离
 * - buildUpstreamAttempt：upstreamModel / api_key 兜底 / 无 deployment 返回 null
 * - requireUpstreamAttempt：模型不存在抛 400（PY ProxyModelNotFoundError）；
 *   模型存在但全部署冷却抛 429（Python 风格 no-deployments 消息）
 * - executeWithFallbackChain：
 *   - 直连成功（不触发 fallback）
 *   - provider 400 失败 → fallback 链下一跳成功（GLM 1211 场景，400 也 fallback）
 *   - 同组多 deployment：第一个失败后同组第二个继续承担
 *   - 失败未入冷却时同一 deployment 不重复尝试（attemptedDeploymentKeys 防死循环）
 *   - 链耗尽抛最后一个 provider 错误（保留 HTTP 状态码）
 *   - 模型不存在抛 400 / 模型存在但全冷却抛 429
 */
import { applyPrivacyMaskingToUpstream, runWithPrivacyRequest } from "../privacy/PrivacyDispatch";
import { parsePrivacyMaskingSettings } from "../privacy/PrivacyConfig";
import { PrivacyContext } from "../privacy/PrivacyContext";
import { privacyScopeTargetOf } from "../privacy/PrivacyScope";
import { RecoveryPendingError } from "../core/api/ProviderErrorPriority";
import { ApiError, type NoDeploymentsErrorInfo } from "../core/api/ApiError";
import type { Deployment } from "../types/router";
import type { ProviderConfig, ProviderRequest } from "../types/provider";
import type { ModelResponse } from "../types/openai";
import { DeepSeekProvider } from "../providers/DeepSeekProvider";
import {
	ProviderUpstreamError,
	buildUpstreamAttempt,
	executeWithFallbackChain,
	requireUpstreamAttempt,
	stripProviderPrefix,
	type FallbackExecutionStats,
	type FallbackRouterFacade,
	type UpstreamAttempt,
} from "./AnthropicUpstreamDispatch";
import { attachUpstreamLogContext, getUpstreamLogContext } from "../router/UpstreamLogContext";

// ========== Mock 构造 ==========

function makeDeployment(modelName: string, upstreamModel: string, deploymentId?: string): Deployment {
	return {
		model_name: modelName,
		litellm_params: { model: upstreamModel, api_key: `key-for-${modelName}` },
		model_info: deploymentId !== undefined ? { id: deploymentId } : undefined,
	} as Deployment;
}

/** 最小 ProviderConfig mock：transformRequest 产出固定 URL/headers */
function makeProvider(): ProviderConfig {
	const provider = {
		transformRequest: function (model: string, _messages: unknown, _params: Record<string, unknown>): ProviderRequest {
			return {
				url: `http://upstream.test/v1/messages?for=${model}`,
				method: "POST",
				headers: { authorization: "Bearer x" },
				body: {},
				model: model,
			};
		},
		transformResponse: function (_model: string, rawResponse: unknown): ModelResponse {
			return rawResponse as ModelResponse;
		},
	};
	return provider as unknown as ProviderConfig;
}

interface MockFacadeOptions {
	/** model → 可用 deployment 列表（按组） */
	deploymentsByModel: Record<string, Deployment[]>;
	/** fallback 链：model → 下一跳列表（按 depth 取） */
	fallbackChains?: Record<string, string[]>;
	/** 展开后的 fallback 计划：model → 候选顺序（提供时优先于 fallbackChains） */
	fallbackPlans?: Record<string, string[]>;
	/** recordDeploymentFailure 是否模拟冷却生效（true 时该 deployment 从可用列表移除） */
	cooldownOnFailure?: boolean;
	/** model → alias 解析结果 */
	modelResolutions?: Record<string, { inputModel: string; resolvedModel: string; resolutionPath: readonly string[] }>;
	/** model → provider；缺省使用固定测试 provider */
	providersByModel?: Record<string, ProviderConfig>;
	/** model → 无可用部署时的冷却诊断；缺省使用空列表 */
	noDeploymentInfoByModel?: Record<string, NoDeploymentsErrorInfo>;
}

class MockRouterFacade implements FallbackRouterFacade {
	readonly failures: Array<{ deploymentKey: string; error: Error }> = [];
	readonly successes: string[] = [];
	readonly maxFallbacks: number = 10;
	private readonly _cooledDown = new Set<string>();
	private readonly _options: MockFacadeOptions;

	constructor(options: MockFacadeOptions) {
		this._options = options;
		const plans = options.fallbackPlans;
		if (plans !== undefined) {
			this.getFallbackPlan = (model: string) =>
				(plans[model] ?? []).map((target) => ({ inputModel: target, resolvedModel: target, resolutionPath: [target] }));
		}
	}

	getAvailableDeployment(model: string): { deployment: Deployment; provider: ProviderConfig } | null {
		const deployments = this._options.deploymentsByModel[model] ?? [];
		const healthy = deployments.find((dep) => !this._cooledDown.has(dep.model_info?.id ?? dep.model_name));
		if (!healthy) {
			return null;
		}
		return { deployment: healthy, provider: this._options.providersByModel?.[model] ?? makeProvider() };
	}

	getNextFallback(model: string, fallbackDepth: number): string | null {
		const chain = this._options.fallbackChains?.[model] ?? [];
		return chain[fallbackDepth] ?? null;
	}

	/** 仅当用例显式提供计划时才实现；缺省让被测代码退回链式接口。 */
	getFallbackPlan?: (model: string) => Array<{ inputModel: string; resolvedModel: string; resolutionPath: string[] }>;

	resolveModelGroupWithTrace(model: string) {
		return this._options.modelResolutions?.[model] ?? { inputModel: model, resolvedModel: model, resolutionPath: [model] };
	}

	recordDeploymentSuccess(deployment: Deployment): void {
		this.successes.push(deployment.model_info?.id ?? deployment.model_name);
	}

	recordDeploymentFailure(deployment: Deployment, error: Error): void {
		const key = deployment.model_info?.id ?? deployment.model_name;
		this.failures.push({ deploymentKey: key, error: error });
		if (this._options.cooldownOnFailure === true) {
			this._cooledDown.add(key);
		}
	}

	hasModel(model: string): boolean {
		return model in this._options.deploymentsByModel;
	}

	getNoAvailableDeploymentInfo(model: string) {
		return this._options.noDeploymentInfoByModel?.[model] ?? { cooldownSeconds: 60, cooldownList: [], preCallChecks: true };
	}
}

// ========== stripProviderPrefix ==========

describe("stripProviderPrefix", () => {
	it("剥离 provider 前缀", () => {
		expect(stripProviderPrefix("anthropic/glm-4.7")).toBe("glm-4.7");
		expect(stripProviderPrefix("anthropic/deepseek-v4-flash")).toBe("deepseek-v4-flash");
	});

	it("无前缀时原样返回", () => {
		expect(stripProviderPrefix("glm-4.7")).toBe("glm-4.7");
	});
});

// ========== buildUpstreamAttempt ==========

describe("buildUpstreamAttempt", () => {
	it("upstreamModel 剥离 provider 前缀，URL/headers 来自 provider.transformRequest", () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: { "glm-4-7-anthropic": [makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7")] },
		});
		const attempt = buildUpstreamAttempt(facade, "glm-4-7-anthropic");
		expect(attempt).not.toBeNull();
		expect(attempt!.upstreamModel).toBe("glm-4.7");
		expect(attempt!.upstreamUrl).toContain("anthropic/glm-4.7");
		expect(attempt!.upstreamHeaders["authorization"]).toBe("Bearer x");
	});

	it("无可用 deployment 返回 null", () => {
		const facade = new MockRouterFacade({ deploymentsByModel: {} });
		expect(buildUpstreamAttempt(facade, "missing-model")).toBeNull();
	});

	it("DeepSeek deployment 使用 provider 的原生 Anthropic 出口", () => {
		const deployment = makeDeployment("deepseek-native", "deepseek/deepseek-v4-flash");
		const facade = new MockRouterFacade({
			deploymentsByModel: { "deepseek-native": [deployment] },
			providersByModel: { "deepseek-native": new DeepSeekProvider() },
		});

		const attempt = buildUpstreamAttempt(facade, "deepseek-native");

		expect(attempt).not.toBeNull();
		expect(attempt!.upstreamUrl).toBe("https://api.deepseek.com/anthropic/v1/messages");
		expect(attempt!.upstreamHeaders["x-api-key"]).toBe("key-for-deepseek-native");
		expect(attempt!.upstreamModel).toBe("deepseek-v4-flash");
	});
});

// ========== requireUpstreamAttempt ==========

describe("requireUpstreamAttempt", () => {
	it("模型不存在 → ApiError 400（PY ProxyModelNotFoundError，message 带 400: 前缀）", () => {
		const facade = new MockRouterFacade({ deploymentsByModel: {} });
		let caught: unknown;
		try {
			requireUpstreamAttempt(facade, "missing-model");
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(ApiError);
		expect((caught as ApiError).statusCode).toBe(400);
		expect((caught as ApiError).message).toBe(
			"400: {'error': 'anthropic_messages: Invalid model name passed in model=missing-model. Call `/v1/models` to view available models for your key.'}",
		);
		expect((caught as ApiError).errorType).toBe("None");
		expect((caught as ApiError).param).toBe("None");
	});

	it("模型存在但全部署冷却 → ApiError 429（Python 风格 no-deployments 消息）", () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: { "known-model": [makeDeployment("known-model", "anthropic/known")] },
			cooldownOnFailure: true,
		});
		// 手动冷却唯一 deployment，使 getAvailableDeployment 返回 null
		facade.recordDeploymentFailure(makeDeployment("known-model", "anthropic/known"), new Error("cool"));
		let caught: unknown;
		try {
			requireUpstreamAttempt(facade, "known-model");
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(ApiError);
		expect((caught as ApiError).statusCode).toBe(429);
		expect((caught as ApiError).message).toContain("No deployments available for selected model");
		expect((caught as ApiError).message).toContain("Passed model=known-model");
	});
});

// ========== executeWithFallbackChain ==========

describe("executeWithFallbackChain", () => {
	it("直连成功：不触发 fallback，登记 recordDeploymentSuccess", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: { "deepseek-coder-anthropic": [makeDeployment("deepseek-coder-anthropic", "anthropic/deepseek-v4-flash")] },
		});
		const seenModels: string[] = [];
		const result = await executeWithFallbackChain(
			facade,
			"deepseek-coder-anthropic",
			undefined,
			undefined,
			async (attempt: UpstreamAttempt) => {
				seenModels.push(attempt.upstreamModel);
				return "ok";
			},
		);
		expect(result).toBe("ok");
		expect(seenModels).toEqual(["deepseek-v4-flash"]);
		expect(facade.successes).toEqual(["deepseek-coder-anthropic"]);
		expect(facade.failures).toEqual([]);
	});

	it("记录初始与 fallback alias 路径，同组 deployment 重试不重复追加", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"request-alias": [
					makeDeployment("request-model", "anthropic/model-a", "dep-1"),
					makeDeployment("request-model", "anthropic/model-a-backup", "dep-2"),
				],
				"fallback-alias": [makeDeployment("fallback-model", "anthropic/model-b")],
			},
			fallbackChains: { "request-alias": ["fallback-alias"] },
			modelResolutions: {
				"request-alias": {
					inputModel: "request-alias",
					resolvedModel: "request-model",
					resolutionPath: ["request-alias", "request-model"],
				},
				"fallback-alias": {
					inputModel: "fallback-alias",
					resolvedModel: "fallback-model",
					resolutionPath: ["fallback-alias", "fallback-model"],
				},
			},
			cooldownOnFailure: true,
		});
		const stats: FallbackExecutionStats = { fallbackDepth: 0 };
		const seen: string[] = [];
		const result = await executeWithFallbackChain(
			facade,
			"request-alias",
			undefined,
			undefined,
			async (attempt) => {
				seen.push(attempt.deploymentKey);
				throw new ProviderUpstreamError(500, "failed");
			},
			{ stats: stats },
		).catch(() => "failed");
		expect(result).toBe("failed");
		expect(stats.modelResolutionChain).toEqual([
			{
				fallback_index: 0,
				input_model: "request-alias",
				resolved_model: "request-model",
				resolution_path: ["request-alias", "request-model"],
			},
			{
				fallback_index: 1,
				input_model: "fallback-alias",
				resolved_model: "fallback-model",
				resolution_path: ["fallback-alias", "fallback-model"],
			},
		]);
		expect(seen).toEqual(["dep-1", "dep-2", "fallback-model"]);
	});

	it("按请求级计划推进：目标的兄弟候选不会被跳过", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"glm-4-7-anthropic": [makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7")],
				"deepseek-coder-anthropic": [makeDeployment("deepseek-coder-anthropic", "anthropic/deepseek-v4-flash")],
				"qwen-anthropic": [makeDeployment("qwen-anthropic", "anthropic/qwen3.8")],
			},
			// 计划里 deepseek 之后还有同级候选 qwen；链式接口只认得 deepseek 的链首。
			fallbackChains: { "glm-4-7-anthropic": ["deepseek-coder-anthropic"], "deepseek-coder-anthropic": [] },
			fallbackPlans: { "glm-4-7-anthropic": ["deepseek-coder-anthropic", "qwen-anthropic"] },
			cooldownOnFailure: false,
		});
		const seenModels: string[] = [];
		const result = await executeWithFallbackChain(
			facade,
			"glm-4-7-anthropic",
			undefined,
			undefined,
			async (attempt: UpstreamAttempt) => {
				seenModels.push(attempt.upstreamModel);
				if (attempt.upstreamModel !== "qwen3.8") {
					throw new ProviderUpstreamError(500, "upstream down");
				}
				return "qwen-ok";
			},
		);
		expect(result).toBe("qwen-ok");
		expect(seenModels).toEqual(["glm-4.7", "deepseek-v4-flash", "qwen3.8"]);
	});

	it("无可用部署的 fallback trace 带上冷却中的上游 403，而不是只说没有部署", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"opencode-go/deepseek-v4.1-flash": [],
				"backup-anthropic": [makeDeployment("backup-anthropic", "anthropic/deepseek-v4-flash")],
			},
			fallbackChains: { "opencode-go/deepseek-v4.1-flash": ["backup-anthropic"] },
			noDeploymentInfoByModel: {
				"opencode-go/deepseek-v4.1-flash": {
					cooldownSeconds: 300,
					cooldownList: ["003e7685"],
					preCallChecks: true,
					cooldownContext: [
						{
							deployment_id: "003e7685",
							status_code: 403,
							error_message: "Cloudflare Error 1010: Access denied",
							cooldown_seconds: 300,
							started_at: "2026-11-19T09:53:51.000Z",
						},
					],
				},
			},
		});
		const stats: FallbackExecutionStats = { fallbackDepth: 0 };
		await executeWithFallbackChain(facade, "opencode-go/deepseek-v4.1-flash", undefined, undefined, async () => "fallback-ok", {
			stats: stats,
		});
		expect(stats.routingTrace?.[0]?.error_information).toMatchObject({
			error_type: "NoAvailableDeploymentError",
			error_code: 429,
		});
		expect(stats.routingTrace?.[0]?.error_information.error_message).toContain("Most recent cooldown (003e7685): HTTP 403");
		expect(stats.routingTrace?.[0]?.error_information.error_message).toContain("Cloudflare Error 1010");
	});

	it("provider 400 失败 → fallback 链下一跳成功（GLM 1211 场景）", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"glm-4-7-anthropic": [makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7")],
				"deepseek-coder-anthropic": [makeDeployment("deepseek-coder-anthropic", "anthropic/deepseek-v4-flash")],
			},
			fallbackChains: { "glm-4-7-anthropic": ["deepseek-coder-anthropic"] },
			// 400 非冷却目标：mock 不移除 deployment，靠 attemptedDeploymentKeys 防死循环
			cooldownOnFailure: false,
		});
		const seenModels: string[] = [];
		const result = await executeWithFallbackChain(
			facade,
			"glm-4-7-anthropic",
			undefined,
			undefined,
			async (attempt: UpstreamAttempt) => {
				seenModels.push(attempt.upstreamModel);
				if (attempt.upstreamModel === "glm-4.7") {
					throw new ProviderUpstreamError(400, "Provider 返回错误 (400): GLM 1211 模型不存在");
				}
				return "fallback-ok";
			},
		);
		expect(result).toBe("fallback-ok");
		// glm-4.7 只尝试一次（未入冷却也不重复打），随后 fallback 到 deepseek
		expect(seenModels).toEqual(["glm-4.7", "deepseek-v4-flash"]);
		expect(facade.failures).toHaveLength(1);
		expect(facade.failures[0]!.deploymentKey).toBe("glm-4-7-anthropic");
		expect(facade.failures[0]!.error).toBeInstanceOf(ProviderUpstreamError);
		expect(facade.successes).toEqual(["deepseek-coder-anthropic"]);
	});

	it("同组多 deployment：第一个失败入冷却后同组第二个继续承担，不推进 fallback 链", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"glm-4-7-anthropic": [
					makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7", "dep-1"),
					makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7-backup", "dep-2"),
				],
				"deepseek-coder-anthropic": [makeDeployment("deepseek-coder-anthropic", "anthropic/deepseek-v4-flash")],
			},
			fallbackChains: { "glm-4-7-anthropic": ["deepseek-coder-anthropic"] },
			cooldownOnFailure: true,
		});
		const seenKeys: string[] = [];
		const result = await executeWithFallbackChain(
			facade,
			"glm-4-7-anthropic",
			undefined,
			undefined,
			async (attempt: UpstreamAttempt) => {
				seenKeys.push(attempt.deploymentKey);
				if (attempt.deploymentKey === "dep-1") {
					throw new ProviderUpstreamError(429, "Provider 返回错误 (429): rate limited");
				}
				return "same-group-ok";
			},
		);
		expect(result).toBe("same-group-ok");
		expect(seenKeys).toEqual(["dep-1", "dep-2"]);
	});

	it("链耗尽：抛最后一个 provider 错误并保留 HTTP 状态码", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"glm-4-7-anthropic": [makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7")],
				"deepseek-coder-anthropic": [makeDeployment("deepseek-coder-anthropic", "anthropic/deepseek-v4-flash")],
			},
			fallbackChains: { "glm-4-7-anthropic": ["deepseek-coder-anthropic"] },
			cooldownOnFailure: true,
		});
		let caught: unknown;
		await executeWithFallbackChain(facade, "glm-4-7-anthropic", undefined, undefined, async (attempt: UpstreamAttempt) => {
			if (attempt.upstreamModel === "glm-4.7") {
				throw new ProviderUpstreamError(400, "Provider 返回错误 (400): GLM 1309 套餐到期");
			}
			throw new ProviderUpstreamError(500, "Provider 返回错误 (500): deepseek internal");
		}).catch((err) => {
			caught = err;
		});
		expect(caught).toBeInstanceOf(ApiError);
		expect((caught as ApiError).statusCode).toBe(500);
		expect((caught as ApiError).message).toContain("deepseek internal");
		expect(facade.failures).toHaveLength(2);
	});

	it("链耗尽重建 ApiError 时透传最后一次 attempt 的上游日志上下文", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"glm-4-7-anthropic": [makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7")],
			},
			cooldownOnFailure: true,
		});
		const upstreamLogContext = {
			request: { url: "https://open.bigmodel.cn/api/anthropic/v1/messages", method: "POST", headers: {}, body: {} },
			response: { status_code: 500, headers: {} },
		};
		let caught: unknown;
		await executeWithFallbackChain(facade, "glm-4-7-anthropic", undefined, undefined, async () => {
			throw attachUpstreamLogContext(new ProviderUpstreamError(500, "Provider 返回错误 (500)"), upstreamLogContext);
		}).catch((err) => {
			caught = err;
		});
		expect(caught).toBeInstanceOf(ApiError);
		expect(getUpstreamLogContext(caught)).toBe(upstreamLogContext);
	});

	it.each([400, 503])("隐私策略本地拒绝 %i 时保留拒绝原因，释放名额且不把请求交给后备", async (statusCode) => {
		const facade = new MockRouterFacade({
			deploymentsByModel: { main: [makeDeployment("main", "anthropic/main")], other: [makeDeployment("other", "anthropic/other")] },
			fallbackPlans: { main: ["other"] },
		});
		const release = jest.fn();
		const router = Object.assign(facade, { acquireActiveRequestSlot: async () => release });
		const settings = parsePrivacyMaskingSettings({ models: ["main"], kinds: { EMAIL: "block" }, fail_closed: true });
		const context = new PrivacyContext({ settings: settings, customWords: [], configuredSecrets: [], rules: settings.rules });
		const state = { context: context, settings: settings, provider: "", model: "", masked: false };
		const execute = jest.fn(async (attempt: UpstreamAttempt) => {
			const body = {
				get messages() {
					if (statusCode === 503) {
						throw new Error("masker unavailable");
					}
					return [{ role: "user", content: "probe@jit-mail.com" }];
				},
			};
			applyPrivacyMaskingToUpstream(body, privacyScopeTargetOf(attempt.deployment), "anthropic");
			return "unexpected";
		});
		const dispatch = () => executeWithFallbackChain(router, "main", undefined, undefined, execute);
		await expect(runWithPrivacyRequest(state, dispatch)).rejects.toMatchObject({
			statusCode: statusCode,
			errorType: statusCode === 400 ? "privacy_blocked" : "service_unavailable",
		});
		expect(execute).toHaveBeenCalledTimes(1);
		expect(release).toHaveBeenCalledTimes(1);
		expect(facade.failures).toHaveLength(0);
	});

	it("订阅账号正在验证时不覆盖前一跳真实上游错误及其来源", async () => {
		const router = new MockRouterFacade({
			deploymentsByModel: { main: [makeDeployment("main", "anthropic/main")], other: [makeDeployment("other", "anthropic/other")] },
			fallbackPlans: { main: ["other"] },
		});
		const context = {
			request: { url: "https://provider.example/v1/messages", method: "POST", headers: {}, body: {} },
			response: { status_code: 503, headers: {} },
		};
		const outcome = await executeWithFallbackChain(router, "main", undefined, undefined, async (attempt) => {
			if (attempt.deploymentKey === "main") {
				throw attachUpstreamLogContext(new ProviderUpstreamError(503, "service unavailable"), context);
			}
			throw new RecoveryPendingError("other");
		}).catch((error: unknown) => error);
		expect(outcome).toMatchObject({ statusCode: 503, message: "service unavailable" });
		expect(getUpstreamLogContext(outcome)).toBe(context);
	});

	it("客户端取消直接终止，不登记 deployment 失败或进入 fallback", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"glm-4-7-anthropic": [makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7")],
				"deepseek-coder-anthropic": [makeDeployment("deepseek-coder-anthropic", "anthropic/deepseek-v4-flash")],
			},
			fallbackChains: { "glm-4-7-anthropic": ["deepseek-coder-anthropic"] },
		});
		const abortError = new DOMException("Aborted", "AbortError");

		await expect(
			executeWithFallbackChain(facade, "glm-4-7-anthropic", undefined, undefined, async () => {
				throw abortError;
			}),
		).rejects.toBe(abortError);
		expect(facade.failures).toHaveLength(0);
	});

	it("网络错误（非 ProviderUpstreamError）也可 fallback", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"glm-4-7-anthropic": [makeDeployment("glm-4-7-anthropic", "anthropic/glm-4.7")],
				"deepseek-coder-anthropic": [makeDeployment("deepseek-coder-anthropic", "anthropic/deepseek-v4-flash")],
			},
			fallbackChains: { "glm-4-7-anthropic": ["deepseek-coder-anthropic"] },
			cooldownOnFailure: true,
		});
		const result = await executeWithFallbackChain(
			facade,
			"glm-4-7-anthropic",
			undefined,
			undefined,
			async (attempt: UpstreamAttempt) => {
				if (attempt.upstreamModel === "glm-4.7") {
					throw new TypeError("fetch failed");
				}
				return "recovered";
			},
		);
		expect(result).toBe("recovered");
		expect(facade.failures[0]!.error.name).toBe("APIConnectionError");
	});

	it("订阅桥抛「全部账号冷却中」的 ApiError 429 → 沿 fallback 链换下一候选成功", async () => {
		// 生产回归 38a5cf14：/v1/messages 请求 commandcode/deepseek-v4.1-flash 时全部
		// 订阅账号冷却，桥抛 429；修复前被包成 APIConnectionError，状态码语义丢失。
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"commandcode/deepseek-v4.1-flash": [makeDeployment("commandcode/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash")],
				"opencode-go/deepseek-v4.1-flash": [makeDeployment("opencode-go/deepseek-v4.1-flash", "deepseek-v4.1-flash")],
			},
			fallbackChains: { "commandcode/deepseek-v4.1-flash": ["opencode-go/deepseek-v4.1-flash"] },
			cooldownOnFailure: false,
		});
		const seenKeys: string[] = [];
		const result = await executeWithFallbackChain(
			facade,
			"commandcode/deepseek-v4.1-flash",
			undefined,
			undefined,
			async (attempt: UpstreamAttempt) => {
				seenKeys.push(attempt.deploymentKey);
				if (attempt.deploymentKey === "commandcode/deepseek-v4.1-flash") {
					throw ApiError.tooManyRequests(
						"所有 commandcode 订阅账号在该模型上都处于冷却中，请稍后重试（最近失败：HTTP 429: weekly usage limit）",
					);
				}
				return "fallback-ok";
			},
		);
		expect(result).toBe("fallback-ok");
		expect(seenKeys).toEqual(["commandcode/deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash"]);
		// 登记给冷却判定的失败保留 429 身份，而不是被当成网络错误豁免。
		expect(facade.failures).toHaveLength(1);
		expect(facade.failures[0]!.error).toBeInstanceOf(ProviderUpstreamError);
		expect((facade.failures[0]!.error as ProviderUpstreamError).status).toBe(429);
	});

	it("订阅桥抛 ApiError 429 且链耗尽 → 调用方看到 429 而不是 500", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: {
				"commandcode/deepseek-v4.1-flash": [makeDeployment("commandcode/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash")],
			},
		});
		let caught: unknown;
		await executeWithFallbackChain(facade, "commandcode/deepseek-v4.1-flash", undefined, undefined, async () => {
			throw ApiError.tooManyRequests(
				"所有 commandcode 订阅账号在该模型上都处于冷却中，请稍后重试（最近失败：HTTP 429: weekly usage limit）",
			);
		}).catch((err) => {
			caught = err;
		});
		expect(caught).toBeInstanceOf(ApiError);
		expect((caught as ApiError).statusCode).toBe(429);
		expect((caught as ApiError).message).toContain("冷却中");
	});

	it("模型不存在（无 deployment 且无 fallback）：抛 ApiError 400", async () => {
		const facade = new MockRouterFacade({ deploymentsByModel: {} });
		let caught: unknown;
		await executeWithFallbackChain(facade, "missing-model", undefined, undefined, async () => "unreachable").catch((err) => {
			caught = err;
		});
		expect(caught).toBeInstanceOf(ApiError);
		expect((caught as ApiError).statusCode).toBe(400);
		expect((caught as ApiError).message).toBe(
			"400: {'error': 'anthropic_messages: Invalid model name passed in model=missing-model. Call `/v1/models` to view available models for your key.'}",
		);
	});

	it("模型存在但全部署冷却且无 fallback：抛 ApiError 429", async () => {
		const facade = new MockRouterFacade({
			deploymentsByModel: { "known-model": [makeDeployment("known-model", "anthropic/known")] },
			cooldownOnFailure: true,
		});
		// 手动冷却唯一 deployment，使链上无可用 deployment
		facade.recordDeploymentFailure(makeDeployment("known-model", "anthropic/known"), new Error("cool"));
		let caught: unknown;
		await executeWithFallbackChain(facade, "known-model", undefined, undefined, async () => "unreachable").catch((err) => {
			caught = err;
		});
		expect(caught).toBeInstanceOf(ApiError);
		expect((caught as ApiError).statusCode).toBe(429);
		expect((caught as ApiError).message).toContain("No deployments available for selected model");
	});
});
