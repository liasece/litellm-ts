/**
 * 上游信息合并与请求侧上限限缩的测试。
 *
 * 合并规则只有一条容易出错：上游只补空缺，配置/价目表已有值时不覆盖。请求侧规则
 * 同样只有一条：缓存里有上限且请求超限时把请求值压到上限，缓存缺失一律原样放行。
 */

import { buildEnrichedModelInfo } from "../../../proxy/modelGroupBuilder";
import { extractDeploymentCustomCost, extractDeploymentPeakPricing } from "../../../router/RouterSpendInfo";
import { applyUpstreamFills, buildUpstreamPayload } from "../../../proxy/upstreamModelOverlay";
import { clampUpstreamOutputLimit } from "./limits";
import type { UpstreamModelMetaRecord } from "./types";
import { registerUpstreamModelInfoService, resetUpstreamModelInfoService } from "../../../types/upstreamModelInfo";
import type { UpstreamModelInfoService } from "./service";
import type { SubscriptionSource } from "../types";

/**
 * 注册一个假服务：metadata() 供合并/计费读取，record() 供费用日志冻结抓取时间。
 * @param source - 来源
 * @param modelId - 模型
 * @param metadata - 归一化元信息
 */
function stubService(source: SubscriptionSource, modelId: string, metadata: Record<string, unknown>): void {
	const fetchedAt = new Date("2026-11-18T10:40:00.000Z");
	const record: UpstreamModelMetaRecord = {
		source: source,
		modelId: modelId,
		status: "ok",
		metadata: metadata as unknown as UpstreamModelMetaRecord["metadata"],
		fetchedAt: fetchedAt,
		expiresAt: new Date(fetchedAt.getTime() + 4 * 60 * 60_000),
	};
	const service = {
		metadata: (candidateSource: SubscriptionSource, candidateModel: string) =>
			candidateSource === source && candidateModel === modelId ? metadata : undefined,
		record: (candidateSource: SubscriptionSource, candidateModel: string) =>
			candidateSource === source && candidateModel === modelId ? record : undefined,
	};
	registerUpstreamModelInfoService(service as unknown as UpstreamModelInfoService);
}

describe("applyUpstreamFills", () => {
	it("只填空缺，不覆盖配置里的 0 与已有值", () => {
		const info: Record<string, unknown> = {
			max_input_tokens: 200_000,
			input_cost_per_token: 0,
			supports_vision: false,
		};
		const filled = applyUpstreamFills(info, {
			contextWindow: 1_000_000,
			maxOutputTokens: 131_072,
			inputCostPerToken: 1.4e-6,
			supportsVision: true,
			supportsTools: true,
		});
		expect(info["max_input_tokens"]).toBe(200_000);
		expect(info["input_cost_per_token"]).toBe(0);
		expect(info["supports_vision"]).toBe(false);
		expect(info["max_output_tokens"]).toBe(131_072);
		expect(info["supports_function_calling"]).toBe(true);
		expect(filled).toEqual(["max_output_tokens", "supports_function_calling"]);
	});

	it("没有上游元信息时不做任何修改", () => {
		const info: Record<string, unknown> = { max_input_tokens: null };
		expect(applyUpstreamFills(info, undefined)).toEqual([]);
		expect(info["max_input_tokens"]).toBeNull();
	});
});

describe("buildUpstreamPayload", () => {
	it("输出字段与过期标记，供界面提示使用", () => {
		const record: UpstreamModelMetaRecord = {
			source: "opencode-go",
			modelId: "glm-5.3",
			status: "ok",
			displayName: "GLM-5.3",
			metadata: { contextWindow: 1_000_000, maxOutputTokens: 131_072, inputCostPerToken: 1.4e-6 },
			fetchedAt: new Date("2026-11-18T00:00:00Z"),
			expiresAt: new Date("2026-11-18T04:00:00Z"),
		};
		const payload = buildUpstreamPayload({ source: "opencode-go", upstreamModel: "glm-5.3" }, record, ["max_output_tokens"]);
		expect(payload).toMatchObject({
			source: "opencode-go",
			upstream_model: "glm-5.3",
			status: "ok",
			stale: true,
			filled_fields: ["max_output_tokens"],
		});
		expect(payload.model_info).toMatchObject({
			max_input_tokens: 1_000_000,
			max_output_tokens: 131_072,
			input_cost_per_token: 1.4e-6,
		});
	});
});

describe("请求侧输出上限限缩", () => {
	afterEach(() => {
		resetUpstreamModelInfoService();
	});

	it("超过缓存中的上游上限时把请求值改写为上限", () => {
		stubService("opencode-go", "glm-5.3", { maxOutputTokens: 131_072 });
		const body = { model: "glm-5.3", messages: [], max_output_tokens: 384_000 };
		const clamped = clampUpstreamOutputLimit("opencode-go", "glm-5.3", body);
		expect(clamped!.limit).toBe(131_072);
		expect(clamped!.body["max_output_tokens"]).toBe(131_072);
		expect(clamped!.rewrites).toEqual([{ path: "max_output_tokens", before: 384_000, after: 131_072 }]);
		// 入参保持原样：调用方可能还要按它记录客户端原始请求。
		expect(body["max_output_tokens"]).toBe(384_000);

		expect(clampUpstreamOutputLimit("opencode-go", "glm-5.3", { max_output_tokens: 131_072 })).toBeUndefined();
	});

	it("四个入口协议的字段都会被改写", () => {
		stubService("opencode-go", "glm-5.3", { maxOutputTokens: 131_072 });
		expect(clampUpstreamOutputLimit("opencode-go", "glm-5.3", { max_tokens: 384_000 })!.body["max_tokens"]).toBe(131_072);
		expect(clampUpstreamOutputLimit("opencode-go", "glm-5.3", { max_completion_tokens: 384_000 })!.body["max_completion_tokens"]).toBe(
			131_072,
		);
		expect(clampUpstreamOutputLimit("opencode-go", "glm-5.3", { maxOutputTokens: 384_000 })!.body["maxOutputTokens"]).toBe(131_072);
		const gemini = clampUpstreamOutputLimit("opencode-go", "glm-5.3", {
			generationConfig: { maxOutputTokens: 384_000, temperature: 0.2 },
		});
		expect(gemini!.body["generationConfig"]).toEqual({ maxOutputTokens: 131_072, temperature: 0.2 });
		expect(gemini!.rewrites).toEqual([{ path: "generationConfig.maxOutputTokens", before: 384_000, after: 131_072 }]);
	});

	it("缓存里没有上限时原样放行", () => {
		stubService("opencode-go", "glm-5.3", {});
		expect(clampUpstreamOutputLimit("opencode-go", "glm-5.3", { max_output_tokens: 384_000 })).toBeUndefined();
		expect(clampUpstreamOutputLimit("codex", "gpt-6.2-sol", { max_output_tokens: 384_000 })).toBeUndefined();
	});

	it("思考预算跟着压到改写后的 max_tokens 以下", () => {
		// Messages 协议要求 budget_tokens 小于 max_tokens；只压 max_tokens 会把请求
		// 从「超输出上限」换成「预算大于上限」，上游照样 400。
		stubService("claude", "claude-opus-4-5", { maxOutputTokens: 64_000 });
		const clamped = clampUpstreamOutputLimit("claude", "claude-opus-4-5", {
			max_tokens: 128_000,
			thinking: { type: "enabled", budget_tokens: 100_000 },
		});
		expect(clamped!.body["max_tokens"]).toBe(64_000);
		expect(clamped!.body["thinking"]).toEqual({ type: "enabled", budget_tokens: 62_976 });
		expect(clamped!.rewrites).toEqual([
			{ path: "max_tokens", before: 128_000, after: 64_000 },
			{ path: "thinking.budget_tokens", before: 100_000, after: 62_976 },
		]);
		// 预算本来就在上限之内时不动思考块。
		const untouched = clampUpstreamOutputLimit("claude", "claude-opus-4-5", {
			max_tokens: 128_000,
			thinking: { type: "enabled", budget_tokens: 32_000 },
		});
		expect(untouched!.body["thinking"]).toEqual({ type: "enabled", budget_tokens: 32_000 });
		expect(untouched!.rewrites).toHaveLength(1);

		// 上限连最小预算（1024）都放不下时，开启思考本身就没有合法形态。
		stubService("claude", "claude-tiny", { maxOutputTokens: 1024 });
		const disabled = clampUpstreamOutputLimit("claude", "claude-tiny", {
			max_tokens: 4096,
			thinking: { type: "enabled", budget_tokens: 2048 },
		});
		expect(disabled!.body["thinking"]).toEqual({ type: "disabled" });
		expect(disabled!.rewrites).toEqual([
			{ path: "max_tokens", before: 4096, after: 1024 },
			{ path: "thinking.budget_tokens", before: 2048, after: "disabled" },
		]);
	});
});

describe("buildEnrichedModelInfo 的上游合并", () => {
	afterEach(() => {
		resetUpstreamModelInfoService();
	});

	it("只在模型配置缺失时填上游值，并报告被填字段", () => {
		stubService("opencode-go", "glm-5.3", { contextWindow: 1_000_000, maxOutputTokens: 131_072, inputCostPerToken: 1.4e-6 });
		const deployment = {
			model_name: "glm",
			litellm_params: { model: "glm-5.3", custom_llm_provider: "opencode-go" },
			model_info: { max_output_tokens: 4096 },
		} as unknown as Parameters<typeof buildEnrichedModelInfo>[0];
		const out = { filledFields: [] as string[] };
		const info = buildEnrichedModelInfo(deployment, "glm", {}, undefined, out);
		expect(info["max_output_tokens"]).toBe(4096);
		expect(info["max_input_tokens"]).toBe(1_000_000);
		expect(info["input_cost_per_token"]).toBe(1.4e-6);
		expect(out.filledFields).toEqual(expect.arrayContaining(["max_input_tokens", "input_cost_per_token"]));
		expect(out.filledFields).not.toContain("max_output_tokens");
	});
});

describe("费用来源标记", () => {
	afterEach(() => {
		resetUpstreamModelInfoService();
	});

	/** 造一个订阅来源的 deployment。 */
	function deployment(modelInfo: Record<string, unknown>): Parameters<typeof extractDeploymentCustomCost>[0] {
		return {
			model_name: "unknown-model",
			litellm_params: { model: "unknown-model", custom_llm_provider: "opencode-go" },
			model_info: modelInfo,
		} as unknown as Parameters<typeof extractDeploymentCustomCost>[0];
	}

	it("配置缺价时把上游补的单价标出来，spend 日志据此标注费用来源", () => {
		stubService("opencode-go", "unknown-model", { inputCostPerToken: 1.4e-6, outputCostPerToken: 4.4e-6 });
		const cost = extractDeploymentCustomCost(deployment({}));
		expect(cost?.upstream_priced_fields).toEqual(["input_cost_per_token", "output_cost_per_token"]);
		// 单价与抓取时间随请求冻结，上游之后调价不会改写这行日志的解释。
		expect(cost?.upstream_catalog).toEqual({
			source: "opencode-go",
			upstream_model: "unknown-model",
			fetched_at: "2026-11-18T10:40:00.000Z",
			unit_prices: { input_cost_per_token: 1.4e-6, output_cost_per_token: 4.4e-6 },
		});
	});

	it("表单遗留的 0 单价不算配置，仍按上游价计费并标注来源", () => {
		stubService("opencode-go", "unknown-model", { inputCostPerToken: 1.4e-6, outputCostPerToken: 4.4e-6 });
		// 历史数据把留空单价存成了 0；若把 0 当配置，上游价永远进不来，费用恒为 0。
		const deploymentWithZero = {
			model_name: "unknown-model",
			litellm_params: {
				model: "unknown-model",
				custom_llm_provider: "opencode-go",
				input_cost_per_token: 0,
				output_cost_per_token: 0,
			},
			model_info: {},
		} as unknown as Parameters<typeof extractDeploymentCustomCost>[0];
		const cost = extractDeploymentCustomCost(deploymentWithZero);
		expect(cost?.input_cost_per_token).toBeCloseTo(1.4e-6, 12);
		expect(cost?.output_cost_per_token).toBeCloseTo(4.4e-6, 12);
		expect(cost?.upstream_priced_fields).toEqual(["input_cost_per_token", "output_cost_per_token"]);
	});

	it("价目表靠模糊匹配认识这个模型时，配置缺价仍以上游目录价为准", () => {
		// glm-5.3 会被 PRICE_TABLE 的 glm 族规则命中，但那是启发式，和上游目录价口径不同。
		stubService("opencode-go", "glm-5.3", { inputCostPerToken: 1.17e-6, outputCostPerToken: 4.6e-6 });
		const deploymentWithFamilyPrice = {
			model_name: "glm-5.3",
			litellm_params: { model: "glm-5.3", custom_llm_provider: "opencode-go" },
			model_info: {},
		} as unknown as Parameters<typeof extractDeploymentCustomCost>[0];
		const cost = extractDeploymentCustomCost(deploymentWithFamilyPrice);
		expect(cost?.input_cost_per_token).toBeCloseTo(1.17e-6, 12);
		expect(cost?.upstream_priced_fields).toEqual(["input_cost_per_token", "output_cost_per_token"]);
	});

	it("配置已给价时不标上游，哪怕上游也有价格", () => {
		stubService("opencode-go", "unknown-model", { inputCostPerToken: 1.4e-6, outputCostPerToken: 4.4e-6 });
		const cost = extractDeploymentCustomCost(deployment({ input_cost_per_token: 1e-6 }));
		expect(cost?.upstream_priced_fields).toEqual(["output_cost_per_token"]);
	});

	it("上游的长上下文阶梯价只覆盖由上游补位的字段", () => {
		stubService("openkodo", "claude-haiku-5-5", {
			inputCostPerToken: 1e-7,
			outputCostPerToken: 5e-7,
			cacheReadCostPerToken: 1e-8,
			cacheWriteCostPerToken: 1.25e-7,
			priceTiers: [
				{
					thresholdTokens: 100_000,
					inputCostPerToken: 5e-7,
					outputCostPerToken: 2.5e-6,
					cacheReadCostPerToken: 5e-8,
					cacheWriteCostPerToken: 6.25e-7,
				},
			],
		});
		const openkodoDeployment = (modelInfo: Record<string, unknown>) =>
			({
				model_name: "claude-haiku-5-5",
				litellm_params: { model: "claude-haiku-5-5", custom_llm_provider: "openkodo" },
				model_info: modelInfo,
			}) as unknown as Parameters<typeof extractDeploymentCustomCost>[0];

		const cost = extractDeploymentCustomCost(openkodoDeployment({}));
		expect(cost?.long_context_tiers).toEqual([
			{
				threshold_tokens: 100_000,
				input_cost_per_token: 5e-7,
				output_cost_per_token: 2.5e-6,
				cache_read_input_token_cost: 5e-8,
				cache_creation_input_token_cost: 6.25e-7,
			},
		]);

		const configured = extractDeploymentCustomCost(openkodoDeployment({ input_cost_per_token: 2e-7 }));
		expect(configured?.long_context_tiers?.[0]?.input_cost_per_token).toBeUndefined();
		expect(configured?.long_context_tiers?.[0]?.output_cost_per_token).toBe(2.5e-6);
	});
});

describe("峰时规则的上游优先", () => {
	afterEach(() => {
		resetUpstreamModelInfoService();
	});

	/** 造一个带手写峰时配置的订阅部署。 */
	function deploymentWithPeak(
		provider: string,
		model: string,
		peak: Record<string, unknown> | undefined,
	): Parameters<typeof extractDeploymentPeakPricing>[0] {
		return {
			model_name: model,
			litellm_params: { model: model, custom_llm_provider: provider },
			model_info: peak === undefined ? {} : { peak_pricing: peak },
		} as unknown as Parameters<typeof extractDeploymentPeakPricing>[0];
	}

	/** 手写的两倍窗口，与 OpenCode 目录里的规则同形但时区写法不同。 */
	const HANDWRITTEN = {
		timezone: "Asia/Shanghai",
		windows: [
			{ days: [1, 2, 3, 4, 5], start: "09:00", end: "12:00" },
			{ days: [1, 2, 3, 4, 5], start: "14:00", end: "18:00" },
		],
		multiplier: 2,
	};

	it("OpenCode 目录有声明的倍率时以目录为准", () => {
		const fromCatalog = {
			timezone: "UTC",
			windows: [{ days: [1, 2, 3, 4, 5], start: "01:00", end: "04:00" }],
			multiplier: 2,
		};
		stubService("opencode-go", "deepseek-v4.1-flash", { peakPricing: fromCatalog, peakPricingEvaluated: true });
		const peak = extractDeploymentPeakPricing(deploymentWithPeak("opencode-go", "deepseek-v4.1-flash", HANDWRITTEN));
		expect(peak).toEqual(fromCatalog);
	});

	it("目录明确没有倍率时不再套用抄来的峰时窗口", () => {
		// CommandCode 不按峰谷计费，目录里也没有倍率；手写配置若被沿用，支出会虚增。
		stubService("commandcode", "deepseek-v4.1-flash", { contextWindow: 1_000_000, peakPricingEvaluated: true });
		const peak = extractDeploymentPeakPricing(deploymentWithPeak("commandcode", "deepseek-v4.1-flash", HANDWRITTEN));
		expect(peak).toBeUndefined();
	});

	it("目录还没抓到时按配置兜底，不能凭空免掉加价", () => {
		const peak = extractDeploymentPeakPricing(deploymentWithPeak("opencode-go", "never-fetched", HANDWRITTEN));
		expect(peak).toEqual(HANDWRITTEN);
	});

	it("升级前落库的旧记录没解析过峰时字段，仍按配置兜底", () => {
		// 旧记录里没有 peakPricingEvaluated，不能当成「上游确认没有加价」。
		stubService("opencode-go", "deepseek-v4.1-flash", { inputCostPerToken: 1.5e-7 });
		const peak = extractDeploymentPeakPricing(deploymentWithPeak("opencode-go", "deepseek-v4.1-flash", HANDWRITTEN));
		expect(peak).toEqual(HANDWRITTEN);
	});

	it("目录不表态这项约定的来源仍按配置计费", () => {
		// Codex 的目录没有倍率字段，也没有授权接管峰时规则。
		const peak = extractDeploymentPeakPricing(deploymentWithPeak("codex", "gpt-6-luna", HANDWRITTEN));
		expect(peak).toEqual(HANDWRITTEN);
	});
});
