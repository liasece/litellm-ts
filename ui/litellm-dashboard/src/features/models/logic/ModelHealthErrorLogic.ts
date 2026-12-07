import type { ModelHealthStatus } from "../support/ModelModels";

export interface ErrorPattern {
	pattern: RegExp;
	replacement: string;
}

// Centralised list of common error patterns.
// Add new patterns here without touching component files.
export const errorPatterns: ErrorPattern[] = [
	// Generic missing API key (covers OpenAI, Anthropic, etc.)
	{
		pattern: /Missing .* API Key/i,
		replacement: "Missing API Key",
	},
	// Network / connectivity issues
	{
		pattern: /Connection timeout/i,
		replacement: "Connection timeout",
	},
	{
		pattern: /Network.*not.*ok/i,
		replacement: "Network connection failed",
	},
	// HTTP status based errors
	{
		pattern: /403.*Forbidden/i,
		replacement: "Access forbidden - check API key permissions",
	},
	{
		pattern: /401.*Unauthorized/i,
		replacement: "Unauthorized - invalid API key",
	},
	{
		pattern: /429.*rate limit/i,
		replacement: "Rate limit exceeded",
	},
	{
		pattern: /500.*Internal Server Error/i,
		replacement: "Provider internal server error",
	},
	// LiteLLM specific wrapped errors
	{
		pattern: /litellm\.AuthenticationError/i,
		replacement: "Authentication failed",
	},
	{
		pattern: /litellm\.RateLimitError/i,
		replacement: "Rate limit exceeded",
	},
	{
		pattern: /litellm\.APIError/i,
		replacement: "API error",
	},
];

export const normalizeHealthErrorPayload = (error: unknown): string => {
	if (error === null || error === undefined) return "Health check failed";
	if (typeof error === "string") return error || "Health check failed";
	if (error instanceof Error) return error.stack || `${error.name}: ${error.message}`;

	try {
		const serialized = JSON.stringify(error, (_key, value: unknown) => (typeof value === "bigint" ? value.toString() : value));
		if (serialized) return serialized;
	} catch {
		// Fall through to String for non-serializable payloads.
	}

	try {
		return String(error);
	} catch {
		return "Health check failed";
	}
};

export const extractMeaningfulHealthError = (error: unknown): string => {
	const errorStr = normalizeHealthErrorPayload(error);
	const directPatternMatch = errorStr.match(/(\w+Error):\s*(\d{3})/i);
	if (directPatternMatch) return `${directPatternMatch[1]}: ${directPatternMatch[2]}`;

	const errorTypeMatch = errorStr.match(
		/(AuthenticationError|RateLimitError|BadRequestError|InternalServerError|TimeoutError|NotFoundError|ForbiddenError|ServiceUnavailableError|BadGatewayError|ContentPolicyViolationError|\w+Error)/i,
	);
	const statusCodeMatch = errorStr.match(/\b(400|401|403|404|408|429|500|502|503|504)\b/);
	if (errorTypeMatch && statusCodeMatch) return `${errorTypeMatch[1]}: ${statusCodeMatch[1]}`;

	if (statusCodeMatch) {
		const statusToError: Record<string, string> = {
			"400": "BadRequestError",
			"401": "AuthenticationError",
			"403": "ForbiddenError",
			"404": "NotFoundError",
			"408": "TimeoutError",
			"429": "RateLimitError",
			"500": "InternalServerError",
			"502": "BadGatewayError",
			"503": "ServiceUnavailableError",
			"504": "GatewayTimeoutError",
		};
		return `${statusToError[statusCodeMatch[1]]}: ${statusCodeMatch[1]}`;
	}

	if (errorTypeMatch) {
		const errorToStatus: Record<string, string> = {
			AuthenticationError: "401",
			RateLimitError: "429",
			BadRequestError: "400",
			InternalServerError: "500",
			TimeoutError: "408",
			NotFoundError: "404",
			ForbiddenError: "403",
			ServiceUnavailableError: "503",
			BadGatewayError: "502",
			GatewayTimeoutError: "504",
			ContentPolicyViolationError: "400",
		};
		return errorToStatus[errorTypeMatch[1]] ? `${errorTypeMatch[1]}: ${errorToStatus[errorTypeMatch[1]]}` : errorTypeMatch[1];
	}

	for (const { pattern, replacement } of errorPatterns) {
		if (pattern.test(errorStr)) return replacement;
	}
	if (/missing.*api.*key|invalid.*key|unauthorized/i.test(errorStr)) return "AuthenticationError: 401";
	if (/rate.*limit|too.*many.*requests/i.test(errorStr)) return "RateLimitError: 429";
	if (/timeout|timed.*out/i.test(errorStr)) return "TimeoutError: 408";
	if (/not.*found/i.test(errorStr)) return "NotFoundError: 404";
	if (/forbidden|access.*denied/i.test(errorStr)) return "ForbiddenError: 403";
	if (/internal.*server.*error/i.test(errorStr)) return "InternalServerError: 500";

	const firstSentence = errorStr
		.replace(/[\n\r]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.split(/[.!?]/)[0]
		?.trim();
	return firstSentence && firstSentence.length > 0
		? firstSentence.length > 100
			? `${firstSentence.substring(0, 97)}...`
			: firstSentence
		: errorStr.length > 100
			? `${errorStr.substring(0, 97)}...`
			: errorStr;
};

/**
 * 模型列表健康徽标悬停时显示的原因。
 *
 * store 对一次失败会同时保留摘要（`error`，`extractMeaningfulHealthError` 的短标签）和原文
 * （`fullError`，接口 errors 字段或前端异常栈）。摘要只是分类标签，例如 401 被概成
 * 「AuthenticationError: 401」、前端请求异常被概成「HttpApiError」，都丢了真正的说明，
 * 所以优先展示原文；原文若是异常栈，去掉调用栈帧只留消息行，避免悬停气泡被几十行路径撑满。
 *
 * 只有 `unhealthy` 才有原因：检查中、未知或健康状态返回空串，调用方据此决定不挂 tooltip。
 * 失败却没有任何错误文本时给出一句明确说明，否则空的悬停气泡看起来像功能坏了。
 */
export function healthFailureReason(status: ModelHealthStatus | undefined): string {
	if (status?.status !== "unhealthy") return "";
	const lines = (status.fullError ?? status.error ?? "").split(/\r?\n/).filter((line) => line.trim() !== "" && !/^\s+at\s/.test(line));
	return lines.join("\n").trim() || "No error message was recorded for this health check.";
}
