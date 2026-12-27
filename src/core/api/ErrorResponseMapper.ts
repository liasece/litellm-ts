/**
 * ErrorResponseMapper — 将任意异常统一映射为 ApiError
 *
 * 供 registerRoute / registerController / ErrorHandler 共用，消除三处重复的错误分派逻辑。
 *
 * 映射规则（对齐 Python litellm proxy 的异常处理）：
 * - ApiError：原样透传
 * - LitellmError 家族（Router 抛出）：优先取异常自带 status_code（对齐 PY getattr(e, "status_code", 500)，
 *   见 litellm/proxy/common_request_processing.py:1672-1680），缺省时按异常类型映射；
 *   type/param 对齐 PY `getattr(e, "type"/"param", "None")`：
 *   - RouterRateLimitErrorBasic / RouterRateLimitError（PY 为裸 ValueError 子类，无 type/param 属性）
 *     → 字符串 "None"（PY 实测 429 no-deployments 响应 type/param 均为 "None"）
 *   - RateLimitError（PY litellm.RateLimitError 自带 type="throttling_error"，见
 *     litellm/exceptions.py:356；param 属性为 None → JSON null）
 *   - 其余 litellm 异常（openai 派生，type/param 属性为 None）→ JSON null
 * - 其他未知异常：500 internal_server_error（对齐 PY handle_exception_on_proxy）
 */

import { parseRetryAfterSeconds } from "../http/RetryAfter";
import { ApiError, HTTP_STATUS, PYTHON_NONE_FILL } from "./ApiError";
import { toErrorMessage } from "../utils/logger";
import { providerErrorStatus } from "./ProviderErrorPriority";
import {
	AuthenticationError,
	BadRequestError,
	InternalServerError,
	LitellmError,
	NotFoundError,
	PermissionDeniedError,
	RateLimitError,
	RouterRateLimitError,
	RouterRateLimitErrorBasic,
	ServiceUnavailableError,
	TimeoutError,
	UnprocessableEntityError,
} from "./RouterErrors";

/**
 * PY litellm.RateLimitError 的 type 属性值（litellm/exceptions.py:356 `self.type = "throttling_error"`）。
 * mock_testing_rate_limit_error / 上游 429 重试耗尽路径实测响应 type 为该值。
 */
const LITELLM_RATE_LIMIT_ERROR_TYPE = "throttling_error";

/**
 * 按 LitellmError 具体类型推断 HTTP 状态码（status_code 字段缺省时的兜底）。
 * 注意子类必须先于父类判断（PermissionDeniedError extends AuthenticationError，
 * UnprocessableEntityError extends BadRequestError）。
 * @param error - Router 抛出的 LitellmError
 */
function inferStatusCodeFromType(error: LitellmError): number {
	if (error instanceof UnprocessableEntityError) {
		return HTTP_STATUS.UNPROCESSABLE_ENTITY;
	}
	if (error instanceof BadRequestError) {
		return HTTP_STATUS.BAD_REQUEST;
	}
	if (error instanceof PermissionDeniedError) {
		return 403;
	}
	if (error instanceof AuthenticationError) {
		return HTTP_STATUS.UNAUTHORIZED;
	}
	if (error instanceof RateLimitError) {
		return HTTP_STATUS.TOO_MANY_REQUESTS;
	}
	if (error instanceof NotFoundError) {
		return HTTP_STATUS.NOT_FOUND;
	}
	if (error instanceof TimeoutError) {
		return 408;
	}
	if (error instanceof ServiceUnavailableError) {
		return HTTP_STATUS.SERVICE_UNAVAILABLE;
	}
	if (error instanceof InternalServerError) {
		return HTTP_STATUS.INTERNAL_SERVER_ERROR;
	}
	return HTTP_STATUS.INTERNAL_SERVER_ERROR;
}

/**
 * 按 PY `getattr(e, "type"/"param", "None")` 语义推断错误体的 type/param。
 * 注意子类必须先于父类判断（RouterRateLimitErrorBasic extends RateLimitError）。
 * @param error - Router 抛出的 LitellmError
 */
function inferTypeParamFromType(error: LitellmError): { type: string | null; param: string | null } {
	// PY RouterRateLimitErrorBasic / RouterRateLimitError 为裸 ValueError 子类，
	// 无 type/param 属性 → getattr 缺省命中字符串 "None"
	if (error instanceof RouterRateLimitErrorBasic || error instanceof RouterRateLimitError) {
		return { type: PYTHON_NONE_FILL, param: PYTHON_NONE_FILL };
	}
	// PY litellm.RateLimitError 自带 type="throttling_error"（exceptions.py:356）；param 为 None → null
	if (error instanceof RateLimitError) {
		return { type: LITELLM_RATE_LIMIT_ERROR_TYPE, param: null };
	}
	// 其余 litellm 异常派生自 openai 异常，type/param 属性值为 None → JSON null
	return { type: null, param: null };
}

/**
 * 从异常推导建议的重试等待秒数，用于下发 `Retry-After`。
 *
 * 优先上游自带的 `Retry-After` 头（透传供应商的真实退避意图），否则用 Router
 * 冷却时长 `cooldown_time`（毫秒，即「Try again in N seconds」里的 N）。
 * @param error - Router 抛出的 LitellmError
 */
function inferRetryAfterSeconds(error: LitellmError): number | undefined {
	const upstream = error.response?.headers?.["retry-after"];
	if (upstream) {
		const seconds = parseRetryAfterSeconds(upstream, Number.POSITIVE_INFINITY);
		if (seconds !== null) {
			return Math.ceil(seconds);
		}
	}
	const cooldownMs = error.cooldown_time;
	if (typeof cooldownMs === "number" && Number.isFinite(cooldownMs) && cooldownMs > 0) {
		return Math.max(1, Math.ceil(cooldownMs / 1000));
	}
	return undefined;
}

/**
 * 将任意异常映射为 ApiError。
 * @param error - 路由处理中抛出的异常
 */
export function mapToApiError(error: unknown): ApiError {
	if (error instanceof ApiError) {
		return error;
	}
	if (error instanceof LitellmError) {
		const statusCode = error.status_code ?? inferStatusCodeFromType(error);
		const { type, param } = inferTypeParamFromType(error);
		const apiError = new ApiError(statusCode, error.message, type, param);
		apiError.retryAfterSeconds = inferRetryAfterSeconds(error);
		return apiError;
	}
	// ProviderUpstreamError(status)、ForwardedAnthropicStreamError(statusCode)、
	// Llitellm 之外的 provider 异常也带 HTTP 等价状态。历史实现只认上面两类，
	// 所以 /v1/messages 的 200 流内 429 最终被映射成 500 api_error。
	const providerStatus = providerErrorStatus(error instanceof Error ? error : undefined);
	if (providerStatus !== undefined) {
		return new ApiError(providerStatus, toErrorMessage(error));
	}
	return new ApiError(HTTP_STATUS.INTERNAL_SERVER_ERROR, toErrorMessage(error));
}
