/**
 * Embeddings 端点 — 将 /v1/embeddings 请求代理到目标 Provider
 *
 * 类似 Chat Completions 但专用于文本嵌入。
 * 支持标准 OpenAI Embeddings API 格式的输入。
 */

import type { Response, Router } from "express";
import { registerRoute } from "../core/api/registerRoute";
import { requestArrivalTime } from "../core/api/RequestArrival";
import { ApiError } from "../core/api/ApiError";
import type { Router as LiteLLMRouter } from "../router/Router";
import type { EmbeddingResponse } from "../types/embedding";
import { runCommonChecks } from "../auth/AuthChecks";
import type { DrizzleDb } from "../core/db/Database";
import { calculateAndSetCost, injectResponseCostHeader } from "../spend/log/SpendCost";
import { SpendUseCase } from "../usecases/spend/SpendUseCase";
import { extractDeploymentCustomCost } from "../router/RouterSpendInfo";
import { CallType } from "../types/spend";
import type { ModelResponse } from "../types/openai";
import { executeProviderRequest } from "../router/ProviderRequestExecutor";
import { attachUpstreamLogContext, createUpstreamLogContext, getUpstreamLogContext } from "../router/UpstreamLogContext";
import { applyPrivacyMaskingToUpstream } from "../privacy/PrivacyDispatch";
import { privacyScopeTargetOf } from "../privacy/PrivacyScope";
import { appendModelResolutionTrace, copyModelResolutionChain } from "../router/ModelResolutionTrace";
import { createPublishedModelResolutionTrace } from "../router/UpstreamExchange";
import { noteResolutionAppliedFeatures } from "../router/AppliedFeatures";

/**
 * 注册 Embeddings 路由到 Express Router
 *
 * 覆盖以下路径：
 * - POST /v1/embeddings（标准 OpenAI）
 * - POST /embeddings（简写）
 * @param expressRouter - Express Router 实例
 * @param litellmRouter - LiteLLM Router 实例
 * @param db - Drizzle 数据库实例；传入时记录 SpendLogs
 */
export function registerEmbeddingsRoutes(expressRouter: Router, litellmRouter: LiteLLMRouter, db?: DrizzleDb): void {
	const handler = createEmbeddingsHandler(litellmRouter, db);

	registerRoute(expressRouter, { method: "post", path: "/v1/embeddings" }, handler);
	registerRoute(expressRouter, { method: "post", path: "/embeddings" }, handler);
	registerRoute(expressRouter, { method: "post", path: "/engines/*/embeddings" }, handler);
	registerRoute(expressRouter, { method: "post", path: "/openai/deployments/*/embeddings" }, handler);
}

function getPathModel(req: import("express").Request): unknown {
	return req.params.model ?? req.params[0];
}

/**
 * 创建 Embeddings 请求处理器
 * @param litellmRouter - LiteLLM Router 实例
 * @param db - Drizzle 数据库实例；传入时记录 SpendLogs
 */
function createEmbeddingsHandler(litellmRouter: LiteLLMRouter, db: DrizzleDb | undefined) {
	const spendUseCase = new SpendUseCase(db, litellmRouter);
	return async (req: import("express").Request, res: Response): Promise<EmbeddingResponse> => {
		const model = getPathModel(req) ?? req.body.model;
		if (!model || typeof model !== "string") {
			throw ApiError.badRequest("model 字段缺失");
		}

		// 授权检查
		if (req.auth) {
			runCommonChecks(req.auth, model);
		}

		const input = req.body.input;
		if (!input) {
			throw ApiError.badRequest("input 字段缺失");
		}

		const optionalParams: Record<string, unknown> = { ...req.body };
		delete optionalParams.model;
		delete optionalParams.input;

		// 记账与 Dashboard TTFT 的起点：请求到达代理的时刻（含 body 解析、鉴权与费用预留）。
		const startTime = requestArrivalTime(req);
		const modelResolutionTrace = createPublishedModelResolutionTrace();
		const resolution = litellmRouter.resolveModelGroupWithTrace(model);
		appendModelResolutionTrace(modelResolutionTrace, 0, resolution);
		noteResolutionAppliedFeatures(resolution);

		// 部署选择不调用上游；reservation 随后覆盖当前组与所有 fallback deployment。
		const candidate = litellmRouter.getAvailableDeployment(model);
		if (!candidate) {
			throw ApiError.noDeploymentsAvailable(model, litellmRouter.getNoAvailableDeploymentInfo(model));
		}
		const { deployment, provider } = candidate;
		if (provider.transformEmbeddingRequest === undefined) {
			throw ApiError.badRequest(`Provider ${deployment.litellm_params.custom_llm_provider ?? "unknown"} does not support embeddings`);
		}
		const customCost = extractDeploymentCustomCost(deployment);
		const spend = await spendUseCase.begin(req, model, {
			callType: CallType.AEmbedding,
			requestBody: req.body,
			startTime: startTime,
		});

		let providerCompleted = false;
		let upstreamLogContext: import("../types/upstreamLog").UpstreamLogContext | undefined;
		try {
			const mergedParams: Record<string, unknown> = { ...deployment.litellm_params, ...optionalParams };
			const providerReq = provider.transformEmbeddingRequest(deployment.litellm_params.model, input, mergedParams);
			// 与 Router 同一处语义：deployment 已确定，发往上游前才按生效范围脱敏。
			applyPrivacyMaskingToUpstream(providerReq.body, privacyScopeTargetOf(deployment), "embeddings");
			const requestWithHeaders = {
				...providerReq,
				headers: { ...providerReq.headers, ...deployment.litellm_params.extra_headers },
			};
			upstreamLogContext = createUpstreamLogContext(requestWithHeaders, undefined, undefined, deployment);
			const timeoutSec = deployment.litellm_params.timeout;
			spend?.markProviderStarted();
			const execution = await executeProviderRequest(requestWithHeaders, {
				timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
				readJson: true,
			});
			upstreamLogContext = createUpstreamLogContext(requestWithHeaders, execution.response, execution.body, deployment);
			if (!execution.response.ok) {
				throw attachUpstreamLogContext(
					new ApiError(execution.response.status, `Provider 返回错误: ${JSON.stringify(execution.body ?? {})}`),
					upstreamLogContext,
				);
			}
			providerCompleted = true;

			const rawBody = execution.body as EmbeddingResponse;
			calculateAndSetCost(rawBody as unknown as ModelResponse, model, customCost);
			const usage = (rawBody as unknown as Record<string, unknown>)?.usage as Record<string, unknown> | undefined;
			if (usage && usage["cost"] !== undefined) {
				injectResponseCostHeader(res, usage["cost"] as number);
			}
			await spend?.settle({
				model: model,
				modelGroup: deployment.model_name,
				modelId: deployment.model_info?.id,
				customLlmProvider: upstreamLogContext.spendInfo?.customLlmProvider,
				apiBase: deployment.litellm_params.api_base,
				customCostPerToken: customCost,
				deploymentModel: deployment.litellm_params.model,
				messages: input,
				response: rawBody,
				upstreamLogContext: upstreamLogContext,
				usage: usage,
				fallbackModels: [model],
				modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
				attemptedRetries: 0,
			});
			return rawBody;
		} catch (error) {
			if (providerCompleted) {
				throw error;
			}
			await spend?.fail({
				model: model,
				messages: input,
				error: error,
				upstreamLogContext: getUpstreamLogContext(error) ?? upstreamLogContext,
				fallbackModels: [model],
				modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
				attemptedRetries: 0,
			});
			throw error;
		} finally {
			spend?.stop();
		}
	};
}
