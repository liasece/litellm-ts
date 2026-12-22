/**
 * 上游失败的结构化事实。
 *
 * `ProviderErrorResolution` 是 provider 文档到内部状态/类别的归一结果；这里把它固定到
 * 异常对象上，后续 Router、冷却、trace、relay 与 SpendLogs 都读取同一份事实，而不是
 * 再从 `Error.message` 或各异常类的零散字段重建。上游错误码（如 model_unavailable）
 * 与 HTTP 等价状态因此能同时保留：状态驱动重试/冷却，原始码供客户端和排障使用。
 */

import {
	AuthenticationError,
	BadRequestError,
	ContentPolicyViolationError,
	ContextWindowExceededError,
	InternalServerError,
	NotFoundError,
	RateLimitError,
	ServiceUnavailableError,
	TimeoutError,
} from "../../router/RouterErrors";
import { classifyProviderHttpError, type ProviderErrorKind, type ProviderErrorResolution } from "./providerErrorPolicy";

/** 失败发生在连接、HTTP 响应还是响应流内部。 */
export type ProviderFailureStage = "connect" | "http" | "stream" | "terminal";

/** 可持久化、可跨层传递的上游失败描述。 */
export interface ProviderFailure {
	/** 产生该失败的 provider 名。 */
	readonly provider: string;
	/** 上游 HTTP 传输状态（若能观察到）。 */
	readonly upstreamStatus?: number;
	/** 等价 HTTP 状态；未知时为 undefined。 */
	readonly status?: number;
	/** 归一到内部状态后的错误类别。 */
	readonly kind: ProviderErrorKind;
	/** 供应商原始错误码，原样保留。 */
	readonly code?: string;
	/** 供应商原始错误类型。 */
	readonly type?: string;
	/** 已脱敏、可展示的错误文案。 */
	readonly message: string;
	/** 上游建议的重试等待秒数。 */
	readonly retryAfterSeconds?: number;
	/** 失败发生的阶段。 */
	readonly stage: ProviderFailureStage;
}

/** 构造结构化失败时的上游传输上下文。 */
export interface ProviderFailureContext {
	/** 上游实际返回的 HTTP 状态（若已观察到）。 */
	readonly upstreamStatus?: number;
	/** 失败发生的阶段；流内错误默认为 stream。 */
	readonly stage?: ProviderFailureStage;
}

const PROVIDER_FAILURE_PROPERTY = "provider_failure";

/**
 * 把 HTTP 状态和错误正文映射为统一异常类型；保留原有 Router 兼容行为。
 * @param statusCode - HTTP 状态码
 * @param bodyStr - 上游错误正文或文案
 * @param provider - 上游 provider 名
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
 * 固化一份 provider 失败事实，并构造携带等价状态与原始码的异常。
 * @param resolution - provider 策略归一结果
 * @param message - 已脱敏的对外文案
 * @param context - 上游传输状态与发生阶段
 */
export function providerErrorFromResolution(
	resolution: ProviderErrorResolution,
	message: string,
	context: ProviderFailureContext = {},
): Error {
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
	return attachProviderFailure(error, resolution, message, context);
}

/**
 * 将 provider 失败事实附到已有异常（例如 Anthropic 专用错误类）上，不改变其类型。
 * @template T - 被附加事实的异常类型
 * @param error - 目标异常
 * @param resolution - provider 策略归一结果
 * @param message - 已脱敏的对外文案
 * @param context - 上游传输状态与发生阶段
 */
export function attachProviderFailure<T extends Error>(
	error: T,
	resolution: ProviderErrorResolution,
	message: string,
	context: ProviderFailureContext = {},
): T {
	const failure: ProviderFailure = {
		provider: resolution.provider,
		...(context.upstreamStatus === undefined ? {} : { upstreamStatus: context.upstreamStatus }),
		...(resolution.status === undefined ? {} : { status: resolution.status }),
		kind: resolution.kind,
		...(resolution.code === undefined ? {} : { code: resolution.code }),
		...(resolution.type === undefined ? {} : { type: resolution.type }),
		message: message,
		...(resolution.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: resolution.retryAfterSeconds }),
		stage: context.stage ?? "stream",
	};
	Object.defineProperty(error, PROVIDER_FAILURE_PROPERTY, {
		value: failure,
		enumerable: false,
		configurable: true,
		writable: true,
	});
	Object.defineProperty(error, "stage", {
		value: failure.stage,
		enumerable: false,
		configurable: true,
		writable: true,
	});
	return error;
}

/**
 * 复制已有结构化失败到包装后的异常，避免 normalizer 包装时丢失原始码与类别。
 * @template T - 包装后的异常类型
 * @param target - 包装后的异常
 * @param source - 携带 provider_failure 的原始异常
 */
export function carryProviderFailure<T extends Error>(target: T, source: unknown): T {
	const failure = providerFailureOf(source);
	if (failure === undefined) {
		return target;
	}
	Object.defineProperty(target, PROVIDER_FAILURE_PROPERTY, {
		value: failure,
		enumerable: false,
		configurable: true,
		writable: true,
	});
	return target;
}

/**
 * 读取异常上的结构化上游失败；普通异常或旧错误对象返回 undefined。
 * @param error - 捕获到的错误
 */
export function providerFailureOf(error: unknown): ProviderFailure | undefined {
	if ((typeof error !== "object" && typeof error !== "function") || error === null) {
		return undefined;
	}
	const candidate = (error as Record<string, unknown>)[PROVIDER_FAILURE_PROPERTY];
	if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
		return undefined;
	}
	const record = candidate as Record<string, unknown>;
	if (typeof record["provider"] !== "string" || typeof record["kind"] !== "string") {
		return undefined;
	}
	return record as unknown as ProviderFailure;
}

/**
 * 失败信息的安全摘要，供 routing trace 与 SpendLogs 使用；不重新暴露原始错误对象。
 * @param error - 捕获到的错误
 */
export function providerFailureSummary(error: unknown): Record<string, string | number> | undefined {
	const failure = providerFailureOf(error);
	if (failure === undefined) {
		return undefined;
	}
	return {
		provider: failure.provider,
		error_kind: failure.kind,
		...(failure.upstreamStatus === undefined ? {} : { upstream_status: failure.upstreamStatus }),
		...(failure.code === undefined ? {} : { provider_error_code: failure.code }),
		...(failure.type === undefined ? {} : { provider_error_type: failure.type }),
	};
}
