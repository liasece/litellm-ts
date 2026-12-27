/** Router 的选路预检、重试策略和协议适配。候选推进与名额生命周期由 FallbackExecution 管理。 */
import { executeFallback, type LocalSkip } from "./FallbackExecution";
import { routerAttemptStream } from "./RouterAttemptStream";
import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";

import { ContextWindowExceededError, ContentPolicyViolationError, RouterRateLimitErrorBasic } from "../core/api/RouterErrors";
import { ApiError, HTTP_STATUS, formatNoDeploymentsAvailableMessage } from "../core/api/ApiError";
import { categorizeProviderError } from "../core/api/ProviderFailure";
import { logger } from "../core/utils/logger";
import {
	extractRetryAfterFromError,
	extractRetryAfterFromResponse,
	routingErrorStatus,
	checkContentFilterOn200Response,
	recordDeploymentFailure,
} from "./RouterExecutor";

import { getRetryPolicyOverride } from "./RouterRetryPolicy";
import { currentRequestRoutingContext } from "./RequestRoutingContext";
import { getDeploymentKey } from "./RouterModelGroupCache";
import { invokeRouterCallback } from "./RouterCallbacks";
import { buildResponseHeaders } from "./RouterResponseHeaders";
import { checkReasoningResponse } from "./ReasoningRepetition";
import { buildDeploymentSpendInfo, resolveDeploymentProvider } from "./RouterSpendInfo";
import { maskCooldownEntries } from "./CooldownMasking";
import { buildCooldownDiagnostics } from "./CooldownDiagnostics";
import type { Deployment, RetryPolicy } from "../types/router";
import { preferDedicatedFallback } from "./RouterExecutionFallbackDispatch";
import { RequestFallbackPlan } from "./FallbackPlanCursor";
import { computeSleepBeforeRetry } from "./RouterExecutionBackoff";
import { copyModelResolutionChain, copyRoutingTrace } from "./ModelResolutionTrace";

import { attachUpstreamLogContext, getUpstreamLogContext } from "./UpstreamLogContext";
import type {
	RouterExecContext,
	ExecutionRequest,
	ExecutionHelpers,
	GetCandidateFn,
	EstimateInputTokensFn,
	ExecuteRequestFn,
	MatchDeploymentPatternFn,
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
 * fallback 命中不在此判定——只有候选耗尽时才用此结果决定客户端错误。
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

type RouterCandidate = NonNullable<ReturnType<GetCandidateFn>> & {
	rpmSlotPreReserved: boolean;
	maxRetries: number;
};

/**
 * @param ctx - 路由状态
 * @param request - 原始请求
 * @param helpers - 候选选择和一次传输
 */
export async function executeWithFallback(
	ctx: RouterExecContext,
	request: ExecutionRequest,
	helpers: ExecutionHelpers,
): Promise<Record<string, unknown>> {
	const { messages, optionalParams, modelResolutionTrace } = request;
	const { getCandidate, estimateInputTokens, estimateInputTokenUpperBound, executeRequest, matchDeploymentPattern } = helpers;
	if (ctx.maxFallbacks <= 0) {
		throw request.previousError ?? new Error(`Max fallback depth (${ctx.maxFallbacks}) reached for model "${request.model}"`);
	}
	const plan = new RequestFallbackPlan(
		ctx.maxFallbacks,
		() => ctx.fallbackHandler.getFallbackPlan(request.model, ctx.maxFallbacks),
		() => ctx.fallbackHandler.forgetSessionAliasAffinity(),
	);
	const streamAbortController = optionalParams["stream"] === true ? new AbortController() : undefined;
	const clientSignal = currentRequestRoutingContext()?.clientSignal;
	const streamSignal = streamAbortController?.signal;
	const signal = clientSignal && streamSignal ? AbortSignal.any([clientSignal, streamSignal]) : (clientSignal ?? streamSignal);
	// PY: per-request model_group_retry_policy - simple replace, no merge (GAP #15)
	const perRequestRetryPolicy = optionalParams["model_group_retry_policy"] as Record<string, RetryPolicy> | undefined;
	const effectiveRetryPolicyOverride: Record<string, RetryPolicy> | undefined = perRequestRetryPolicy ?? ctx.modelGroupRetryPolicy;
	const requestRetries = optionalParams["num_retries"];
	const hasRequestRetries = typeof requestRetries === "number" && Number.isInteger(requestRetries) && requestRetries >= 0;

	let observedRetryLimit = 0;
	return executeFallback<RouterCandidate, Record<string, unknown>>({
		initial: ctx.fallbackHandler.resolveModelGroupWithTrace(request.model),
		initialError: request.previousError,
		slots: ctx,
		signal: signal,
		plan: plan,
		trace: modelResolutionTrace,
		prefer: (model, error) => preferDedicatedFallback(ctx, plan, model, error),
		select: async function ({ model, resolvedModel }, route): Promise<RouterCandidate | LocalSkip> {
			// GAP 10: 从分布式 cache backend (Redis 等) warm 本地 cooldown 状态
			const candidateKeys = ctx.deployments.filter((d) => matchDeploymentPattern(d, resolvedModel)).map((d) => getDeploymentKey(d));
			if (candidateKeys.length > 0) {
				await ctx.cooldownManager.hydrateFromBackend(candidateKeys);
			}
			const candidate = getCandidate(resolvedModel, messages, route);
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
				const allActiveCooldownKeys = ctx.cooldownManager
					.getActiveCooldowns(allDeploymentKeys)
					.map(([deploymentKey]) => deploymentKey);
				const noDeploymentInfo = {
					cooldownSeconds: cooldownSeconds,
					cooldownList: allActiveCooldownKeys,
					preCallChecks: ctx.preCallChecks,
					...(activeCooldowns.length === 0 ? {} : { cooldownContext: buildCooldownDiagnostics(activeCooldowns) }),
				};
				const skip = Object.assign(ApiError.noDeploymentsAvailable(resolvedModel, noDeploymentInfo), {
					name: "NoAvailableDeploymentError",
				});
				const terminal = !isKnownModel(ctx.deployments, matchDeploymentPattern, resolvedModel, model)
					? buildInvalidModelError(formatInvalidModelMessage(CHAT_COMPLETIONS_ROUTE_NAME, model))
					: new RouterRateLimitErrorBasic(formatNoDeploymentsAvailableMessage(model, noDeploymentInfo), {
							status_code: 429,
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
				return { skip: skip, terminal: terminal, reason: "no_available_deployment" };
			}
			const { deployment } = candidate;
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
								return { skip: error, reason: "context_window_exceeded", deployment: deployment };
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
						const rateLimitError = Object.assign(
							new Error(
								`Rate limit exceeded on ${deployment.model_name} and no fallback available (rpm=${usage.rpm}/${rpmLimit ?? "-"}, tpm=${usage.tpm}/${tpmLimit ?? "-"})`,
							),
							{ name: "RateLimitError", statusCode: 429 },
						);
						return { skip: rateLimitError, reason: "rate_limit", deployment: deployment };
					}
					rpmSlotPreReserved = true;
				}
			}
			return {
				...candidate,
				rpmSlotPreReserved: rpmSlotPreReserved,
				maxRetries: hasRequestRetries ? requestRetries : Math.max(0, deployment.litellm_params.num_retries ?? ctx.numRetries),
			};
		},
		normalize: function ({ deployment }, err) {
			const error = err instanceof Error ? err : new Error(String(err));
			error.message = redactConfiguredSecrets(error.message, {
				...deployment.litellm_params,
				...getUpstreamLogContext(error)?.request.headers,
			});
			return error;
		},
		retryMs: function (candidate, control, lastError) {
			const { deployment } = candidate;
			const {
				step: { model },
				retry: attempt,
			} = control;
			const deploymentRetries = deployment.litellm_params.num_retries ?? ctx.numRetries;
			let maxRetries = candidate.maxRetries;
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
				preferDedicatedFallback(ctx, plan, model, lastError);
				if (control.hasNext()) {
					return undefined;
				}
			}
			const policyOverride = hasRequestRetries
				? undefined
				: getRetryPolicyOverride(lastError, ctx.retryPolicy, model, ctx.modelGroupRetryPolicy, effectiveRetryPolicyOverride);
			const effectiveMaxRetries = policyOverride !== undefined ? policyOverride : maxRetries;
			candidate.maxRetries = effectiveMaxRetries;

			observedRetryLimit = effectiveMaxRetries;

			if (attempt >= effectiveMaxRetries) {
				return undefined;
			}

			const sleepSec = computeSleepBeforeRetry({
				statusCode: routingErrorStatus(lastError),
				numRetries: attempt,
				retryAfterHeader: extractRetryAfterFromError(lastError),
				minTimeoutMs: ctx.retryAfter * 1000,
				policyOverride: policyOverride !== undefined,
				hasReachableFallback: candidate.hasReachableFallback,
			});
			if (sleepSec === undefined) {
				observedRetryLimit = attempt;
				return undefined;
			}
			invokeRouterCallback(ctx.routerCallbacks, "onRetry", deployment, attempt, lastError);

			return sleepSec * 1000;
		},
		onPending: function ({ deployment, rpmSlotPreReserved }) {
			if (rpmSlotPreReserved) {
				ctx.tpmRpmLimiter.rollbackReservation(getDeploymentKey(deployment));
			}
		},
		onFailure: function ({ deployment }, error) {
			const depKey = getDeploymentKey(deployment);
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

			recordDeploymentFailure(ctx, ctx.cooldownManager, deployment, error);
			invokeRouterCallback(ctx.routerCallbacks, "onFailure", deployment, error);
		},
		exhausted: function ({ model, failure, previousError }) {
			const { error } = failure;
			if (failure.reason) {
				throw previousError ?? failure.terminal ?? error;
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

			throw previousError ?? error;
		},
		execute: async function (candidate, control) {
			const { deployment, provider, rpmSlotPreReserved, maxRetries: maxRetriesForHeaders } = candidate;
			observedRetryLimit = maxRetriesForHeaders;
			const depKey = getDeploymentKey(deployment);
			const {
				step: { model, depth: fallbackDepth, models: effectiveFallbackModels },
				retry: attempt,
				startedAt: startTime,
			} = control;
			const execResult = await executeRequest(provider, deployment, messages, optionalParams, signal);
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
				const bodyStr = serializedBody && serializedBody.length > 0 ? serializedBody : `Provider returned HTTP ${response.status}`;
				const categorizedError = categorizeProviderError(
					response.status,
					redactConfiguredSecrets(bodyStr, {
						...deployment.litellm_params,
						...execResult.upstreamLogContext?.request.headers,
					}),
					resolveDeploymentProvider(deployment),
				);
				attachUpstreamLogContext(categorizedError, execResult.upstreamLogContext);
				// 返回非 2xx 和适配器直接抛错必须经过同一重试判断。只保留退避提示，
				// 避免整组上游响应头进入异常或日志。
				const retryAfter = extractRetryAfterFromResponse(response);
				if (retryAfter !== undefined) {
					Object.assign(categorizedError, { response: { headers: { "retry-after": retryAfter } } });
				}
				throw categorizedError;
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

			const providerHeaders = (response as Response & { _providerHeaders?: Record<string, string> })._providerHeaders;
			const responseHeaders = buildResponseHeaders(deployment, providerHeaders, {
				attemptedFallbacks: fallbackDepth,
				attemptedRetries: attempt,
				maxRetries: maxRetriesForHeaders,
			});

			const metadata = {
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
			};
			if (isStreamReq && stream) {
				return routerAttemptStream({
					ctx: ctx,
					control: control,
					plan: plan,
					signal: signal,
					streamAbortController: streamAbortController,
					modelResolutionTrace: modelResolutionTrace,
					deployment: deployment,
					execResult: execResult,
					stream: stream,
					metadata: metadata,
				});
			}
			const transformed =
				responseProtocol === "responses"
					? (body as Record<string, unknown>)
					: provider.transformResponse(deployment.litellm_params.model, body);
			invokeRouterCallback(ctx.routerCallbacks, "onSuccess", deployment, transformed, Date.now() - startTime);

			return attachUpstreamLogContext({ ...transformed, ...metadata }, execResult.upstreamLogContext);
		},
	});
}
