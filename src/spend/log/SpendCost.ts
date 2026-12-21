/**
 * 响应侧的费用计算与响应头注入。
 *
 * 单独拆出来的理由：它只读响应对象与部署单价，算出 `usage.cost` 并回写响应头，不碰数据库，
 * 也不参与结算。端点与流式中继都在响应路径上调用它，把这条纯计算链路从落账事务里分离出来，
 * 计费口径与账本写入可以各自迭代、各自测试。
 */

import { adjustCost, costTrackingConfigService, resolveCostProvider } from "../../cost/CostTrackingConfig";
import { costPerToken } from "../../cost/CostCalculator";
import type { ModelResponse, ModelResponseStream, Usage } from "../../types/openai";
import { normalizeUsageForSpend } from "../UsageNormalization";

/**
 * 计算并设置响应的花费
 *
 * 调用 costPerToken 计算费用并写入 response.usage.cost。
 * 兼容 OpenAI 和 Anthropic 两种字段命名方式。
 *
 * GAP 6: 新增 `customCostPerToken` 参数 — 对齐 PY deployment 级 per-token override。
 *   当 response 上挂载了 `_customCostPerToken`（由 Router 从 deployment.litellm_params 透传），
 *   或调用方显式传入时，costPerToken 走 custom 路径。
 * @param response - ModelResponse 或 ModelResponseStream
 * @param model - 模型名称
 * @param customCostPerToken - 可选 deployment 级 custom_cost_per_token 覆盖
 */
export function calculateAndSetCost(
	response: ModelResponse | ModelResponseStream,
	model: string,
	customCostPerToken?:
		| {
				input_cost_per_token?: number;
				output_cost_per_token?: number;
				cache_creation_input_token_cost?: number;
				cache_read_input_token_cost?: number;
		  }
		| undefined,
): void {
	const usage = (response as ModelResponse).usage as Usage | null | undefined;
	// Responses 的终态对象在上游未给出 usage 时是 null（不是 undefined），两者都表示没有用量可算。
	if (usage === undefined || usage === null) {
		return;
	}

	// GAP: 用 normalizeUsageForSpend 集中处理 input_tokens / prompt_tokens 等差异，
	// 与 trackSpendLog 入口的转换路径保持一致。
	const normalized = normalizeUsageForSpend(usage as unknown as Record<string, unknown>);
	const promptTokens = normalized?.prompt_tokens ?? usage.prompt_tokens ?? 0;
	const completionTokens = normalized?.completion_tokens ?? usage.completion_tokens ?? 0;
	const cachedTokens = normalized?.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
	const cacheCreationTokens =
		normalized?.cache_creation_input_tokens ??
		usage.prompt_tokens_details?.cache_creation_tokens ??
		usage.cache_creation_input_tokens ??
		0;
	// DIFF-003: Chat 使用 completion_tokens_details，Responses 使用
	// output_tokens_details；两者都要把 reasoning_tokens 透传到 costPerToken。
	const usageRecord = usage as unknown as Record<string, unknown>;
	const completionDetails = (usageRecord["completion_tokens_details"] ?? usageRecord["output_tokens_details"]) as
		| Record<string, unknown>
		| undefined;
	const reasoningTokens =
		typeof completionDetails?.["reasoning_tokens"] === "number" ? (completionDetails["reasoning_tokens"] as number) : 0;
	// GAP 6: 优先从 response._customCostPerToken 读取（Router 透传），其次用参数显式传入。
	// 批次 9: response._spendInfo.customCostPerToken（model_info/litellm_params 合并价格）
	// 介于两者之间——比 legacy _customCostPerToken（仅 litellm_params.custom_cost_per_token）更完整。
	const spendInfoCustom = (response as unknown as { _spendInfo?: { customCostPerToken?: unknown } })._spendInfo?.customCostPerToken;
	const legacyCustom = (response as unknown as { _customCostPerToken?: unknown })._customCostPerToken;
	const effectiveCustom = customCostPerToken ?? spendInfoCustom ?? legacyCustom;
	const customObj =
		typeof effectiveCustom === "object" && effectiveCustom !== null
			? (effectiveCustom as {
					input_cost_per_token?: number;
					output_cost_per_token?: number;
					cache_creation_input_token_cost?: number;
					cache_read_input_token_cost?: number;
				})
			: undefined;
	// GAP (COST-001): costPerToken 未知模型返回 0,0,0 静默（对齐 PY），无需 try/catch
	const modelCostMapEntry = (response as unknown as { _modelCostMap?: Record<string, unknown> })._modelCostMap;
	const info = (response as unknown as { _spendInfo?: { customLlmProvider?: string; deploymentModel?: string } })._spendInfo;
	const spendInfoProvider = info?.customLlmProvider;
	const { totalCost } = costPerToken(info?.deploymentModel ?? model, promptTokens, completionTokens, cacheCreationTokens, cachedTokens, {
		provider: spendInfoProvider,
		customCostPerToken: customObj,
		modelCostMap: modelCostMapEntry as never,
		// DIFF-003: 透传 reasoning_tokens
		reasoningTokens: reasoningTokens,
	});

	// 折扣/保证金：与落账同口径（provider 来自 Router 透传的 _spendInfo）
	const adjustedCost = adjustCost(totalCost, resolveCostProvider(spendInfoProvider, model), costTrackingConfigService.getSnapshot());

	// 在 usage 上设置 cost
	(usage as Usage & { cost?: number }).cost = adjustedCost.total;
}

/**
 * PY: Inject x-litellm-response-cost header into the Express response (logging middleware).
 * Call this after calculateAndSetCost has set usage.cost.
 * @param res - Express Response object
 * @param cost - total cost to inject
 */
export function injectResponseCostHeader(res: import("express").Response, cost: number): void {
	if (res && !res.headersSent) {
		res.setHeader("x-litellm-response-cost", String(cost));
	}
}
