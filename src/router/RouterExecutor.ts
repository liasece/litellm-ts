/**
 * RouterExecutor — _executeWithFallback 错误分类 / cooldown 决策 helper
 *
 * 抽离 Router 中 _executeWithFallback catch 路径的错误分类与 cooldown/fallback 决策：
 *   - castExceptionStatusToInt：把异常 message 中的状态码字符串解析为 int
 *   - categorizeErrorForCooldown：把 error 实例分到 CooldownManager 的类别字符串
 *   - categorizeProviderError：把上游 status code + body 派发为 litellm 异常类型
 *   - extractRetryAfterFromResponse / extractRetryAfterFromError：Retry-After 头/对象抽取
 *   - checkContentFilterOn200：200 响应中的 content_filter finish_reason 检测
 *   - buildCooldownDecision：根据错误与配置构造冷却持续时间
 *
 * 让 Router.ts 主类不再承载这些细节。
 */

import type { AllowedFailsPolicy, Deployment } from "../types/router";
import type { FallbackHandler } from "./FallbackHandler";
import type { CooldownManager } from "./CooldownManager";
import {
	ContextWindowExceededError,
	ContentPolicyViolationError,
	TimeoutError,
	RateLimitError,
	AuthenticationError,
	NotFoundError,
	InternalServerError,
	ServiceUnavailableError,
	BadRequestError,
} from "./RouterErrors";
import { logger } from "../core/utils/logger";
import { parseRetryAfterSeconds } from "./RouterRetryPolicy";
import { getDeploymentKey } from "./RouterModelGroupCache";
import { categorizeErrorForCooldown } from "./CooldownErrorCategory";
import { classifyProviderHttpError, classifyProviderStreamEvent, type ProviderErrorResolution } from "../core/api/providerErrorPolicy";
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
 * 对齐 PY isinstance 检查 + 透传原始异常类型。
 * 401/403 → AuthenticationError, 404 → NotFoundError, 408 → TimeoutError,
 * 429 → RateLimitError, 其余 4xx → BadRequestError, 5xx → InternalServerError。
 * 所有 HTTP 错误都保留真实 status_code，供响应映射与 cooldown 判定使用。
 * @param statusCode - HTTP 状态码
 * @param bodyStr - 上游错误正文
 * @param provider - 上游 provider 名，用于识别其错误码里的上下文/内容策略语义
 */
export function categorizeProviderError(statusCode: number, bodyStr: string, provider?: string): Error {
	const lower = bodyStr.toLowerCase();
	const fields = { status_code: statusCode };
	const providerKind = provider === undefined ? undefined : classifyProviderHttpError(provider, statusCode, bodyStr).kind;
	if (providerKind === "context_window") {
		return new ContextWindowExceededError(bodyStr, fields);
	}
	if (providerKind === "content_policy") {
		return new ContentPolicyViolationError(bodyStr, fields);
	}

	if (
		lower.includes("context_length_exceeded") ||
		lower.includes("maximum context length") ||
		lower.includes("too many tokens") ||
		lower.includes("max tokens") ||
		lower.includes("context window") ||
		lower.includes("token limit")
	) {
		return new ContextWindowExceededError(bodyStr, fields);
	}

	if (
		lower.includes("content_policy") ||
		lower.includes("content_filter") ||
		lower.includes("content moderation") ||
		lower.includes("safety") ||
		lower.includes("harmful") ||
		lower.includes("inappropriate")
	) {
		return new ContentPolicyViolationError(bodyStr, fields);
	}

	if (statusCode === 401 || statusCode === 403) {
		return new AuthenticationError(bodyStr, fields);
	}
	if (statusCode === 404) {
		return new NotFoundError(bodyStr, fields);
	}
	if (statusCode === 408) {
		return new TimeoutError(bodyStr, fields);
	}
	if (statusCode === 429 || lower.includes("rate limit") || lower.includes("rate_limit")) {
		return new RateLimitError(bodyStr, fields);
	}
	if (statusCode === 503) {
		return new ServiceUnavailableError(bodyStr, fields);
	}
	if (statusCode >= 500) {
		return new InternalServerError(bodyStr, fields);
	}
	if (statusCode >= 400) {
		return new BadRequestError(bodyStr, fields);
	}
	return new Error(bodyStr);
}

/**
 * 把 provider 策略给出的规范状态构造成统一的异常类。
 *
 * HTTP 路径优先保留响应行状态；流内错误没有响应行时使用 provider 文档给出的等价状态。
 * 类别只决定异常类（上下文超限还要走 context_window_fallbacks），状态码始终写进
 * LitellmError.status_code，供 ErrorResponseMapper、冷却与客户端错误码共同使用。
 * @param resolution - provider 错误归一结果
 * @param message - 面向调用方的错误消息（已脱敏）
 */
export function providerErrorFromResolution(resolution: ProviderErrorResolution, message: string): Error {
	let error: Error;
	if (resolution.kind === "context_window") {
		error = new ContextWindowExceededError(message, { status_code: 400 });
	} else if (resolution.kind === "content_policy") {
		error = new ContentPolicyViolationError(message, { status_code: 400 });
	} else if (resolution.status === undefined) {
		error = new Error(message);
	} else {
		error = categorizeProviderError(resolution.status, message, resolution.provider);
	}
	if (resolution.retryAfterSeconds !== undefined) {
		(error as Error & { retry_after?: number }).retry_after = resolution.retryAfterSeconds;
	}
	return error;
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
	return providerErrorFromResolution(resolution, message);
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
	const match = /Retry-After:\s*(\d+)/i.exec(error.message);
	if (match?.[1]) {
		return match[1];
	}
	const errWithHeaders = error as unknown as Record<string, Record<string, string>>;
	if (errWithHeaders["response_headers"]?.["Retry-After"]) {
		return errWithHeaders["response_headers"]["Retry-After"];
	}
	if (errWithHeaders["litellm_response_headers"]?.["Retry-After"]) {
		return errWithHeaders["litellm_response_headers"]["Retry-After"];
	}
	const errWithRetryAfter = error as unknown as Record<string, unknown>;
	if (typeof errWithRetryAfter["retry_after"] === "number") {
		return String(errWithRetryAfter["retry_after"]);
	}
	return undefined;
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
 * 冷却决策结果，由 `buildCooldownDecision` 返回：
 *   - shouldCooldown：是否应当进入冷却
 *   - cooldownDurationMs：冷却持续时间（毫秒），与 cooldownTime 配置优先级一致
 *   - statusCode：触发冷却的 HTTP 状态码（用于回调/diagnostics）
 */
export interface CooldownDecision {
	/** 是否应当进入冷却（false 时 cooldownDurationMs=0） */
	shouldCooldown: boolean;
	/** 冷却持续时间（毫秒），未触发时为 0 */
	cooldownDurationMs: number;
	/** 触发冷却的 HTTP 状态码（用于回调/diagnostics） */
	statusCode: number;
}

/** 构建冷却决策所需的请求与 Router 上下文。 */
export interface CooldownDecisionInput {
	/** 失败的部署。 */
	deployment: Deployment;
	/** Provider 或网络错误。 */
	error: Error;
	/** 同模型组的部署数量。 */
	sameGroupCount: number;
	/** 上游 Retry-After header。 */
	retryAfterHeader: string | undefined;
	/** Router 默认冷却时间（毫秒）。 */
	defaultCooldownTimeMs: number;
	/** 保存和判断冷却状态的管理器。 */
	cooldownManager: CooldownManager;
	/** Router 级允许失败次数。 */
	routerAllowedFails?: number | AllowedFailsPolicy | null;
}

/**
 * 冷却决策：聚合 status code / same group count / errorCategory → CooldownManager 判定。
 * 命中时给出最终 cooldown 持续时间（按 deployCooldown > retryAfter > default 顺序）。
 * @param input - 冷却判定所需的完整上下文
 */
export function buildCooldownDecision(input: CooldownDecisionInput): CooldownDecision {
	const { deployment, error, sameGroupCount, retryAfterHeader, defaultCooldownTimeMs, cooldownManager, routerAllowedFails } = input;
	const exceptionStrForCooldown = error.name || error.message;
	const errorCategory = categorizeErrorForCooldown(error);
	const errorStatusCode = (error as Error & { status_code?: unknown }).status_code;
	const statusCode = castExceptionStatusToInt(typeof errorStatusCode === "number" ? errorStatusCode : error.message);
	const shouldCooldown = cooldownManager.isCooldownRequired(
		getDeploymentKey(deployment),
		statusCode,
		exceptionStrForCooldown,
		sameGroupCount,
		errorCategory,
		error,
		(deployment.model_info?.["allowed_fails_policy"] as AllowedFailsPolicy) ??
			deployment.litellm_params.cooldown_allowed_fails ??
			routerAllowedFails,
	);
	if (!shouldCooldown) {
		return { shouldCooldown: false, cooldownDurationMs: 0, statusCode: statusCode };
	}
	const configuredCooldown = deployment.model_info?.["cooldown_time"] ?? deployment.litellm_params.cooldown_time;
	const deployCooldown = typeof configuredCooldown === "number" ? configuredCooldown * 1000 : undefined;
	const effectiveRetryAfter = retryAfterHeader ?? extractRetryAfterFromError(error);
	const retryAfterSec = effectiveRetryAfter ? (parseRetryAfterSeconds(effectiveRetryAfter) ?? 0) : 0;
	const retryCooldown = retryAfterSec > 0 ? retryAfterSec * 1000 : undefined;
	const cooldownDurationMs = deployCooldown ?? retryCooldown ?? defaultCooldownTimeMs;
	return { shouldCooldown: true, cooldownDurationMs: cooldownDurationMs, statusCode: statusCode };
}
