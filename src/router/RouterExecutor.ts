/**
 * RouterExecutor — _executeWithFallback 错误分类 / cooldown 决策 helper
 *
 * 抽离 Router 中 _executeWithFallback catch 路径的错误分类与 cooldown/fallback 决策：
 *   - castExceptionStatusToInt：把异常 message 中的状态码字符串解析为 int
 *   - categorizeErrorForCooldown：把 error 实例分到 CooldownManager 的类别字符串
 *   - categorizeProviderError：把上游 status code + body 派发为 litellm 异常类型
 *   - extractRetryAfterFromResponse / extractRetryAfterFromError：Retry-After 头/对象抽取
 *   - checkContentFilterOn200：200 响应中的 content_filter finish_reason 检测
 *   - recordDeploymentFailure：部署失败统计与冷却
 *
 * 让 Router.ts 主类不再承载这些细节。
 */

import { mapToApiError } from "../core/api/ErrorResponseMapper";
import { providerErrorStatus, RecoveryPendingError } from "../core/api/ProviderErrorPriority";
import type { AllowedFailsPolicy, Deployment } from "../types/router";
import type { FallbackHandler } from "./FallbackHandler";
import type { CooldownManager } from "./CooldownManager";
import { ContentPolicyViolationError, LitellmError } from "../core/api/RouterErrors";
import { logger } from "../core/utils/logger";
import { parseRetryAfterSeconds } from "../core/http/RetryAfter";
import { getDeploymentKey, getModelGroupName } from "./RouterModelGroupCache";
import { categorizeErrorForCooldown, CooldownErrorCategory } from "./CooldownErrorCategory";
import { classifyProviderStreamEvent } from "../core/api/providerErrorPolicy";
import { providerErrorFromResolution } from "../core/api/ProviderFailure";
import { streamErrorPayloadMessage } from "./StreamErrorPayload";

/**
 * PY: cast_exception_status_to_int (cooldown_handlers.py:450-459)
 * 处理 str/int 两种类型，失败时返回 500。
 * @param messageOrStatus
 */
export function castExceptionStatusToInt(messageOrStatus: string | number | undefined): number {
	if (typeof messageOrStatus === "number") {
		return messageOrStatus;
	}
	if (typeof messageOrStatus === "string") {
		const match = /\b(\d{3})\b/.exec(messageOrStatus);
		if (match) {
			return parseInt(match[1] as string, 10);
		}
	}
	return 500;
}

/**
 * 直接端点使用 status，订阅桥使用 statusCode，Router 异常还可能只带类型。
 * 状态有明确来源时不要从用户输入或错误文案中的数字猜测。
 * @param error - 路由收到的异常
 */
export function routingErrorStatus(error: Error): number {
	return (
		providerErrorStatus(error) ??
		(error instanceof LitellmError ? mapToApiError(error).statusCode : castExceptionStatusToInt(error.message))
	);
}

/**
 * 识别一个流内 chunk 是否携带上游错误；是则返回带 provider 状态语义的异常。
 *
 * 兼容两类事件：
 * - chat 的 `{error:{...}}`；OpenAI/Anthropic/Gemini/订阅桥都走这里。
 * - Responses 的 `response.failed`：终态内错误也必须进入 Router 的 fallback/冷却逻辑，
 *   否则它的 `error.code` 会被原样透传，429 之类的状态会在 200 流里消失。
 * @param provider - 当前 deployment 的 provider 名
 * @param chunk - 一个上游流事件
 */
export function providerStreamChunkError(provider: string, chunk: Record<string, unknown>): Error | undefined {
	const resolution = classifyProviderStreamEvent(provider, chunk);
	if (resolution === undefined) {
		return undefined;
	}
	const message = resolution.message ?? streamErrorPayloadMessage(chunk["error"] ?? chunk);
	return providerErrorFromResolution(resolution, message, { upstreamStatus: 200, stage: "stream" });
}

/**
 * 从 Response 中提取 Retry-After header（若存在）。
 * @param response
 */
export function extractRetryAfterFromResponse(response: Response): string | undefined {
	return response.headers?.get("Retry-After") ?? undefined;
}

/**
 * 从 Error 对象抽取 Retry-After（message / response_headers / litellm_response_headers / retry_after）。
 * @param error
 */
export function extractRetryAfterFromError(error: Error): string | undefined {
	const fields = error as Error & {
		response?: { headers?: Record<string, string> };
		response_headers?: Record<string, string>;
		litellm_response_headers?: Record<string, string>;
		retry_after?: number;
		retryAfterSeconds?: number;
	};
	for (const headers of [fields.response?.headers, fields.response_headers, fields.litellm_response_headers]) {
		const value = headers?.["retry-after"] ?? headers?.["Retry-After"];
		if (typeof value === "string") {
			return value;
		}
	}
	const seconds = fields.retryAfterSeconds ?? fields.retry_after;
	if (typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0) {
		return String(Math.ceil(seconds));
	}
	return /Retry-After:\s*(\d+)\b/i.exec(error.message)?.[1];
}

/**
 * 检查 200 响应中是否包含 content_filter finish_reason（GAP #11）。
 * @param body
 * @param model
 * @param modelName
 * @param fallbackHandler
 * @throws {ContentPolicyViolationError} 当检测到 content_filter 时抛出
 */
export function checkContentFilterOn200Response(body: unknown, model: string, modelName: string, fallbackHandler: FallbackHandler): void {
	const cpFallbackChain = fallbackHandler.getContentPolicyFallbackChain(model);
	if (cpFallbackChain.length === 0) {
		return;
	}
	const bodyRecord = body as Record<string, unknown>;
	const choices = bodyRecord?.choices;
	if (!Array.isArray(choices) || choices.length === 0) {
		return;
	}
	const firstChoice = choices[0] as Record<string, unknown> | undefined;
	if (firstChoice?.finish_reason === "content_filter") {
		const cpFallback = cpFallbackChain[0];
		if (cpFallback) {
			logger.warn(`Content filter detected in 200 response on ${modelName}, trying CP fallback`);
			throw new ContentPolicyViolationError("Content filter triggered on 200 response");
		}
	}
}

/**
 * 普通请求、流内错误和直连端点用同一入口更新故障统计并登记冷却。
 * @param runtime - 选路时的部署与冷却配置快照
 * @param cooldownManager - 持有跨请求的部署状态
 * @param deployment - 实际失败的部署
 * @param error - 当前尝试的异常
 */
export function recordDeploymentFailure(
	runtime: { deployments: readonly Deployment[]; cooldownTimeMs: number; allowedFails: number | AllowedFailsPolicy | null },
	cooldownManager: CooldownManager,
	deployment: Deployment,
	error: Error,
): void {
	if (error instanceof RecoveryPendingError) {
		return;
	}
	const group = getModelGroupName(deployment);
	const sameGroupCount = runtime.deployments.filter((dep) => getModelGroupName(dep) === group).length;
	const exceptionStrForCooldown = error.name || error.message;
	const statusCode = routingErrorStatus(error);
	// 订阅桥和直连端点有自己的异常类，429 的提示里还可能带有 500 等配额数字。
	// 优先取结构化状态，避免被错误文案中的数字误分到服务端错误策略。
	const errorCategory =
		statusCode === 429
			? CooldownErrorCategory.RateLimitError
			: statusCode >= 500 && providerErrorStatus(error) !== undefined
				? CooldownErrorCategory.InternalServerError
				: categorizeErrorForCooldown(error);

	const shouldCooldown = cooldownManager.isCooldownRequired(
		getDeploymentKey(deployment),
		statusCode,
		exceptionStrForCooldown,
		sameGroupCount,
		errorCategory,
		error,
		(deployment.model_info?.["allowed_fails_policy"] as AllowedFailsPolicy) ??
			deployment.litellm_params.cooldown_allowed_fails ??
			runtime.allowedFails,
	);
	if (!shouldCooldown) {
		return;
	}
	const configuredCooldown = deployment.model_info?.["cooldown_time"] ?? deployment.litellm_params.cooldown_time;
	const deployCooldown = typeof configuredCooldown === "number" ? configuredCooldown * 1000 : undefined;
	const effectiveRetryAfter = extractRetryAfterFromError(error);
	const retryAfterSec = effectiveRetryAfter ? (parseRetryAfterSeconds(effectiveRetryAfter, Number.POSITIVE_INFINITY) ?? 0) : 0;
	const retryCooldown = retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
	const cooldownDurationMs = deployCooldown ?? retryCooldown ?? runtime.cooldownTimeMs;
	cooldownManager.markFailed(getDeploymentKey(deployment), cooldownDurationMs, statusCode, error.message);
}
