/**
 * 上游错误的 provider 规范层。
 *
 * HTTP 状态行只在错误发生在首个字节之前可靠。订阅 provider 常用 HTTP 200 + 流内
 * 错误体表达限流、鉴权或上下文超限，各家的错误对象形状、业务码和 HTTP 状态又不一致。
 * Router、协议转换与订阅桥如果各自读 `type`/`message` 猜，同一家 provider 会在不同入口
 * 得到不同的分类。这一层集中回答两个问题：这个错误体的「等价 HTTP 状态」是什么，
 * 以及它是哪类失败；调用方只消费这一份规范结果。
 *
 * 只有官方文档或真实协议样本能证明的码才映射为状态。未知的业务码仍保留在 code/type
 * 字段中用于日志，不靠文案猜状态。新增 provider 时在这里补齐 policy，并在对应映射旁
 * 留下维护文档的 URL。
 */

import { LlmProviders } from "../../types/provider";

/** 上游失败的语义类别；状态码仍然是 HTTP 等价状态，类别用于选异常类。 */
export type ProviderErrorKind =
	/** 上游限流，等价 HTTP 429。 */
	| "rate_limit"
	/** 配额/余额耗尽，等价 429 且不适合自动重试。 */
	| "quota"
	/** 上游过载，等价 529/503。 */
	| "overloaded"
	/** 凭据认证失败。 */
	| "authentication"
	/** 权限不足。 */
	| "permission"
	/** 资源不存在。 */
	| "not_found"
	/** 请求参数不合法。 */
	| "invalid_request"
	/** prompt 超出上下文窗口。 */
	| "context_window"
	/** 内容安全策略拒绝。 */
	| "content_policy"
	/** 上游超时。 */
	| "timeout"
	/** 上游 5xx。 */
	| "server"
	/** 错误体没有可证明的状态语义。 */
	| "unknown";

/** 一个上游错误体的规范结果。status 缺省表示错误体没有可证明的 HTTP 状态语义。 */
export interface ProviderErrorResolution {
	/** 产生该结果的 provider 名（调用方原样传入）。 */
	readonly provider: string;
	/** HTTP 等价状态；无法由文档/样本证明时为 undefined。 */
	readonly status?: number;
	/** 上游失败的语义类别。 */
	readonly kind: ProviderErrorKind;
	/** 供应商原始错误码。 */
	readonly code?: string;
	/** 供应商原始错误类型。 */
	readonly type?: string;
	/** 可安全展示给调用方或日志的上游错误文案。 */
	readonly message?: string;
	/** 上游建议的 Retry-After 秒数。 */
	readonly retryAfterSeconds?: number;
}

type HeaderSource = Headers | Record<string, string | string[] | undefined>;

interface ErrorSurface {
	readonly message?: string;
	readonly code?: string;
	readonly type?: string;
	/** 某些 provider 的 JSON 把 HTTP 状态放在 error.status（数字）或 error.code（429）里。 */
	readonly explicitStatus?: number;
	/** Google RPC 的 status 名，如 RESOURCE_EXHAUSTED。 */
	readonly statusName?: string;
	readonly retryAfterSeconds?: number;
}

interface ProviderErrorPolicy {
	readonly documentation: readonly string[];
	readonly statusFromError?: (surface: ErrorSurface) => number | undefined;
	readonly kindFromError?: (surface: ErrorSurface, status: number | undefined) => ProviderErrorKind | undefined;
}

const OPENAI_DOC = "https://platform.openai.com/docs/guides/error-codes";
const ANTHROPIC_DOC = "https://platform.claude.com/docs/en/api/errors";
const DEEPSEEK_DOC = "https://api-docs.deepseek.com/quick_start/error_codes";
const MINIMAX_DOC = "https://platform.minimax.io/docs/api-reference/errorcode";
const GLM_DOC = "https://docs.bigmodel.cn/cn/api/api-code";
const MIMO_DOC = "https://mimo.mi.com/docs/zh-CN/api/guidance/error-codes";
const VLLM_DOC = "https://docs.vllm.ai/en/latest/serving/openai_compatible_server.html";
const GEMINI_DOC = "https://ai.google.dev/gemini-api/docs/troubleshooting";
const COMMANDCODE_DOC = "https://commandcode.ai/docs/provider";
const OPENCODE_GO_DOC = "https://opencode.ai/docs/console/go/";
const KIMI_DOC = "https://platform.moonshot.cn/docs/api/error";
const XAI_DOC = "https://docs.x.ai/developers/debugging";
// 华为未公开 DevEco 内置模型的错误信封文档；这个 PR 记录了 HTTP 200 error body 的真实样本。
const DEVECO_PROTOCOL_SAMPLE = "https://github.com/magpie-community/plugins/pull/2508";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asHttpStatus(value: unknown): number | undefined {
	const status =
		typeof value === "number" ? value : typeof value === "string" && /^\d{3}$/.test(value.trim()) ? Number(value) : undefined;
	return status !== undefined && Number.isInteger(status) && status >= 400 && status <= 599 ? status : undefined;
}

function asCode(value: unknown): string | undefined {
	if (typeof value === "string") {
		const trimmed = value.trim();
		return trimmed.length > 0 ? trimmed : undefined;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return String(value);
	}
	return undefined;
}

function parseJsonBody(body: unknown): unknown {
	if (typeof body !== "string") {
		return body;
	}
	const text = body.trim();
	if (!text.startsWith("{") && !text.startsWith("[")) {
		return body;
	}
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return body;
	}
}

function firstText(record: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim().length > 0) {
			return value;
		}
	}
	return undefined;
}

function retryAfterFromValue(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
		return value;
	}
	if (typeof value === "string") {
		const seconds = Number(value.trim());
		if (Number.isFinite(seconds) && seconds >= 0) {
			return seconds;
		}
		const date = Date.parse(value);
		if (!Number.isNaN(date)) {
			const diff = (date - Date.now()) / 1000;
			if (diff > 0) {
				return diff;
			}
		}
	}
	return undefined;
}

function readRetryAfterHeader(headers: HeaderSource | undefined): number | undefined {
	if (headers === undefined) {
		return undefined;
	}
	let raw: string | null | undefined;
	if (typeof (headers as Headers).get === "function") {
		raw = (headers as Headers).get("retry-after");
	} else {
		const match = Object.entries(headers as Record<string, string | string[] | undefined>).find(
			([key]) => key.toLowerCase() === "retry-after",
		);
		const value = match?.[1];
		raw = Array.isArray(value) ? value[0] : value;
	}
	return raw === undefined || raw === null ? undefined : retryAfterFromValue(raw);
}

function surfaceFromRecord(record: Record<string, unknown>): ErrorSurface {
	return {
		message: firstText(record, ["message", "msg", "errorMsg", "error_msg", "error_message", "detail", "reason"]),
		code: asCode(record["code"]),
		type: firstText(record, ["type", "errorType", "error_type"]),
		explicitStatus:
			asHttpStatus(record["status_code"]) ??
			asHttpStatus(record["statusCode"]) ??
			asHttpStatus(record["http_status"]) ??
			(typeof record["status"] === "number" ? asHttpStatus(record["status"]) : undefined),
		statusName: typeof record["status"] === "string" ? record["status"] : undefined,
		retryAfterSeconds:
			retryAfterFromValue(record["retry_after"]) ??
			retryAfterFromValue(record["retry_after_seconds"]) ??
			retryAfterFromValue(record["reset_after"]),
	};
}

/**
 * 解开各家的错误信封：OpenAI 的 `{error:{...}}`、Responses 的 `response.error`、
 * DevEco 的 `{errorCode,errorMsg}`、MiniMax 的 `{base_resp:{status_code,status_msg}}`，
 * 以及直接作为错误体的 `{message,type,code}`。
 * @param body - HTTP 错误体或解析后的 JSON 值
 */
function extractErrorSurface(body: unknown): ErrorSurface | undefined {
	const value = parseJsonBody(body);
	if (typeof value === "string") {
		return { message: value };
	}
	if (!isRecord(value)) {
		return undefined;
	}

	const response = isRecord(value["response"]) ? value["response"] : undefined;
	if (response !== undefined) {
		if (isRecord(response["error"])) {
			return surfaceFromRecord(response["error"]);
		}
		if (typeof response["error"] === "string") {
			return { message: response["error"] };
		}
	}
	if (isRecord(value["error"])) {
		return surfaceFromRecord(value["error"]);
	}
	if (typeof value["error"] === "string") {
		return { message: value["error"] };
	}

	// DevEco：HTTP 200 时以顶层 errorCode/errorMsg 表示失败。
	if (value["errorCode"] !== undefined || value["errorMsg"] !== undefined) {
		const record = surfaceFromRecord({
			message: value["errorMsg"] ?? value["message"],
			code: value["errorCode"] ?? value["code"],
			type: value["errorType"] ?? value["type"],
			status: value["status"],
		});
		return {
			...record,
			explicitStatus: record.explicitStatus ?? asHttpStatus(value["errorCode"]) ?? asHttpStatus(value["code"]),
		};
	}

	// MiniMax：HTTP 200 的响应可能带 base_resp.status_code != 0。
	const baseResp = isRecord(value["base_resp"]) ? value["base_resp"] : undefined;
	if (baseResp !== undefined && asCode(baseResp["status_code"]) !== undefined && asCode(baseResp["status_code"]) !== "0") {
		return surfaceFromRecord({
			message: baseResp["status_msg"] ?? baseResp["message"],
			code: baseResp["status_code"],
			type: baseResp["type"],
		});
	}

	// GLM / MiniMax 顶层 {code,message}，以及没有任何信封的直接错误体。
	const hasCodeOrType = value["code"] !== undefined || value["type"] !== undefined || value["status"] !== undefined;
	const hasMessage =
		value["message"] !== undefined || value["msg"] !== undefined || value["detail"] !== undefined || value["errorMsg"] !== undefined;
	if (hasMessage || hasCodeOrType) {
		return surfaceFromRecord(value);
	}
	return undefined;
}

/**
 * 判断一个 SSE 事件是不是错误事件（而不是普通增量或成功终态）。
 * @param event - 已解析的流式事件
 */
function isStreamErrorEvent(event: Record<string, unknown>): boolean {
	if (event["error"] !== undefined && event["error"] !== null) {
		return true;
	}
	if (event["errorCode"] !== undefined && event["errorCode"] !== null && event["errorCode"] !== 0) {
		return true;
	}
	// GLM 的流内错误没有 error 信封，而是与普通响应一样是顶层 {code,message}；
	// 成功 chunk 带 choices，业务码 0/200 也不是错误。
	const topLevelCode = asCode(event["code"]);
	if (
		topLevelCode !== undefined &&
		topLevelCode !== "0" &&
		topLevelCode !== "200" &&
		!Array.isArray(event["choices"]) &&
		(event["message"] !== undefined || event["msg"] !== undefined)
	) {
		return true;
	}
	const type = event["type"];
	if (type === "error" || type === "response.error" || type === "response.failed" || event["object"] === "error") {
		return true;
	}
	if (event["status"] === "failed" || event["status"] === "error") {
		return true;
	}
	const response = isRecord(event["response"]) ? event["response"] : undefined;
	if (response !== undefined && (response["status"] === "failed" || (response["error"] !== undefined && response["error"] !== null))) {
		return true;
	}
	const baseResp = isRecord(event["base_resp"]) ? event["base_resp"] : undefined;
	if (baseResp !== undefined && asCode(baseResp["status_code"]) !== undefined && asCode(baseResp["status_code"]) !== "0") {
		return true;
	}
	return false;
}

function inferKindFromMessage(message: string | undefined): ProviderErrorKind | undefined {
	if (message === undefined) {
		return undefined;
	}
	const lower = message.toLowerCase();
	if (
		lower.includes("context_length_exceeded") ||
		lower.includes("maximum context length") ||
		lower.includes("too many tokens") ||
		lower.includes("max tokens") ||
		lower.includes("context window") ||
		lower.includes("token limit")
	) {
		return "context_window";
	}
	if (
		lower.includes("content_policy") ||
		lower.includes("content_filter") ||
		lower.includes("content moderation") ||
		lower.includes("safety") ||
		lower.includes("harmful") ||
		lower.includes("inappropriate")
	) {
		return "content_policy";
	}
	return undefined;
}

function inferKindFromStatus(status: number | undefined): ProviderErrorKind | undefined {
	if (status === undefined) {
		return undefined;
	}
	if (status === 401) {
		return "authentication";
	}
	if (status === 403) {
		return "permission";
	}
	if (status === 404) {
		return "not_found";
	}
	if (status === 408 || status === 504) {
		return "timeout";
	}
	if (status === 429) {
		return "rate_limit";
	}
	if (status === 503) {
		return "overloaded";
	}
	if (status >= 500) {
		return "server";
	}
	if (status >= 400) {
		return "invalid_request";
	}
	return undefined;
}

type ErrorSignal = { readonly status?: number; readonly kind?: ProviderErrorKind };

function signalFromTable(table: Record<string, ErrorSignal>, ...values: Array<string | undefined>): ErrorSignal | undefined {
	for (const value of values) {
		if (value === undefined) {
			continue;
		}
		const found = table[value.toLowerCase()];
		if (found !== undefined) {
			return found;
		}
	}
	return undefined;
}

/** OpenAI 兼容错误体（OpenAI / DeepSeek / MiMo / xAI / Codex 等）的常见 code/type。 */
const OPENAI_ERROR_SIGNALS: Record<string, ErrorSignal> = {
	rate_limit_exceeded: { status: 429, kind: "rate_limit" },
	rate_limit_error: { status: 429, kind: "rate_limit" },
	slow_down: { status: 429, kind: "rate_limit" },
	insufficient_quota: { status: 429, kind: "quota" },
	usage_limit_reached: { status: 429, kind: "quota" },
	billing_hard_limit_reached: { status: 429, kind: "quota" },
	quota_exceeded: { status: 429, kind: "quota" },
	context_length_exceeded: { status: 400, kind: "context_window" },
	context_window_exceeded: { status: 400, kind: "context_window" },
	content_policy_violation: { status: 400, kind: "content_policy" },
	invalid_request_error: { status: 400, kind: "invalid_request" },
	invalid_api_key: { status: 401, kind: "authentication" },
	authentication_error: { status: 401, kind: "authentication" },
	permission_error: { status: 403, kind: "permission" },
	permission_denied: { status: 403, kind: "permission" },
	not_found_error: { status: 404, kind: "not_found" },
	model_not_found: { status: 404, kind: "not_found" },
	request_too_large: { status: 413, kind: "invalid_request" },
	server_error: { status: 500, kind: "server" },
	api_error: { status: 500, kind: "server" },
	service_unavailable: { status: 503, kind: "overloaded" },
	server_is_overloaded: { status: 503, kind: "overloaded" },
	overloaded_error: { status: 503, kind: "overloaded" },
	model_temporarily_unavailable: { status: 502, kind: "overloaded" },
	upstream_unavailable: { status: 502, kind: "overloaded" },
};

// CommandCode 错误表：https://commandcode.ai/docs/provider
const COMMANDCODE_EXTRA_SIGNALS: Record<string, ErrorSignal> = {
	unsupported_model: { status: 400, kind: "invalid_request" },
	session_id_required: { status: 400, kind: "invalid_request" },
	upgrade_required: { status: 403, kind: "permission" },
	model_region_unavailable: { status: 403, kind: "permission" },
	content_policy_refused: { status: 403, kind: "content_policy" },
	upstream_refused: { status: 403, kind: "permission" },
	cmd_zdr_no_providers: { status: 422, kind: "invalid_request" },
};

// OpenCode Go 未公开专门错误码表；这些码来自该 provider 实际 200 流内错误的生产样本
// （如 model_rejected_request 的 message 明确是 too many requests）。通用文档见
// https://opencode.ai/docs/console/go/。
const OPENCODE_EXTRA_SIGNALS: Record<string, ErrorSignal> = {
	model_rejected_request: { status: 429, kind: "rate_limit" },
	model_backend_error: { status: 503, kind: "overloaded" },
};

// OpenKodo 的 429 套餐窗口耗尽码；与适配器 classifyFailure 的 markers 保持一致。
const OPENKODO_EXTRA_SIGNALS: Record<string, ErrorSignal> = {
	// 生产流内样本：HTTP 200 的 response.failed 带 code=model_unavailable，表示模型暂时不可用。
	// 不映射会退化成无状态裸 Error，冷却与日志都失去 503 语义。
	model_unavailable: { status: 503, kind: "overloaded" },
	// 生产错误样本：HTTP 429 + type=rate_limit_error + code=concurrency_limit。
	// type 缺失时 code 仍是限流事实，不能让路由器把它当成未知错误。
	concurrency_limit: { status: 429, kind: "rate_limit" },
	five_hour_credit_limit: { status: 429, kind: "quota" },
	weekly_credit_limit: { status: 429, kind: "quota" },
	monthly_credit_limit: { status: 429, kind: "quota" },
	monthly_credit: { status: 429, kind: "quota" },
	monthly_limit: { status: 429, kind: "quota" },
	usage_limit: { status: 429, kind: "quota" },
};

// Anthropic 的错误 type → HTTP 状态；取自 https://platform.claude.com/docs/en/api/errors
const ANTHROPIC_ERROR_SIGNALS: Record<string, ErrorSignal> = {
	invalid_request_error: { status: 400, kind: "invalid_request" },
	authentication_error: { status: 401, kind: "authentication" },
	permission_error: { status: 403, kind: "permission" },
	not_found_error: { status: 404, kind: "not_found" },
	request_too_large: { status: 413, kind: "invalid_request" },
	rate_limit_error: { status: 429, kind: "rate_limit" },
	billing_error: { status: 400, kind: "quota" },
	api_error: { status: 500, kind: "server" },
	overloaded_error: { status: 529, kind: "overloaded" },
};

// Google RPC status → HTTP 状态；取自 https://ai.google.dev/gemini-api/docs/troubleshooting
const GEMINI_STATUS: Record<string, ErrorSignal> = {
	INVALID_ARGUMENT: { status: 400, kind: "invalid_request" },
	FAILED_PRECONDITION: { status: 400, kind: "invalid_request" },
	UNAUTHENTICATED: { status: 401, kind: "authentication" },
	PERMISSION_DENIED: { status: 403, kind: "permission" },
	NOT_FOUND: { status: 404, kind: "not_found" },
	RESOURCE_EXHAUSTED: { status: 429, kind: "rate_limit" },
	ABORTED: { status: 409, kind: "invalid_request" },
	CANCELLED: { status: 499, kind: "invalid_request" },
	INTERNAL: { status: 500, kind: "server" },
	UNKNOWN: { status: 500, kind: "server" },
	UNIMPLEMENTED: { status: 501, kind: "server" },
	UNAVAILABLE: { status: 503, kind: "overloaded" },
	DEADLINE_EXCEEDED: { status: 504, kind: "timeout" },
};

// GLM 业务错误码与 HTTP 状态取自 https://docs.bigmodel.cn/cn/api/api-code（2026-12 表）。
const GLM_CODE_TO_STATUS: Readonly<Record<string, number>> = {
	1000: 401,
	1001: 401,
	1003: 401,
	1005: 401,
	1113: 429,
	1200: 500,
	1210: 400,
	1211: 400,
	1212: 400,
	1213: 400,
	1214: 400,
	1215: 400,
	1220: 403,
	1221: 400,
	1222: 400,
	1230: 500,
	1234: 500,
	1261: 400,
	1301: 400,
	1302: 429,
	1305: 429,
	1308: 429,
	1309: 429,
	1310: 429,
	1311: 429,
	1313: 429,
	1314: 429,
	1315: 429,
	1316: 429,
	1317: 429,
	1318: 429,
	1319: 429,
	1320: 429,
	1321: 429,
};

// MiniMax 业务错误码；官方页 https://platform.minimax.io/docs/api-reference/errorcode
// 没有单列 HTTP 状态，这里按文档语义归到与 OpenAI 兼容面一致的状态（限流 429、
// 鉴权 401、入口参数 400 等），只用于把 HTTP 200 流内错误变成有意义的等价状态。
const MINIMAX_CODE_TO_STATUS: Readonly<Record<string, number>> = {
	1000: 500,
	1001: 504,
	1002: 429,
	1004: 401,
	1008: 402,
	1024: 500,
	1026: 400,
	1027: 400,
	1033: 500,
	1039: 400,
	1041: 429,
	1042: 400,
	1045: 429,
	1046: 400,
	2013: 400,
	2014: 400,
	2022: 404,
	2045: 429,
	2046: 429,
	2047: 429,
	2049: 401,
	2052: 402,
	2053: 402,
	2056: 429,
	2062: 429,
};

function openAiPolicy(documentation: readonly string[], extraSignals?: Readonly<Record<string, ErrorSignal>>): ProviderErrorPolicy {
	const signals = extraSignals === undefined ? OPENAI_ERROR_SIGNALS : { ...OPENAI_ERROR_SIGNALS, ...extraSignals };
	return {
		documentation: documentation,
		statusFromError: (surface) => asHttpStatus(surface.code) ?? signalFromTable(signals, surface.code, surface.type)?.status,
		kindFromError: (surface, status) =>
			signalFromTable(signals, surface.code, surface.type)?.kind ??
			inferKindFromMessage(surface.message) ??
			inferKindFromStatus(status),
	};
}

function createProviderPolicies(): Record<LlmProviders, ProviderErrorPolicy> {
	const anthropic: ProviderErrorPolicy = {
		documentation: [ANTHROPIC_DOC],
		statusFromError: (surface) => signalFromTable(ANTHROPIC_ERROR_SIGNALS, surface.type, surface.code)?.status,
		kindFromError: (surface, status) =>
			signalFromTable(ANTHROPIC_ERROR_SIGNALS, surface.type, surface.code)?.kind ??
			inferKindFromMessage(surface.message) ??
			inferKindFromStatus(status),
	};
	const gemini: ProviderErrorPolicy = {
		documentation: [GEMINI_DOC],
		statusFromError: (surface) =>
			asHttpStatus(surface.code) ??
			(surface.statusName === undefined ? undefined : GEMINI_STATUS[surface.statusName.toUpperCase()]?.status),
		kindFromError: (surface, status) =>
			inferKindFromMessage(surface.message) ??
			(surface.statusName === undefined ? undefined : GEMINI_STATUS[surface.statusName.toUpperCase()]?.kind) ??
			inferKindFromStatus(status),
	};
	const glm: ProviderErrorPolicy = {
		documentation: [GLM_DOC],
		statusFromError: (surface) => (surface.code === undefined ? undefined : GLM_CODE_TO_STATUS[surface.code]),
		kindFromError: (surface, status) => inferKindFromMessage(surface.message) ?? inferKindFromStatus(status),
	};
	const minimax: ProviderErrorPolicy = {
		documentation: [MINIMAX_DOC],
		statusFromError: (surface) => (surface.code === undefined ? undefined : MINIMAX_CODE_TO_STATUS[surface.code]),
		kindFromError: (surface, status) => inferKindFromMessage(surface.message) ?? inferKindFromStatus(status),
	};

	return {
		[LlmProviders.OpenAI]: openAiPolicy([OPENAI_DOC]),
		[LlmProviders.Anthropic]: anthropic,
		[LlmProviders.DeepSeek]: openAiPolicy([DEEPSEEK_DOC]),
		[LlmProviders.MiniMax]: minimax,
		[LlmProviders.GLM]: glm,
		[LlmProviders.MiMo]: openAiPolicy([MIMO_DOC]),
		[LlmProviders.MiMoGlobal]: openAiPolicy([MIMO_DOC]),
		[LlmProviders.LLMux]: openAiPolicy([]),
		[LlmProviders.VLLM]: openAiPolicy([VLLM_DOC]),
		[LlmProviders.Gemini]: gemini,
		[LlmProviders.CodexSubscription]: openAiPolicy([OPENAI_DOC]),
		[LlmProviders.CommandCode]: openAiPolicy([COMMANDCODE_DOC], COMMANDCODE_EXTRA_SIGNALS),
		[LlmProviders.OpenCodeGo]: openAiPolicy([OPENCODE_GO_DOC], OPENCODE_EXTRA_SIGNALS),
		[LlmProviders.KimiSubscription]: openAiPolicy([KIMI_DOC]),
		[LlmProviders.ClaudeSubscription]: anthropic,
		[LlmProviders.AntigravitySubscription]: gemini,
		[LlmProviders.XaiSubscription]: openAiPolicy([XAI_DOC]),
		[LlmProviders.DevecoCode]: {
			documentation: [DEVECO_PROTOCOL_SAMPLE],
			statusFromError: (surface) => {
				// DevEco 的 ModerationBannedWords 也用于账号暂停。只有原文明确表示账号
				// 暂停才认定为权限失败，单凭业务码不能把一次内容拒绝当成账号故障。
				if (/^(?:ModerationBannedWords:\s*)?Your account has been temporarily suspended\b/i.test(surface.message?.trim() ?? "")) {
					return 403;
				}
				const code = surface.code === undefined ? undefined : Number(surface.code);
				if (code === 4016 || code === 401 || code === 5002) {
					return 401;
				}
				if (code === 429 || code === 403) {
					return code;
				}
				// 华为在 HTTP 200 JSON 里以 errorCode 返回值；4016/5002 是登录态失效，其余按请求错误。
				return code !== undefined && Number.isFinite(code) ? 400 : asHttpStatus(surface.explicitStatus);
			},
			kindFromError: (surface, status) => inferKindFromMessage(surface.message) ?? inferKindFromStatus(status),
		},
		[LlmProviders.OpenKodo]: openAiPolicy([], OPENKODO_EXTRA_SIGNALS),
	};
}

const POLICIES = createProviderPolicies();

const SUBSCRIPTION_SOURCE_ALIASES: Readonly<Record<string, LlmProviders>> = {
	codex: LlmProviders.CodexSubscription,
	claude: LlmProviders.ClaudeSubscription,
	kimi: LlmProviders.KimiSubscription,
	antigravity: LlmProviders.AntigravitySubscription,
	xai: LlmProviders.XaiSubscription,
};

/**
 * 订阅桥用短 source 名（codex/claude/...），这里统一成 LlmProviders 枚举值。
 * @param provider - deployment 或订阅桥提供的 provider 名
 */
export function normalizeProviderName(provider: string): string {
	return SUBSCRIPTION_SOURCE_ALIASES[provider] ?? provider;
}

function policyForProvider(provider: string): ProviderErrorPolicy {
	const normalized = normalizeProviderName(provider) as LlmProviders;
	return POLICIES[normalized] ?? POLICIES[LlmProviders.OpenAI];
}

/**
 * 返回该 provider 的错误处理维护文档；没有公开文档时为空数组。
 * @param provider - provider 名
 */
export function providerErrorDocumentation(provider: string): readonly string[] {
	return policyForProvider(provider).documentation;
}

/**
 * 归一一个 HTTP 非 2xx 错误响应。
 *
 * HTTP 状态是传输层事实，优先于错误体；只有 HTTP 200（或没有状态）时才采用
 * provider 文档给出的「等价状态」。错误体里的业务码仍会保留在 code 中。
 * @param provider - 上游 provider 名
 * @param httpStatus - HTTP 传输层状态
 * @param body - 错误响应正文
 * @param headers - 用于读取 Retry-After 的响应头
 */
export function classifyProviderHttpError(
	provider: string,
	httpStatus: number,
	body: unknown,
	headers?: HeaderSource,
): ProviderErrorResolution {
	const policy = policyForProvider(provider);
	const surface = extractErrorSurface(body);
	const requestedStatus = asHttpStatus(httpStatus);
	const signal = surface === undefined ? undefined : policy.statusFromError?.(surface);
	const status = requestedStatus ?? surface?.explicitStatus ?? signal;
	const kind =
		(surface === undefined ? undefined : policy.kindFromError?.(surface, status)) ??
		inferKindFromMessage(surface?.message) ??
		inferKindFromStatus(status) ??
		"unknown";
	return {
		provider: provider,
		status: status,
		kind: kind,
		...(surface?.code === undefined ? {} : { code: surface.code }),
		...(surface?.type === undefined ? {} : { type: surface.type }),
		...(surface?.message === undefined ? {} : { message: surface.message }),
		...((readRetryAfterHeader(headers) ?? surface?.retryAfterSeconds) === undefined
			? {}
			: { retryAfterSeconds: readRetryAfterHeader(headers) ?? surface?.retryAfterSeconds }),
	};
}

/**
 * 归一 HTTP 200 流内的错误事件；普通增量、completed 等非错误事件返回 undefined。
 *
 * SSE 已开始后下游不能再改 HTTP 状态行，但这里得到的等价状态会被协议层写进
 * response.failed.error.code / Anthropic error.type，并驱动 Router 的 fallback 与冷却。
 * @param provider - 上游 provider 名
 * @param event - 已解析的流式事件
 */
export function classifyProviderStreamEvent(provider: string, event: Record<string, unknown>): ProviderErrorResolution | undefined {
	if (!isStreamErrorEvent(event)) {
		return undefined;
	}
	const policy = policyForProvider(provider);
	const surface = extractErrorSurface(event) ?? {};
	const status = surface.explicitStatus ?? policy.statusFromError?.(surface);
	const kind =
		policy.kindFromError?.(surface, status) ?? inferKindFromMessage(surface.message) ?? inferKindFromStatus(status) ?? "unknown";
	return {
		provider: provider,
		...(status === undefined ? {} : { status: status }),
		kind: kind,
		...(surface.code === undefined ? {} : { code: surface.code }),
		...(surface.type === undefined ? {} : { type: surface.type }),
		...(surface.message === undefined ? {} : { message: surface.message }),
		...(surface.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: surface.retryAfterSeconds }),
	};
}
