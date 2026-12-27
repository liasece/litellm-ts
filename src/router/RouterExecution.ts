/**
 * RouterExecution — _executeWithFallback 主循环
 *
 * 把 Router 中最庞大的 _executeWithFallback 实现抽到独立模块。
 * 通过一个 RouterExecContext 暴露 Router 的状态/依赖（cooldown / tpmRpmLimiter /
 * fallbackHandler / provider registry / counts maps 等），让主循环只关心控制流。
 *
 * 对齐 PY `router.py:5537-5963` 的 async_function_with_fallbacks。
 *
 * 子模块拆分（T18 修复 >500 effective lines）：
 *   - RouterExecutionTypes.ts            —— 共享类型（RouterExecContext / helpers）
 *   - RouterExecutionFallbackDispatch.ts —— CW/CP/general fallback 派发
 *   - RouterExecutionBackoff.ts          —— 重试前 sleep 秒数计算
 */
import { runWithRecoveryAlternative, RecoveryPendingError } from "./RecoveryRoute";
import { setTimeout as delay } from "node:timers/promises";
import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";
import { PrivacyBlockedError } from "../privacy/PrivacyDispatch";

import {
	ContextWindowExceededError,
	ContentPolicyViolationError,
	InternalServerError,
	RouterRateLimitErrorBasic,
} from "../core/api/RouterErrors";
import { ApiError, HTTP_STATUS, formatNoDeploymentsAvailableMessage } from "../core/api/ApiError";
import { categorizeProviderError } from "../core/api/ProviderFailure";
import { logger } from "../core/utils/logger";
import {
	extractRetryAfterFromError,
	extractRetryAfterFromResponse,
	checkContentFilterOn200Response,
	buildCooldownDecision,
	providerStreamChunkError,
} from "./RouterExecutor";
import { chooseInformativeProviderError } from "../core/api/ProviderErrorPriority";
import { getRetryPolicyOverride, shouldRetryThisError } from "./RouterRetryPolicy";
import { currentRequestRoutingContext } from "./RequestRoutingContext";
import { getDeploymentKey, getModelGroupName } from "./RouterModelGroupCache";
import { invokeRouterCallback } from "./RouterCallbacks";
import { buildResponseHeaders } from "./RouterResponseHeaders";
import { checkReasoningResponse, guardReasoningStream } from "./ReasoningRepetition";
import { buildDeploymentSpendInfo, resolveDeploymentProvider } from "./RouterSpendInfo";
import { maskCooldownEntries } from "./CooldownMasking";
import { buildCooldownDiagnostics } from "./CooldownDiagnostics";
import type { Deployment, RetryPolicy } from "../types/router";
import { tryRouteToFallback, tryRouteToFallbackForMock, FallbackErrorKind } from "./RouterExecutionFallbackDispatch";
import { fallbackPlanFor, nextPlannedFallback } from "./FallbackPlanCursor";
import { computeSleepBeforeRetry } from "./RouterExecutionBackoff";
import { appendModelResolutionTrace, appendRoutingTrace, copyModelResolutionChain, copyRoutingTrace } from "./ModelResolutionTrace";
import { publishModelResolutionTrace, recordUpstreamStreamError } from "./UpstreamExchange";
import { noteResolutionAppliedFeatures } from "./AppliedFeatures";
import { attachUpstreamLogContext, getUpstreamLogContext } from "./UpstreamLogContext";
import { StreamSessionState } from "../core/stream/StreamSemantics";
import {
	attachStreamFallbackDecision,
	recordStreamFallbackDecision,
	type StreamFallbackDecision,
} from "../core/stream/StreamFallbackDecision";
import { adaptFallbackStream } from "./RouterStreamWrapper";
import { streamErrorPayloadMessage } from "./StreamErrorPayload";
import type {
	RouterExecContext,
	ExecutionRequest,
	ExecutionHelpers,
	GetCandidateFn,
	EstimateInputTokensFn,
	ExecuteRequestFn,
	MatchDeploymentPatternFn,
	GetHealthyDeploymentsFn,
	DispatchMockPreviousErrorFn,
} from "./RouterExecutionTypes";

// 透传共享类型，外部模块（Router.ts 等）继续从本文件 import
export type {
	RouterExecContext,
	ExecutionRequest,
	ExecutionHelpers,
	GetCandidateFn,
	EstimateInputTokensFn,
	ExecuteRequestFn,
	MatchDeploymentPatternFn,
	GetHealthyDeploymentsFn,
	DispatchMockPreviousErrorFn,
};

/**
 * PY route_llm_request 中 acompletion 的 route 名（litellm/proxy/route_llm_request.py
 * ROUTE_ENDPOINT_MAPPING 映射），用于未知模型 400 消息——Router.completion 主循环
 * 对应 PY acompletion 入口。
 */
export const CHAT_COMPLETIONS_ROUTE_NAME = "/chat/completions";

/**
 * PY ProxyException 对无 type/param 属性的异常以字符串 "None" 填充
 * （getattr(e, "type", "None")，对齐 ApiError 的 PYTHON_NONE_FILL）。
 */
const PYTHON_NONE_FILL = "None";

/**
 * 构造 PY ProxyModelNotFoundError detail 的 dict repr 消息（litellm/proxy/route_llm_request.py:100）：
 * `{'error': '<route>: Invalid model name passed in model=<model>. Call \`/v1/models\` to view available models for your key.'}`
 * PY 实测为单引号 dict repr（HTTPException detail 经 ProxyException str() 序列化）。
 * @param route - PY route 名（如 "/chat/completions" / "anthropic_messages"）
 * @param model - 客户端请求的模型名
 */
export function formatInvalidModelMessage(route: string, model: string): string {
	return `{'error': '${route}: Invalid model name passed in model=${model}. Call \`/v1/models\` to view available models for your key.'}`;
}

/**
 * 构造未知模型 400 错误（PY ProxyModelNotFoundError 对齐）：
 * HTTP 400 + type/param 均为 "None"。/v1/messages 路径的消息需再加 "400: " 前缀
 * （PY anthropic_messages 端点 str(HTTPException) 包装），由调用方拼接。
 * @param message - formatInvalidModelMessage 产出（或其加前缀变体）
 */
export function buildInvalidModelError(message: string): ApiError {
	return new ApiError(HTTP_STATUS.BAD_REQUEST, message, PYTHON_NONE_FILL, PYTHON_NONE_FILL);
}

/**
 * 模型存在性判定（忽略冷却状态），区分"模型不存在"（400）与"模型存在但全部署冷却"（429）。
 * 对齐 PY route_llm_request 校验层（litellm/proxy/route_llm_request.py:477-498）：
 * model_list pattern 命中（含 alias 解析、通配符、provider 前缀剥离）/
 * deployment id 命中（PY has_model_id）/ litellm_params.model 命中（PY deployment_names）。
 * fallback 命中不在此判定——主循环在有 fallback 时已递归，到达本判定点即无 fallback。
 * @param deployments - 全部署列表
 * @param matchDeploymentPattern - deployment 与模型名的 pattern 匹配函数
 * @param resolvedModel - model_group_alias 解析后的模型名
 * @param rawModel - 客户端请求的原始模型名（deployment id / deployment_names 匹配用）
 */
export function isKnownModel(
	deployments: Deployment[],
	matchDeploymentPattern: MatchDeploymentPatternFn,
	resolvedModel: string,
	rawModel: string,
): boolean {
	return deployments.some(
		(dep) => matchDeploymentPattern(dep, resolvedModel) || dep.model_info?.id === rawModel || dep.litellm_params.model === rawModel,
	);
}

/**
 * 主入口：执行带 fallback 的 completion。行为完全等价于 Router._executeWithFallback，
 * 拆分目的仅为控制 Router.ts 行数。
 * @param ctx
 * @param request
 * @param helpers
 */
export async function executeWithFallback(
	ctx: RouterExecContext,
	request: ExecutionRequest,
	helpers: ExecutionHelpers,
): Promise<Record<string, unknown>> {
	const req =
		request.optionalParams["stream"] === true
			? {
					...request,
					streamAbortController: request.streamAbortController ?? new AbortController(),
					// 每轮解析后只计实际模型组。把 free 这样的入口别名也算一次会挤掉最后一个备用模型。
					streamAttemptedModels: request.streamAttemptedModels ?? new Set<string>(),
				}
			: request;
	const clientSignal = currentRequestRoutingContext()?.clientSignal;
	clientSignal?.throwIfAborted();
	const streamSignal = req.streamAbortController?.signal;
	const signal = clientSignal && streamSignal ? AbortSignal.any([clientSignal, streamSignal]) : (clientSignal ?? streamSignal);
	const { model, messages, optionalParams, fallbackDepth, fallbackModels, previousError, modelResolutionTrace } = req;
	const effectiveFallbackModels: string[] = fallbackModels.length > 0 ? fallbackModels : [model];

	const {
		getCandidate,
		estimateInputTokens,
		estimateInputTokenUpperBound,
		executeRequest,
		matchDeploymentPattern,
		getHealthyDeployments,
	} = helpers;

	if (fallbackDepth >= ctx.maxFallbacks) {
		throw previousError ?? new Error(`Max fallback depth (${ctx.maxFallbacks}) reached for model "${model}"`);
	}

	const modelResolution = ctx.fallbackHandler.resolveModelGroupWithTrace(model);
	appendModelResolutionTrace(modelResolutionTrace, fallbackDepth, modelResolution);
	noteResolutionAppliedFeatures(modelResolution);
	// 路由已解析：把请求级轨迹发布到请求作用域，在途日志补写器据此补写 alias 展开链与 fallback 决策。
	if (modelResolutionTrace !== undefined) {
		publishModelResolutionTrace(modelResolutionTrace);
	}

	// GAP (MOCK-001): 异步入口 mock_testing_* 钩子抛出的异常（previousError），
	// 按异常类型路由到对应的专属 fallback chain（对齐 PY async_function_with_retries）。
	if (previousError !== undefined && fallbackDepth === 0) {
		// 顺序：CW → CP → general（不传 previousError，因为这是 mock 入口的初始派发）
		const mockDispatch = tryRouteToFallbackForMock({
			ctx: ctx,
			req: req,
			helpers: helpers,
			model: model,
			error: previousError,
			runExecution: executeWithFallback,
		});
		if (mockDispatch) {
			return mockDispatch;
		}
		// DIFF-015: 无 general fallback 时，直接 rethrow mock_testing_fallbacks 抛的异常，
		// 避免被后续 fetch 路径的 TypeError 覆盖（PY 行为：始终抛 InternalServerError）。
		if (previousError instanceof InternalServerError) {
			throw previousError;
		}
	}

	// PY: per-request model_group_retry_policy - simple replace, no merge (GAP #15)
	const perRequestRetryPolicy = optionalParams["model_group_retry_policy"] as Record<string, RetryPolicy> | undefined;
	const effectiveRetryPolicyOverride: Record<string, RetryPolicy> | undefined = perRequestRetryPolicy ?? ctx.modelGroupRetryPolicy;
	// DIFF-RT-02: 优先用 FallbackHandler.resolveModelGroup 解析（合并 alias 路径）
	const resolvedModel = modelResolution.resolvedModel;
	req.streamAttemptedModels?.add(resolvedModel);
	// GAP 10: 从分布式 cache backend (Redis 等) warm 本地 cooldown 状态
	const candidateKeys = ctx.deployments.filter((d) => matchDeploymentPattern(d, resolvedModel)).map((d) => getDeploymentKey(d));
	if (candidateKeys.length > 0) {
		await ctx.cooldownManager.hydrateFromBackend(candidateKeys);
	}
	const candidate = getCandidate(resolvedModel, messages, {
		remaining: () =>
			fallbackPlanFor(ctx, req)
				.slice(req.fallbackCursor ?? 0)
				.filter((entry) => !req.streamAttemptedModels?.has(entry.resolvedModel))
				.slice(0, Math.max(0, ctx.maxFallbacks - Math.max(fallbackDepth + 1, req.streamAttemptedModels?.size ?? 0))),
	});

	if (!candidate) {
		// 同一次 no-deployments 分支内共用一份冷却快照：fallback trace、最终 429 文案与日志
		// 必须解释同一个「为什么」，不能一处说没有部署、另一处才给出上游 403。
		const activeCooldowns = ctx.cooldownManager.getActiveCooldowns(candidateKeys);
		const cooldownList = activeCooldowns.length > 0 ? maskCooldownEntries(activeCooldowns) : undefined;
		const cooldownSeconds =
			(activeCooldowns.length > 0
				? Math.min(...activeCooldowns.map(([, cacheValue]) => cacheValue.cooldown_time))
				: ctx.cooldownTimeMs) / 1000;
		const allDeploymentKeys = ctx.deployments.map((dep) => getDeploymentKey(dep));
		const allActiveCooldownKeys = ctx.cooldownManager.getActiveCooldowns(allDeploymentKeys).map(([deploymentKey]) => deploymentKey);
		const noDeploymentInfo = {
			cooldownSeconds: cooldownSeconds,
			cooldownList: allActiveCooldownKeys,
			preCallChecks: ctx.preCallChecks,
			...(activeCooldowns.length === 0 ? {} : { cooldownContext: buildCooldownDiagnostics(activeCooldowns) }),
		};
		// 计划游标保证「同一棵树的所有兄弟候选」按配置顺序推进；fallbackDepth 只是跳数计数器
		// （max_fallbacks 上限 / 响应头 attemptedFallbacks）。
		const planned = nextPlannedFallback(ctx, req);
		if (planned) {
			const nextFallback = planned.entry;
			const noDeploymentError = Object.assign(ApiError.noDeploymentsAvailable(resolvedModel, noDeploymentInfo), {
				name: "NoAvailableDeploymentError",
			});
			appendRoutingTrace(modelResolutionTrace, {
				fromModel: model,
				toResolution: nextFallback,
				routingType: "general_fallback",
				reason: "no_available_deployment",
				error: noDeploymentError,
			});
			return executeWithFallback(
				ctx,
				{
					...req,
					fallbackDepth: fallbackDepth + 1,
					model: nextFallback.inputModel,
					fallbackModels: [...effectiveFallbackModels, nextFallback.resolvedModel],
					fallbackPlan: fallbackPlanFor(ctx, req),
					fallbackCursor: planned.cursor,
				},
				helpers,
			);
		}
		// 模型不存在（model_list/alias 无命中、非 deployment id、非 deployment_names，
		// 且无 fallback——有 fallback 上面已递归）→ 400，对齐 PY route_llm_request
		// ProxyModelNotFoundError；模型存在但全部署冷却 → 走下方 429 no-deployments。
		if (!isKnownModel(ctx.deployments, matchDeploymentPattern, resolvedModel, model)) {
			throw buildInvalidModelError(formatInvalidModelMessage(CHAT_COMPLETIONS_ROUTE_NAME, model));
		}
		// DIFF-RT-02 + DIFF-RT-04: healthy=0 且无 fallback 时，对齐 PY router.py:9445,9507
		// 抛 RouterRateLimitErrorBasic 携带 cooldown_time + cooldown_list 字段。
		// 消息文本对齐 PY RouterRateLimitError（types/router.py:688）实测格式。
		throw new RouterRateLimitErrorBasic(formatNoDeploymentsAvailableMessage(model, noDeploymentInfo), {
			model: model,
			// 无冷却条目时消息回退 Router 默认 cooldown_time，该字段必须同源同值：
			// 客户端自动重试读的 Retry-After 由它换算，缺省会让「Try again in N seconds」
			// 只剩人读得懂、下游拿不到任何退避提示。
			cooldown_time: cooldownSeconds * 1000,

			cooldown_list: cooldownList,
			// 本次请求没有触达上游，真正的失败原因只存在于冷却条目里；带进日志才能解释
			// "为什么这一个组突然没有可用部署"（生产里出现过只剩一句 429 的日志无从定位）。
			cooldown_context: buildCooldownDiagnostics(activeCooldowns),
		});
	}

	const { deployment, provider } = candidate;
	// GAP 6/9: 跟踪 pre_call_checks 是否已通过 atomic checkAndReserve 占用 RPM slot，
	// 避免成功路径重复 incrementRequest 造成 double-count。
	let rpmSlotPreReserved = false;

	const depKey = getDeploymentKey(deployment);

	if (ctx.preCallChecks) {
		if (!ctx.optionalPreCallChecks || ctx.optionalPreCallChecks["deployment_affinity"] !== false) {
			const maxInputTokens = deployment.model_info?.max_input_tokens;
			if (maxInputTokens !== undefined) {
				// 先用字节上界判断：token 数不会超过 UTF-8 字节数，字节都没超上限就无需分词。
				// 长上下文请求动辄数百 KB，每个候选都整包 cl100k 编码会把事件循环顶住。
				const upperBound = estimateInputTokenUpperBound?.(messages) ?? Number.POSITIVE_INFINITY;
				if (upperBound > maxInputTokens) {
					const estimatedTokens = estimateInputTokens(messages);
					if (estimatedTokens > maxInputTokens) {
						logger.warn(
							`Context window exceeded on ${deployment.model_name}: estimated ${estimatedTokens} > ${maxInputTokens}`,
						);
						const error = new ContextWindowExceededError(
							`Context window exceeded on ${deployment.model_name}: estimated ${estimatedTokens} > ${maxInputTokens}`,
						);
						const dispatched = tryRouteToFallback({
							ctx: ctx,
							req: req,
							helpers: helpers,
							model: model,
							error: error,
							deployment: deployment,
							errorKind: FallbackErrorKind.Categorized,
							runExecution: executeWithFallback,
						});
						if (dispatched) {
							return dispatched;
						}
						throw error;
					}
				}
			}
		}
	}
	if (ctx.reserveUsageSlot || (ctx.preCallChecks && ctx.optionalPreCallChecks?.["model_rate_limit"] !== false)) {
		const rpmLimit = ctx.reserveUsageSlot
			? (deployment.rpm ?? deployment.litellm_params.rpm ?? deployment.model_info?.rpm)
			: deployment.litellm_params.rpm;
		const tpmLimit = ctx.reserveUsageSlot
			? (deployment.tpm ?? deployment.litellm_params.tpm ?? deployment.model_info?.tpm)
			: deployment.litellm_params.tpm;
		if (ctx.reserveUsageSlot || rpmLimit !== undefined || tpmLimit !== undefined) {
			const estimatedInputTokens = tpmLimit === undefined ? 0 : estimateInputTokens(messages);
			const reserved = ctx.reserveUsageSlot
				? ctx.tpmRpmLimiter.tryReserveSync(depKey, tpmLimit, rpmLimit, estimatedInputTokens)
				: await ctx.tpmRpmLimiter.checkAndReserve(depKey, tpmLimit, rpmLimit, estimatedInputTokens);
			if (!reserved) {
				const usage = ctx.tpmRpmLimiter.getUsage(depKey);
				logger.warn(
					`Rate limit reached on ${deployment.model_name} (rpm=${usage.rpm}/${rpmLimit ?? "-"}, tpm=${usage.tpm}/${tpmLimit ?? "-"}), trying fallback`,
				);
				const planned = nextPlannedFallback(ctx, req);
				if (planned) {
					const nextFallback = planned.entry;
					const rateLimitError = Object.assign(
						new Error(
							`Rate limit reached on ${deployment.model_name} (rpm=${usage.rpm}/${rpmLimit ?? "-"}, tpm=${usage.tpm}/${tpmLimit ?? "-"})`,
						),
						{ name: "RateLimitError", statusCode: 429 },
					);
					appendRoutingTrace(modelResolutionTrace, {
						fromModel: model,
						toResolution: nextFallback,
						routingType: "general_fallback",
						reason: "rate_limit",
						error: rateLimitError,
						attemptedDeployment: deployment.model_name,
					});
					return executeWithFallback(
						ctx,
						{
							...req,
							fallbackDepth: fallbackDepth + 1,
							model: nextFallback.inputModel,
							fallbackModels: [...effectiveFallbackModels, nextFallback.resolvedModel],
							fallbackPlan: fallbackPlanFor(ctx, req),
							fallbackCursor: planned.cursor,
						},
						helpers,
					);
				}
				throw new Error(
					`Rate limit exceeded on ${deployment.model_name} and no fallback available (rpm=${usage.rpm}/${rpmLimit ?? "-"}, tpm=${usage.tpm}/${tpmLimit ?? "-"})`,
				);
			}
			rpmSlotPreReserved = true;
		}
	}

	// 并发满额不是上游故障，不能抛 429：在部署门禁上按到达顺序等名额释放后再继续。
	const releaseActiveSlot = await ctx.acquireActiveRequestSlot(deployment);

	const requestRetries = optionalParams["num_retries"];
	const hasRequestRetries = typeof requestRetries === "number" && Number.isInteger(requestRetries) && requestRetries >= 0;
	let observedRetryLimit = hasRequestRetries ? requestRetries : (deployment.litellm_params.num_retries ?? ctx.numRetries);
	let streamOwnsSlot = false;
	let slotReleased = false;
	const releaseSlot = (): void => {
		if (!slotReleased) {
			slotReleased = true;
			clientSignal?.removeEventListener("abort", releaseSlot);
			releaseActiveSlot();
		}
	};
	const startTime = Date.now();
	let retryAfterHeader: string | undefined;
	let originalError: Error | null = null;
	const recordFailure = (error: Error, retryAfterHeader?: string): void => {
		// DIFF-008: 同模型组部署数（与 Router._countSameGroupDeployments 等价）
		const targetGroup = getModelGroupName(deployment);
		const sameGroupCount = ctx.deployments.filter((d) => getModelGroupName(d) === targetGroup).length;

		const decision = buildCooldownDecision({
			deployment: deployment,
			error: error,
			sameGroupCount: sameGroupCount,
			retryAfterHeader: retryAfterHeader,
			// PY deployment_callback_on_failure：缺省冷却时长取 router.cooldown_time
			// （litellm/router.py:6176-6180 `_time_to_cooldown = self.cooldown_time`），
			// 与 Router.recordDeploymentFailure 的直连路径一致；retry_after 仅是
			// 重试退避下限，不能作为冷却缺省（未配置时为 0 导致冷却空操作）。
			defaultCooldownTimeMs: ctx.cooldownTimeMs,
			cooldownManager: ctx.cooldownManager,
			routerAllowedFails: ctx.allowedFails,
		});
		if (decision.shouldCooldown) {
			ctx.cooldownManager.markFailed(depKey, decision.cooldownDurationMs, decision.statusCode, error.message);
			ctx.cooldownManager.recordFailure(depKey);
		}
	};

	try {
		let lastError: Error | null = null;
		const deploymentRetries =
			typeof optionalParams["num_retries"] === "number"
				? optionalParams["num_retries"]
				: (deployment.litellm_params.num_retries ?? ctx.numRetries);
		let maxRetries = deploymentRetries > 0 ? deploymentRetries : 0;
		let maxRetriesForHeaders = maxRetries;

		for (let attempt = 0; attempt <= maxRetries; attempt++) {
			try {
				// 等待部署名额或退避期间客户端也可能已经离开。
				signal?.throwIfAborted();
				const execResult = await runWithRecoveryAlternative(candidate.hasRecoveryAlternative, () =>
					executeRequest(provider, deployment, messages, optionalParams, signal),
				);
				signal?.throwIfAborted();
				const { response, body, ttft, stream } = execResult;
				const responseProtocol = execResult.responseProtocol ?? "chat_completions";
				const elapsed = Date.now() - startTime;
				const usageForLatency = (body as Record<string, unknown>)?.usage as Record<string, unknown> | undefined;
				const completionTokens =
					usageForLatency && typeof usageForLatency["completion_tokens"] === "number"
						? (usageForLatency["completion_tokens"] as number)
						: usageForLatency && typeof usageForLatency["output_tokens"] === "number"
							? (usageForLatency["output_tokens"] as number)
							: undefined;
				const normalizedLatency = completionTokens && completionTokens > 0 ? elapsed / completionTokens : elapsed;

				const samples = ctx.latencySamples.get(depKey) ?? [];
				samples.push(normalizedLatency);
				if (samples.length > ctx.recentLatencyCount) {
					samples.shift();
				}
				ctx.latencySamples.set(depKey, samples);
				const avgLatency = samples.reduce((a, b) => a + b, 0) / samples.length;
				ctx.latencies.set(depKey, avgLatency);

				const isStreamReq = optionalParams["stream"] === true;
				if (isStreamReq && ttft > 0 && !stream) {
					ctx.ttft.set(depKey, ttft);
				}

				if (!response.ok) {
					const serializedBody = typeof body === "string" ? body : JSON.stringify(body);
					const bodyStr =
						serializedBody && serializedBody.length > 0 ? serializedBody : `Provider returned HTTP ${response.status}`;
					const categorizedError = categorizeProviderError(
						response.status,
						redactConfiguredSecrets(bodyStr, {
							...deployment.litellm_params,
							...execResult.upstreamLogContext?.request.headers,
						}),
						resolveDeploymentProvider(deployment),
					);
					attachUpstreamLogContext(categorizedError, execResult.upstreamLogContext);
					lastError = categorizedError;
					if (originalError === null) {
						originalError = categorizedError;
					}
					retryAfterHeader = extractRetryAfterFromResponse(response);

					if (categorizedError instanceof ContextWindowExceededError || categorizedError instanceof ContentPolicyViolationError) {
						const dispatched = tryRouteToFallback({
							ctx: ctx,
							req: req,
							helpers: helpers,
							model: model,
							error: categorizedError,
							deployment: deployment,
							errorKind: FallbackErrorKind.Categorized,
							runExecution: executeWithFallback,
						});
						if (dispatched) {
							return dispatched;
						}
					}

					const retryPolicyOverride = hasRequestRetries
						? undefined
						: getRetryPolicyOverride(
								categorizedError,
								ctx.retryPolicy,
								model,
								ctx.modelGroupRetryPolicy,
								effectiveRetryPolicyOverride,
							);

					let shouldRetry: boolean;
					if (retryPolicyOverride !== undefined) {
						shouldRetry = true;
					} else {
						try {
							shouldRetry = shouldRetryThisError(
								response.status,
								model,
								categorizedError,
								ctx.fallbackHandler,
								ctx.deployments.length,
								getHealthyDeployments(model).length,
							);
						} catch (shouldRetryErr) {
							lastError = shouldRetryErr instanceof Error ? shouldRetryErr : categorizedError;
							throw lastError;
						}
					}
					if (!shouldRetry) {
						break;
					}

					const responseEffectiveMaxRetries = retryPolicyOverride !== undefined ? retryPolicyOverride : maxRetries;
					maxRetries = responseEffectiveMaxRetries;
					maxRetriesForHeaders = responseEffectiveMaxRetries;
					observedRetryLimit = responseEffectiveMaxRetries;
					if (attempt < responseEffectiveMaxRetries) {
						invokeRouterCallback(ctx.routerCallbacks, "onRetry", deployment, attempt, categorizedError);
						const sleepSec = computeSleepBeforeRetry({
							error: categorizedError,
							numRetries: attempt,
							healthyDeployments: getHealthyDeployments(model),
							allDeployments: ctx.deployments,
							retryAfterHeader: retryAfterHeader,
							extractFromError: extractRetryAfterFromError,
							cooldownTimeMs: ctx.retryAfter * 1000,
						});
						if (sleepSec === 0) {
							continue;
						} else {
							await delay(sleepSec * 1000, undefined, { signal: signal });
						}
					}
					continue;
				}

				if (!stream) {
					checkReasoningResponse(deployment, body);
				}

				// GAP #11: PY checks 200 responses for content_filter finish_reason
				checkContentFilterOn200Response(body, model, deployment.model_name, ctx.fallbackHandler);

				if (!stream) {
					ctx.cooldownManager.recordSuccess(depKey);
				}
				if (!rpmSlotPreReserved) {
					ctx.tpmRpmLimiter.incrementRequest(depKey);
				}

				try {
					const usage = (body as Record<string, unknown>)?.usage as Record<string, unknown> | undefined;
					if (usage && (usage["total_tokens"] as number)) {
						ctx.tpmRpmLimiter.incrementTokens(depKey, usage["total_tokens"] as number);
					}
				} catch {
					// Token tracking is best-effort
				}

				if (isStreamReq && stream) {
					streamOwnsSlot = true;
					clientSignal?.addEventListener("abort", releaseSlot, { once: true });
					let publicStreamResult: Record<string, unknown> = {};
					let closingStream = false;
					let fallbackStream: AsyncGenerator<unknown> | undefined;
					const deploymentProvider = resolveDeploymentProvider(deployment);
					const streamProtocol = responseProtocol === "responses" ? "responses" : "chat_completions";
					let currentDecision: StreamFallbackDecision | undefined;
					const decide = (decision: StreamFallbackDecision): StreamFallbackDecision => {
						currentDecision = recordStreamFallbackDecision(decision, streamProtocol);
						publicStreamResult["_fallbackDecision"] = currentDecision;
						return currentDecision;
					};
					const preserveDecision = (): void => {
						if (currentDecision !== undefined) {
							publicStreamResult["_fallbackDecision"] = currentDecision;
						}
					};
					const ownedStream = (async function* () {
						// 单一提交状态机：envelope/思考/usage 不锁定候选，只有真正写出的答案才锁定。
						const streamSession = new StreamSessionState();
						let emitted = false;
						try {
							for await (const chunk of guardReasoningStream(stream, response, deployment)) {
								if (typeof chunk === "object" && chunk !== null) {
									const chunkRecord = chunk as Record<string, unknown>;
									// provider 策略同时识别 chat 的 {error} 与 Responses 的 response.failed，
									// 并把 HTTP 200 错误体里的等价状态带进 Router 的 fallback/冷却判断。
									const chunkError = providerStreamChunkError(deploymentProvider, chunkRecord);
									if (chunkError !== undefined) {
										recordUpstreamStreamError(chunkRecord);
										throw chunkError;
									}
								}
								if (!emitted) {
									const value = execResult.ttft;
									if (ctx.recordTtft) {
										ctx.recordTtft(deployment, value);
									} else {
										ctx.ttft.set(depKey, value);
									}
								}
								emitted = true;
								streamSession.observe(chunk);
								yield chunk;
							}
							ctx.cooldownManager.recordSuccess(depKey);
							invokeRouterCallback(ctx.routerCallbacks, "onSuccess", deployment, body, Date.now() - startTime);
						} catch (error) {
							const streamFailure = error instanceof Error ? error : new Error(String(error));
							streamFailure.message = redactConfiguredSecrets(streamFailure.message, {
								...deployment.litellm_params,
								...execResult.upstreamLogContext?.request.headers,
							});
							const attemptedModels = req.streamAttemptedModels ?? new Set<string>();
							attemptedModels.add(resolvedModel);
							if (closingStream || signal?.aborted) {
								if (!closingStream && signal?.aborted) {
									const decision = decide({
										outcome: "aborted",
										reason: "client_aborted",
										attempted_models: [...attemptedModels],
									});
									attachStreamFallbackDecision(streamFailure, decision);
								}
								return;
							}
							recordFailure(streamFailure);
							invokeRouterCallback(ctx.routerCallbacks, "onFailure", deployment, streamFailure);
							// 只有已经下发答案内容时才能就地终结；包络/思考阶段断流仍然可以换候选。
							if (streamSession.answerLocked) {
								const decision = decide({
									outcome: "skipped",
									reason: "answer_committed",
									attempted_models: [...attemptedModels],
									...(streamSession.lockedBy === undefined ? {} : { locked_by: streamSession.lockedBy }),
								});
								attachStreamFallbackDecision(streamFailure, decision);
								if (responseProtocol === "responses") {
									// 原生 Responses 的调用方只认 response.failed 终态；不能在这里注入 chat 的
									// {error} 块，否则 relay 会把它当成坏帧，重新压成 503。
									throw streamFailure;
								}
								yield { error: streamFailure.message };
								return;
							}
							// Share attempts across nested streams; siblings must never be replayed.
							// 计划里已经按深度优先排好兄弟与下游候选，这里只需从游标继续；
							// 旧的「重新查当前模型的第一层链」会丢掉配置里靠后的兄弟目标。
							const plan = fallbackPlanFor(ctx, req);
							// 备用候选也在回答前失败时，保留触发切换的错误。其余错误单独记入上游尝试。
							const finalFailure = chooseInformativeProviderError(req.previousError, streamFailure);
							releaseSlot();
							for (let cursor = req.fallbackCursor ?? 0; cursor < plan.length; cursor++) {
								if (closingStream || signal?.aborted) {
									if (!closingStream && signal?.aborted) {
										const decision = decide({
											outcome: "aborted",
											reason: "client_aborted",
											attempted_models: [...attemptedModels],
										});
										attachStreamFallbackDecision(streamFailure, decision);
									}
									return;
								}
								const nextResolution = plan[cursor]!;
								if (attemptedModels.has(nextResolution.resolvedModel) || attemptedModels.size >= ctx.maxFallbacks) {
									continue;
								}
								attemptedModels.add(nextResolution.resolvedModel);
								ctx.fallbackHandler.forgetSessionAliasAffinity();
								appendRoutingTrace(modelResolutionTrace, {
									fromModel: model,
									toResolution: nextResolution,
									routingType: "general_fallback",
									error: streamFailure,
									attemptedDeployment: deployment.model_name,
								});
								try {
									const result = await executeWithFallback(
										ctx,
										{
											...req,
											model: nextResolution.inputModel,
											fallbackDepth: fallbackDepth + 1,
											fallbackModels: [...effectiveFallbackModels, nextResolution.resolvedModel],
											previousError: finalFailure,
											streamAttemptedModels: attemptedModels,
											fallbackPlan: plan,
											fallbackCursor: cursor + 1,
										},
										helpers,
									);
									if (result["stream"]) {
										fallbackStream = result["stream"] as AsyncGenerator<unknown>;
										const fallbackProtocol =
											result["_responseProtocol"] === "responses" ? "responses" : "chat_completions";
										const adapted = adaptFallbackStream(
											fallbackStream,
											responseProtocol,
											fallbackProtocol,
											model,
											nextResolution.resolvedModel,
										);
										for await (const chunk of adapted) {
											streamSession.observe(chunk);
											Object.assign(publicStreamResult, {
												...result,
												stream: publicStreamResult["stream"],
												_responseProtocol: responseProtocol,
											});
											attachUpstreamLogContext(publicStreamResult, getUpstreamLogContext(result));
											preserveDecision();
											yield chunk;
										}
										decide({
											outcome: "fallback_succeeded",
											reason: "failure_before_answer",
											attempted_models: [...attemptedModels],
										});
										return;
									}
								} catch (failure) {
									if (closingStream || signal?.aborted) {
										if (!closingStream && signal?.aborted) {
											const decision = decide({
												outcome: "aborted",
												reason: "client_aborted",
												attempted_models: [...attemptedModels],
											});
											attachStreamFallbackDecision(failure, decision);
										}
										return;
									}
									// 候选可能在首帧前失败，不能依赖上面循环里的结果复制来保存路由记录。
									if (modelResolutionTrace) {
										publicStreamResult["_fallbackModels"] = [...modelResolutionTrace.fallbackModels];
										publicStreamResult["_modelResolutionChain"] = copyModelResolutionChain(modelResolutionTrace);
										publicStreamResult["_routingTrace"] = copyRoutingTrace(modelResolutionTrace);
									}
									const fallbackErrorText = redactConfiguredSecrets(
										failure instanceof Error ? failure.message : streamErrorPayloadMessage(failure),
										deployment.litellm_params,
									);
									logger.warn(
										`[Router] 流式 fallback 候选 ${nextResolution.resolvedModel} 失败` +
											`（主候选 ${resolvedModel}：${streamFailure.message}）：${fallbackErrorText}`,
									);
									if (streamSession.answerLocked) {
										const decision = decide({
											outcome: "skipped",
											reason: "answer_committed",
											attempted_models: [...attemptedModels],
											...(streamSession.lockedBy === undefined ? {} : { locked_by: streamSession.lockedBy }),
										});
										attachStreamFallbackDecision(failure, decision);
										if (responseProtocol === "responses") {
											throw failure;
										}
										yield { error: fallbackErrorText };
										return;
									}
								}
							}
							const remainingCandidates = plan.some((entry) => !attemptedModels.has(entry.resolvedModel));
							const reason: StreamFallbackDecision["reason"] =
								plan.length === 0
									? "no_fallback_plan"
									: remainingCandidates && attemptedModels.size >= ctx.maxFallbacks
										? "max_fallbacks"
										: "all_candidates_attempted";
							const decision = decide({
								outcome: "exhausted",
								reason: reason,
								attempted_models: [...attemptedModels],
							});
							attachStreamFallbackDecision(finalFailure, decision);
							throw finalFailure;
						} finally {
							releaseSlot();
						}
					})();
					const originalReturn = ownedStream.return.bind(ownedStream);
					ownedStream.return = async (value) => {
						closingStream = true;
						req.streamAbortController?.abort();
						execResult.cancelStream?.();
						releaseSlot();
						void fallbackStream?.return(undefined).catch(() => undefined);
						try {
							return await originalReturn(value);
						} finally {
							releaseSlot();
						}
					};
					const providerHeaders = (response as Response & { _providerHeaders?: Record<string, string> })._providerHeaders;
					const responseHeaders = buildResponseHeaders(deployment, providerHeaders, {
						attemptedFallbacks: fallbackDepth,
						attemptedRetries: attempt,
						maxRetries: maxRetriesForHeaders,
					});
					publicStreamResult = attachUpstreamLogContext(
						{
							_stream: true,
							stream: ownedStream,
							_provider: deployment.model_name,
							_fallbackDepth: fallbackDepth,
							_fallbackModels: effectiveFallbackModels,
							_modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
							_routingTrace: copyRoutingTrace(modelResolutionTrace),
							_customCostPerToken: deployment.litellm_params.custom_cost_per_token,
							// 批次 9: spend 记账对齐 — 实际执行 deployment 的 provider/api_base/model_id/model_info 价格
							_spendInfo: buildDeploymentSpendInfo(deployment, execResult.upstreamUrl),
							_providerHeaders: responseHeaders,
							...(responseProtocol === "responses" ? { _responseProtocol: "responses" } : {}),
						},
						execResult.upstreamLogContext,
					);
					return publicStreamResult;
				}

				const transformed =
					responseProtocol === "responses"
						? (body as Record<string, unknown>)
						: provider.transformResponse(deployment.litellm_params.model, body);
				invokeRouterCallback(ctx.routerCallbacks, "onSuccess", deployment, transformed, Date.now() - startTime);

				const providerHeaders = (response as Response & { _providerHeaders?: Record<string, string> })._providerHeaders;
				const responseHeaders = buildResponseHeaders(deployment, providerHeaders, {
					attemptedFallbacks: fallbackDepth,
					attemptedRetries: attempt,
					maxRetries: maxRetriesForHeaders,
				});

				return attachUpstreamLogContext(
					{
						...transformed,
						_provider: deployment.model_name,
						_fallbackDepth: fallbackDepth,
						_fallbackModels: effectiveFallbackModels,
						_modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
						_routingTrace: copyRoutingTrace(modelResolutionTrace),
						_customCostPerToken: deployment.litellm_params.custom_cost_per_token,
						// 批次 9: spend 记账对齐 — 实际执行 deployment 的 provider/api_base/model_id/model_info 价格
						_spendInfo: buildDeploymentSpendInfo(deployment, execResult.upstreamUrl),
						_providerHeaders: responseHeaders,
						...(responseProtocol === "responses" ? { _responseProtocol: "responses" } : {}),
					},
					execResult.upstreamLogContext,
				);
			} catch (err) {
				// 隐私策略拒绝的是整条请求：不重试，也不换 fallback 提供方重发一遍。
				if (err instanceof PrivacyBlockedError) {
					throw err;
				}
				lastError = err instanceof Error ? err : new Error(String(err));
				if (signal?.aborted) {
					throw lastError;
				}
				lastError.message = redactConfiguredSecrets(lastError.message, {
					...deployment.litellm_params,
					...getUpstreamLogContext(lastError)?.request.headers,
				});
				if (lastError instanceof RecoveryPendingError) {
					break;
				}
				if (originalError === null) {
					originalError = lastError;
				}

				const errWithRetries = lastError as unknown as { num_retries?: unknown };
				const hasExceptionNumRetries =
					typeof errWithRetries.num_retries === "number" &&
					Number.isInteger(errWithRetries.num_retries) &&
					errWithRetries.num_retries >= 0;
				if (hasRequestRetries) {
					maxRetries = requestRetries;
				} else if (hasExceptionNumRetries) {
					maxRetries = errWithRetries.num_retries as number;
				} else if (typeof deploymentRetries === "number" && deploymentRetries >= 0) {
					errWithRetries.num_retries = deploymentRetries;
					maxRetries = deploymentRetries;
				}

				if (lastError instanceof ContextWindowExceededError || lastError instanceof ContentPolicyViolationError) {
					const dispatched = tryRouteToFallback({
						ctx: ctx,
						req: req,
						helpers: helpers,
						model: model,
						error: lastError,
						deployment: deployment,
						errorKind: FallbackErrorKind.Catch,
						runExecution: executeWithFallback,
					});
					if (dispatched) {
						return dispatched;
					}
				}

				const policyOverride = hasRequestRetries
					? undefined
					: getRetryPolicyOverride(lastError, ctx.retryPolicy, model, ctx.modelGroupRetryPolicy, effectiveRetryPolicyOverride);
				const effectiveMaxRetries = policyOverride !== undefined ? policyOverride : maxRetries;
				maxRetries = effectiveMaxRetries;
				maxRetriesForHeaders = effectiveMaxRetries;
				observedRetryLimit = effectiveMaxRetries;

				if (attempt >= effectiveMaxRetries) {
					throw originalError ?? lastError;
				}

				retryAfterHeader = extractRetryAfterFromError(lastError);
				if (attempt < effectiveMaxRetries) {
					invokeRouterCallback(ctx.routerCallbacks, "onRetry", deployment, attempt, lastError);
					const sleepSec = computeSleepBeforeRetry({
						error: lastError,
						numRetries: attempt,
						healthyDeployments: getHealthyDeployments(model),
						allDeployments: ctx.deployments,
						retryAfterHeader: retryAfterHeader,
						extractFromError: extractRetryAfterFromError,
						cooldownTimeMs: ctx.retryAfter * 1000,
					});
					if (sleepSec === 0) {
						continue;
					}
					await delay(sleepSec * 1000, undefined, { signal: signal });
				}
			}
		}

		throw originalError ?? lastError ?? new Error("Unknown error during completion");
	} catch (err) {
		if (err instanceof PrivacyBlockedError) {
			throw err;
		}
		const error = err instanceof Error ? err : new Error(String(err));
		if (signal?.aborted) {
			clientSignal?.throwIfAborted();
			throw error;
		}
		error.message = redactConfiguredSecrets(error.message, deployment.litellm_params);

		ctx.failCalls.set(depKey, (ctx.failCalls.get(depKey) ?? 0) + 1);
		ctx.totalCalls.set(depKey, (ctx.totalCalls.get(depKey) ?? 0) + 1);

		const failureLatencySec = ctx.failureLatencyPenaltySec;
		const failureSamples = ctx.latencySamples.get(depKey) ?? [];
		failureSamples.push(failureLatencySec * 1000);
		if (failureSamples.length > ctx.recentLatencyCount) {
			failureSamples.shift();
		}
		ctx.latencySamples.set(depKey, failureSamples);
		const failureAvg = failureSamples.reduce((a, b) => a + b, 0) / failureSamples.length;
		ctx.latencies.set(depKey, failureAvg);
		if (optionalParams["stream"] === true) {
			ctx.ttft.set(depKey, failureLatencySec * 1000);
		}

		recordFailure(error, retryAfterHeader);

		const planned = nextPlannedFallback(ctx, req);
		if (planned) {
			const nextFallback = planned.entry;
			appendRoutingTrace(modelResolutionTrace, {
				fromModel: model,
				toResolution: nextFallback,
				routingType: "general_fallback",
				error: error,
				attemptedDeployment: deployment.model_name,
			});
			return executeWithFallback(
				ctx,
				{
					...req,
					fallbackDepth: fallbackDepth + 1,
					model: nextFallback.inputModel,
					fallbackModels: [...effectiveFallbackModels, nextFallback.resolvedModel],
					previousError: error,
					fallbackPlan: fallbackPlanFor(ctx, req),
					fallbackCursor: planned.cursor,
				},
				helpers,
			);
		}

		const maxRetries = observedRetryLimit;
		const fallbacksList = ctx.fallbackHandler.getFallbackChain(model);
		const augmented = error as unknown as {
			num_retries?: number;
			max_retries?: number;
			requested_model?: string;
		};
		augmented.max_retries = maxRetries;
		augmented.num_retries = maxRetries + 1;

		augmented.requested_model = model;
		error.message = `${error.message}. Received Model Group=${model}\nAvailable Model Group Fallbacks=[${fallbacksList.join(", ")}]`;
		logger.debug(`track_deployment_metrics: model=${model} total=${ctx.totalCalls.get(depKey)} fail=${ctx.failCalls.get(depKey)}`);

		invokeRouterCallback(ctx.routerCallbacks, "onFailure", deployment, error);
		throw error;
	} finally {
		if (!streamOwnsSlot) {
			releaseSlot();
		}
	}
}
