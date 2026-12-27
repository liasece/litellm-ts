/** 同一次部署重试的状态码、显式分类策略和指数退避。 */
import { mapToApiError } from "../core/api/ErrorResponseMapper";
import { parseRetryAfterSeconds } from "../core/http/RetryAfter";
import type { RetryPolicy } from "../types/router";
import {
	AuthenticationError,
	APIConnectionError,
	TimeoutError,
	RateLimitError,
	ContentPolicyViolationError,
	BadRequestError,
	ContextWindowExceededError,
	NotFoundError,
	InternalServerError,
	ServiceUnavailableError,
} from "../core/api/RouterErrors";

/**
 * PY 简单状态码白名单：408/409/429 + 5xx 可重试。
 * @param statusCode
 */
export function shouldRetryStatusCode(statusCode: number): boolean {
	if (statusCode === 408 || statusCode === 409 || statusCode === 429) {
		return true;
	}
	return statusCode >= 500 && statusCode < 600;
}

/**
 * 根据错误类型从 retry_policy / model_group_retry_policy 获取覆写的重试次数
 * @param exception - 错误对象（PY 第一个参数是 exception）
 * @param retryPolicy - 顶层 retry_policy
 * @param modelGroup - 模型组名
 * @param modelGroupRetryPolicy - 按模型组的 retry_policy 覆盖
 * @param overridePolicy - per-request policy override（兼容旧 TS 调用方式）
 */
export function getRetryPolicyOverride(
	exception: Error,
	retryPolicy: RetryPolicy | undefined,
	modelGroup: string,
	modelGroupRetryPolicy: Record<string, RetryPolicy> | undefined,
	overridePolicy?: Record<string, RetryPolicy>,
): number | undefined {
	// PY: priority is per-request override > model_group_retry_policy[model_group] > retry_policy
	const policy = overridePolicy?.[modelGroup] ?? modelGroupRetryPolicy?.[modelGroup] ?? retryPolicy;
	if (!policy) {
		return undefined;
	}

	// DefaultRetries 只覆盖原本能重试的错误。400 等通常需要更改请求内容，
	// 只有明确指定该分类时才会在同一部署重发。
	const status = mapToApiError(exception).statusCode;
	const defaults = shouldRetryStatusCode(status) ? policy.DefaultRetries : undefined;
	// ContextWindowExceededError 必须最先检查（继承 BadRequestError）
	if (exception instanceof ContextWindowExceededError) {
		return undefined;
	}
	if (exception instanceof ContentPolicyViolationError) {
		return policy.ContentPolicyViolationErrorRetries ?? defaults;
	}
	if (exception instanceof AuthenticationError || status === 401 || status === 403) {
		return policy.AuthenticationErrorRetries ?? defaults;
	}
	if (exception instanceof APIConnectionError || exception instanceof TimeoutError) {
		return policy.TimeoutErrorRetries ?? defaults;
	}
	if (exception instanceof RateLimitError || status === 429) {
		return policy.RateLimitErrorRetries ?? defaults;
	}
	if (exception instanceof ServiceUnavailableError || status === 503) {
		return policy.ServiceUnavailableErrorRetries ?? policy.InternalServerErrorRetries ?? defaults;
	}
	if (exception instanceof NotFoundError || status === 404) {
		return policy.NotFoundErrorRetries ?? defaults;
	}
	if (exception instanceof InternalServerError) {
		return policy.InternalServerErrorRetries ?? defaults;
	}
	if (exception instanceof BadRequestError || status === 400) {
		return policy.BadRequestErrorRetries ?? defaults;
	}
	return defaults;
}

const INITIAL_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 8000;

/**
 * 计算退避秒数。
 * 严格按 PY `_calculate_retry_after` 顺序：
 *   1) sleep = INITIAL_RETRY_DELAY * pow(2, num_retries)
 *   2) sleep = max(sleep, min_timeout)        ← 提升下限
 *   3) sleep = min(sleep, MAX_RETRY_DELAY)    ← 施加硬上限
 *   4) return sleep + JITTER*random()
 * @param numRetries - 已重试次数（0-based）
 * @param minTimeoutMs - retry_after 转换的毫秒（退避下限）
 * @param retryAfterHeader - 可选 Retry-After header，命中时优先返回
 */
export function calculateBackoff(numRetries: number, minTimeoutMs: number, retryAfterHeader?: string): number {
	if (retryAfterHeader) {
		const seconds = parseRetryAfterSeconds(retryAfterHeader);
		if (seconds !== null) {
			return seconds + Math.random() * 0.75;
		}
	}
	let baseMs = INITIAL_RETRY_DELAY_MS * 2 ** numRetries;
	if (minTimeoutMs > 0) {
		baseMs = Math.max(baseMs, minTimeoutMs);
	}
	baseMs = Math.min(baseMs, MAX_RETRY_DELAY_MS);
	const jitter = Math.random() * 750;
	return (baseMs + jitter) / 1000;
}
