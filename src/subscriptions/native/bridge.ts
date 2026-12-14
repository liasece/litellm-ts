/**
 * 订阅执行桥。
 *
 * Provider 的同步 transform 只负责把客户端请求整理成入口协议请求体，并把 URL
 * 标记为 `litellm-subscription://`；真正执行时由本模块在进程内完成账号选择、
 * 凭据刷新、协议转换与上游调用，再把响应翻译回入口协议。
 *
 * 这样 Router/端点的 fallback、SpendLog、隐私脱敏、超时与取消逻辑保持不变，
 * 同时不再需要独立的 Go HTTP 子进程。
 */

import { ApiError } from "../../core/api/ApiError";
import { clampUpstreamOutputLimit } from "./upstream/limits";
import { llmOutputLimitClampedTotal, llmRecoveryProbesTotal } from "../../observability/MetricCatalog";
import { logger } from "../../core/utils/logger";
import type { ProviderRequest } from "../../types/provider";
import type { ProviderRequestExecutionOptions, ProviderRequestExecutionResult } from "../../router/ProviderRequestExecutionTypes";
import { executeProviderRequest, isClientAbortError } from "../../router/ProviderRequestExecutor";
import { recordUpstreamIdentity, runWithUpstreamExchangeScope } from "../../router/UpstreamExchange";
import { createUpstreamLogContext as createRecordedUpstreamLogContext } from "../../router/UpstreamLogContext";
import { currentRequestAliasAllocation } from "../../router/RequestRoutingContext";
import { noteAppliedFeature } from "../../router/AppliedFeatures";
import { subscriptionAccountDisplayName } from "../accountEmail";
import type { ModelGroupAliasAllocation } from "../../shared/ModelGroupAlias";
import {
	DEFAULT_RECOVERY_PROBE_FAIL_OPEN_LIMIT,
	DEFAULT_RECOVERY_PROBE_TIMEOUT_MS,
	isThinkingShapeRejection,
	RECOVERY_PROBE_TIMEOUT_MS_ENV,
	resolveProbeMs,
} from "../../shared/RecoveryProbe";
import { hashUpstreamKey } from "../../shared/UpstreamKeyHash";
import {
	AccountRecoveryProbeGate,
	buildAccountRecoveryProbeBody,
	RECOVERY_PROBE_MAX_CONCURRENT,
	withExplicitRecoveryProbeThinking,
} from "./AccountRecoveryProbe";
import type { SubscriptionAccountStore } from "./accountStore";
import { disableInvalidAccount, isTerminalRefreshFailure } from "./auth/refreshFailure";
import { disableSuspendedAccount } from "./auth/suspension";
import type { QuotaAvailability } from "./quota/QuotaAvailability";
import type { SubscriptionAccountScheduler, SubscriptionAccountSelection } from "./scheduler";
import { createStreamTranslator, translateRequest, translateResponse } from "../../protocol/translate";
import type { ProtocolEvent, ProtocolPayload } from "../../protocol/types";
import { encodeSseEvent, isSseResponse, readSseEvents } from "../../protocol/sse";
import { resolveSessionKey } from "./session";
import { restoreToolNames } from "./toolNames";
import type {
	SubscriptionAccount,
	SubscriptionInboundProtocol,
	SubscriptionOperation,
	SubscriptionProviderAdapter,
	SubscriptionRateLimitSnapshot,
	SubscriptionRequestContext,
	SubscriptionSource,
	SubscriptionUpstreamPlan,
	SubscriptionWireProtocol,
} from "./types";

/** URL scheme 前缀。 */
const BRIDGE_SCHEME = "litellm-subscription://";

/** 公开的 Provider 注册表视图。 */
export interface SubscriptionProviderLookup {
	/**
	 * 按来源取适配器。
	 * @param source - 账号来源
	 */
	get(source: SubscriptionSource): SubscriptionProviderAdapter | undefined;
	/** 全部适配器。 */
	list(): readonly SubscriptionProviderAdapter[];
}

/** 桥接层依赖。 */
export interface SubscriptionBridgeDependencies {
	/** 账号仓库。 */
	readonly accounts: SubscriptionAccountStore;
	/** 调度器。 */
	readonly scheduler: SubscriptionAccountScheduler;
	/** Provider 适配器。 */
	readonly providers: SubscriptionProviderLookup;
	/** 账号额度可用性；提供后，额度耗尽的账号在被选中前就会被跳过。 */
	readonly quota?: QuotaAvailability;
	/** 账号状态变化回调（用于落盘）；调度器自己的状态变化由调度器回调上报。 */
	readonly onStateChange?: (source: SubscriptionSource, accountId: string) => void;
	/** 运行时是否启用；缺省视为启用。 */
	readonly isEnabled?: () => boolean;
}

/** 解析后的桥接 URL。 */
interface BridgeTarget {
	/** 账号来源。 */
	readonly source: SubscriptionSource;
	/** 端点操作。 */
	readonly operation: SubscriptionOperation;
	/** 入口协议；非对话类操作为 chat 占位。 */
	readonly inbound: SubscriptionInboundProtocol;
}

/** 一次执行的内部上下文。 */
interface ExecutionContext {
	/** 桥接目标。 */
	readonly target: BridgeTarget;
	/** 原始请求。 */
	readonly request: ProviderRequest;
	/** 请求上下文。 */
	readonly context: SubscriptionRequestContext;
	/** 适配器。 */
	readonly adapter: SubscriptionProviderAdapter;
}

/**
 * 判断 URL 是否由订阅桥承接。
 * @param url - Provider 生成的 URL
 */
export function isSubscriptionBridgeUrl(url: string): boolean {
	return url.startsWith(BRIDGE_SCHEME);
}

/**
 * 生成 Provider 使用的桥接 URL。
 * @param source - 账号来源
 * @param operation - 操作路径
 */
export function subscriptionBridgeUrl(source: SubscriptionSource, operation: string): string {
	return `${BRIDGE_SCHEME}${source}/${operation}`;
}

/**
 * 解析操作路径。
 * @param raw - URL 中的操作段
 * @throws {ApiError} 未知操作
 */
function parseOperation(raw: string): SubscriptionOperation {
	switch (raw) {
		case "chat":
			return "chat";
		case "messages":
			return "messages";
		case "messages/count_tokens":
			return "count_tokens";
		case "responses":
			return "responses";
		case "responses/compact":
			return "compact";
		case "completions":
		case "compact":
		case "count_tokens":
		case "videos":
		case "speech":
		case "live":
		case "realtime":
		case "models":
			return raw;
		case "images/generations":
			return "images.generations";
		case "images/edits":
			return "images.edits";
		case "alpha/search":
			return "alpha.search";
		default:
			throw ApiError.badRequest(`未知的订阅操作：${raw}`);
	}
}

/**
 * 解析桥接 URL。
 * @param url - 桥接 URL
 * @throws {ApiError} URL 不是订阅桥或缺少来源/操作
 */
function parseTarget(url: string): BridgeTarget {
	const rest = url.slice(BRIDGE_SCHEME.length);
	const slash = rest.indexOf("/");
	if (slash <= 0) {
		throw ApiError.badRequest("订阅请求地址无效");
	}
	const source = rest.slice(0, slash) as SubscriptionSource;
	const rawOperation = rest.slice(slash + 1);
	if (rawOperation === "gemini/count_tokens") {
		return { source: source, operation: "count_tokens", inbound: "gemini" };
	}
	// Gemini 入口复用 chat 操作语义：适配器仍按上游协议选择 messages/responses/gemini。
	const operation = rawOperation === "gemini" ? "chat" : parseOperation(rawOperation);
	const inbound: SubscriptionInboundProtocol =
		rawOperation === "gemini"
			? "gemini"
			: operation === "messages"
				? "messages"
				: operation === "chat" || operation === "completions"
					? "chat"
					: "responses";
	return { source: source, operation: operation, inbound: inbound };
}

/**
 * 从请求体/ProviderRequest 中提取模型。
 * @param body - 请求体
 * @param fallback - ProviderRequest.model
 */
function modelOf(body: unknown, fallback: string): string {
	if (body && typeof body === "object" && !Array.isArray(body)) {
		if (typeof FormData !== "undefined" && body instanceof FormData) {
			const formModel = body.get("model");
			if (typeof formModel === "string" && formModel) {
				return formModel;
			}
		} else {
			const value = (body as Record<string, unknown>)["model"];
			if (typeof value === "string" && value) {
				return value;
			}
		}
	}
	return fallback;
}

/**
 * 计算会话亲和键；保留旧导出名供调用方与测试使用。
 *
 * 具体规则在 `session.ts`，桥接层与会话头清单只维护一份。
 * @param headers - 请求头
 * @param body - 请求体
 */
export function subscriptionSessionKey(headers: Record<string, string>, body: Record<string, unknown>): string {
	return resolveSessionKey(headers, body);
}

/** 可切换账号重试的操作，见 `isAccountRetryable` 里按操作区分的判定。 */
const ACCOUNT_RETRY_OPERATIONS: ReadonlySet<SubscriptionOperation> = new Set<SubscriptionOperation>([
	"chat",
	"messages",
	"responses",
	"completions",
	"compact",
	"alpha.search",
	"images.generations",
	"images.edits",
	"videos",
	"speech",
]);

/** 会在上游真实创建生成任务的操作：失败重试的代价与对话类不同，判定要单独收窄。 */
const BILLABLE_GENERATION_OPERATIONS: ReadonlySet<SubscriptionOperation> = new Set<SubscriptionOperation>([
	"images.generations",
	"images.edits",
	"videos",
	"speech",
]);

/**
 * 上游账号级失败：换账号通常可恢复，且不会重复已完成计费。
 * @param status - HTTP 状态码
 */
function isAccountRetryableStatus(status: number): boolean {
	return status === 401 || status === 402 || status === 403 || status === 408 || status === 429 || status >= 500;
}

/**
 * 这次失败是否值得换下一个账号重试。
 *
 * 对话类操作一次尝试就是一次完整请求，失败后重试只会多打一次上游。图片、视频与语音
 * 不同：它们在上游会创建生成任务，5xx 或 408 时任务可能已经开始甚至已经计费，换账号
 * 重发就是第二份账单。所以只有上游在开工之前就明确拒绝的状态（401 凭证、402 付费、
 * 403 权限、429 限流/额度）才换号；这类拒绝不产生费用，而换号往往正是有效的恢复手段——
 * 图片与视频此前完全不换号，一个没额度的账号会让整个 Provider 的图片端点直接失败。
 * @param operation - 订阅操作
 * @param status - 上游状态码
 */
function isAccountRetryable(operation: SubscriptionOperation, status: number): boolean {
	if (!isAccountRetryableStatus(status)) {
		return false;
	}
	if (!BILLABLE_GENERATION_OPERATIONS.has(operation)) {
		return true;
	}
	return status === 401 || status === 402 || status === 403 || status === 429;
}

/**
 * 上游用普通 4xx 表达「这个账号的额度用完了」时的错误体特征。
 *
 * 状态码本身分不清「请求写错了」和「这个账号没钱了」：CommandCode 对余额不足返回
 * 400 invalid_request_error（"You have insufficient credits…"），有的 Provider 用 402。
 * 这种失败换账号通常就能恢复，但按 400 处理会把整个订阅判成失败、直接掉到跨 Provider
 * fallback，等于跳过了同 Provider 的其他账号。
 */
const CREDIT_EXHAUSTION_PATTERNS: readonly RegExp[] = [
	/insufficient (?:credit|credits|funds|balance)/i,
	/(?:credit|balance)[^.]{0,24}(?:too low|exhausted|depleted|is zero|zero balance)/i,
	/no (?:remaining )?(?:credits|balance)/i,
	/out of credits/i,
	/(?:exceeded|reached|hit)[^.]{0,24}(?:quota|credit limit)/i,
	/quota (?:exceeded|exhausted)/i,
	/payment required/i,
	// 套餐窗口类额度：CommandCode 周额度用尽返回 429 "You've reached your weekly
	// usage limit for your plan"，与「这一刻被限流」不同，恢复单位是天/周。
	/usage limit/i,
	/(?:exceeded|reached|hit)[^.]{0,32}(?:weekly|monthly|daily|plan)[^.]{0,16}limit/i,
	/(?:quota|limit)[^.]{0,24}resets? at/i,
];

/** 额度耗尽响应里的重置时间；匹配 "resets at 2026-11-24T08:31:52.397Z" 这类文案。 */
const CREDIT_RESET_PATTERN = /resets?(?:\s+at|\s+on)?[^0-9]{0,8}(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2}))/i;

/**
 * 判断一次失败是否属于账号额度耗尽。
 *
 * 400 是「余额不足」这类请求体语义，429 也可能是套餐窗口用尽（CommandCode 周额度
 * 就是 429 + "weekly usage limit"）。429 里普通的限流文案不含额度关键词，仍按限流
 * 处理，只有命中额度特征时才当作账号级耗尽：这样既不会把真实限流误判成没额度，
 * 也不会把「这周没额度了」当成 30 秒限流反复重试。
 * @param status - 上游状态码
 * @param body - 已解析的错误体；可能是对象也可能是纯文本
 */
function isCreditExhaustion(status: number, body: unknown): boolean {
	if (status !== 400 && status !== 402 && status !== 429) {
		return false;
	}
	let text: string;
	if (typeof body === "string") {
		text = body;
	} else if (body === undefined || body === null) {
		return false;
	} else {
		try {
			text = JSON.stringify(body);
		} catch {
			return false;
		}
	}
	if (text.length === 0) {
		return false;
	}
	return CREDIT_EXHAUSTION_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 上游用 403 表达「这个模型在当前地区不可用」的错误体特征。
 *
 * opencode-go 对地区受限的模型返回 `403 {"type":"error","error":{"type":"RegionError",
 * "message":"This model is not available in your country"}}`（生产请求 4ed5bd3d）。
 * 这类拒绝的判定依据是出口地区，不是账号本身，所以它和凭证类 403 必须分开处理：
 *   - 冷却只记在「账号 + 上游模型」上。按账号冷却会让同账号下别的模型在 60 秒内一起
 *     不可用，生产上表现为 subq-savant 被地区拒绝后 muse-ember 的请求直接 429；
 *   - 换账号不会改变结论（同一出口、同一个模型），所以不再刷新凭据、不再换号，
 *     直接把 403 交回路由层，让别名/fallback 链换模型。少打两次注定失败的上游请求，
 *     失败也能更早变成一次可用的 fallback。
 */
const MODEL_REGION_BLOCK_PATTERNS: readonly RegExp[] = [
	/RegionError/i,
	/not available in your (?:country|region)/i,
	/(?:model|service)[^.]{0,32}not available (?:in|for) (?:your|this) (?:country|region)/i,
];

/**
 * 判断一次 403 是否是「模型在当前地区不可用」。
 *
 * 只看错误体，不看状态码以外的信息：403 也可能是凭据失效，那种必须继续按账号级处理。
 * @param status - 上游状态码
 * @param body - 已解析的错误体；可能是对象也可能是纯文本
 */
function isModelRegionBlock(status: number, body: unknown): boolean {
	if (status !== 403) {
		return false;
	}
	let text: string;
	if (typeof body === "string") {
		text = body;
	} else if (body === undefined || body === null) {
		return false;
	} else {
		try {
			text = JSON.stringify(body);
		} catch {
			return false;
		}
	}
	if (text.length === 0) {
		return false;
	}
	return MODEL_REGION_BLOCK_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * 从额度耗尽文案里取出重置时间。
 *
 * 上游会把套餐窗口的恢复时间直接写在错误文案里（"Your limit resets at
 * 2026-11-24T08:31:52.397Z"），比额度接口更早、也更贴近这次失败；拿得到就按它冷却，
 * 拿不到才退回额度接口快照与默认时长。
 * @param body - 已解析的错误体
 * @returns 重置时间戳；没有可解析时间时 undefined
 */
function creditExhaustionResetAt(body: unknown): number | undefined {
	if (body === undefined || body === null) {
		return undefined;
	}
	let text: string;
	if (typeof body === "string") {
		text = body;
	} else {
		try {
			text = JSON.stringify(body);
		} catch {
			return undefined;
		}
	}
	const matched = CREDIT_RESET_PATTERN.exec(text);
	if (!matched) {
		return undefined;
	}
	const parsed = Date.parse(matched[1] ?? "");
	return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * 把上游错误体压成一行摘要，供冷却原因与「都在冷却中」的 429 回显。
 *
 * 只要够判断原因（限流 / 余额 / 鉴权）即可，不做结构化解析；过长会被截断，
 * 避免一条冷却原因变成几 KB 的原文。
 * @param body - 上游错误体（对象或纯文本）
 */
function describeUpstreamFailure(body: unknown): string | undefined {
	if (body === undefined || body === null) {
		return undefined;
	}
	let text: string;
	if (typeof body === "string") {
		text = body;
	} else {
		try {
			text = JSON.stringify(body);
		} catch {
			return undefined;
		}
	}
	const compact = text.replace(/\s+/g, " ").trim();
	if (compact.length === 0) {
		return undefined;
	}
	return compact.length <= 200 ? compact : `${compact.slice(0, 200)}…`;
}

/**
 * 把未知异常压成一行文案，供探针日志与冷却原因使用。
 * @param error - 未知异常
 */
function describeUnknownError(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isCredentialFailure(status: number): boolean {
	return status === 401 || status === 403;
}

/**
 * 把上游 Retry-After 解析为毫秒。
 * @param headers - 上游响应头
 */
function retryAfterMs(headers: Headers): number | undefined {
	const raw = headers.get("retry-after")?.trim();
	if (!raw) {
		return undefined;
	}
	const seconds = Number(raw);
	if (Number.isFinite(seconds) && seconds >= 0) {
		return seconds * 1000;
	}
	const date = Date.parse(raw);
	return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined;
}

/** 需要捕获的上游限流/额度响应头前缀。 */
const RATE_LIMIT_HEADER_PREFIXES = ["x-ratelimit-", "anthropic-ratelimit-", "x-codex-", "ratelimit-"] as const;

/**
 * 从上游响应提取额度/限流快照。
 * @param status - HTTP 状态
 * @param headers - 响应头
 */
function rateLimitSnapshot(status: number, headers: Headers): SubscriptionRateLimitSnapshot | undefined {
	const captured: Record<string, string> = {};
	for (const [key, value] of headers.entries()) {
		const lower = key.toLowerCase();
		// turn-state / metadata 是会话凭据，不属于限流快照，不能回显到管理面。
		if (lower.includes("turn-state") || lower.includes("turn-metadata")) {
			continue;
		}
		if (RATE_LIMIT_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix)) || lower === "retry-after") {
			captured[lower] = value.slice(0, 200);
		}
	}
	const retryAfter = retryAfterMs(headers);
	if (Object.keys(captured).length === 0 && retryAfter === undefined) {
		return undefined;
	}
	return {
		capturedAt: new Date().toISOString(),
		limited: status === 429 || (status >= 400 && retryAfter !== undefined),
		...(retryAfter === undefined ? {} : { retryAfterSeconds: Math.ceil(retryAfter / 1000) }),
		headers: captured,
	};
}

/** 限缩日志的去重窗口（毫秒）。 */
const OUTPUT_LIMIT_CLAMP_LOG_INTERVAL_MS = 60_000;

/** 去重键 -> 上次记录时刻；只保留最近一批键，避免长期运行时无界增长。 */
const outputLimitClampLogAt = new Map<string, number>();

/**
 * 判断这次限缩要不要写日志。
 *
 * 客户端把自己的上限写死在代码里时，同一个改写会跟着它的每一次请求出现；每次都写 warn
 * 会把日志淹掉，而限缩次数已经由 `litellm_llm_output_limit_clamped_total` 计数，所以
 * 这里按「来源 + 模型 + 改写形态」一分钟只记一条。
 * @param key - 去重键
 * @param nowMs - 当前时刻，供测试注入
 */
function shouldLogOutputLimitClamp(key: string, nowMs: number = Date.now()): boolean {
	const last = outputLimitClampLogAt.get(key);
	if (last !== undefined && nowMs - last < OUTPUT_LIMIT_CLAMP_LOG_INTERVAL_MS) {
		return false;
	}
	if (outputLimitClampLogAt.size >= 256 && !outputLimitClampLogAt.has(key)) {
		outputLimitClampLogAt.clear();
	}
	outputLimitClampLogAt.set(key, nowMs);
	return true;
}

/** 一次上游失败的记录，供管理面展示「最近错误」；成功一次就清掉。 */
export interface SubscriptionAccountLastError {
	/** 观察时间（毫秒时间戳）。 */
	readonly at: number;
	/** 上游状态码。 */
	readonly status: number;
	/** 上游错误摘要。 */
	readonly detail?: string;
	/** 上游模型名。 */
	readonly model?: string;
}

/** 探针一次发送的结果：拿到上游响应，或请求本身失败（网络错误、超时）。 */
type RecoveryProbeAttempt =
	| { readonly kind: "response"; readonly result: ProviderRequestExecutionResult }
	| { readonly kind: "error"; readonly error: unknown };

/** 探针失败的观测信息；冷却规则由调度器按状态码决定。 */
interface RecoveryProbeFailure {
	/** 上游状态码；网络错误时用 503 代表上游此刻不可达。 */
	readonly status: number;
	/** 上游 Retry-After 换算的毫秒数。 */
	readonly retryAfter?: number;
	/** 上游错误体；网络错误时为空。 */
	readonly body?: unknown;
	/** 错误摘要。 */
	readonly detail?: string;
}

/** 能安全派生恢复探针的操作；其余操作（图片、视频等）的请求体不适合当连通性探针。 */
const RECOVERY_PROBE_OPERATIONS = new Set<SubscriptionOperation>(["chat", "messages", "responses"]);

/**
 * 订阅执行桥。
 */
export class SubscriptionBridge {
	private readonly _accounts: SubscriptionAccountStore;
	private readonly _scheduler: SubscriptionAccountScheduler;
	private readonly _providers: SubscriptionProviderLookup;
	private readonly _isEnabled: (() => boolean) | undefined;
	private readonly _quota: QuotaAvailability | undefined;
	private readonly _onStateChange: ((source: SubscriptionSource, accountId: string) => void) | undefined;
	private readonly _rateLimits = new Map<string, SubscriptionRateLimitSnapshot>();
	private readonly _lastErrors = new Map<string, SubscriptionAccountLastError>();
	/** 恢复探针的并发闸门：同一账号最多一个在飞，全局最多 RECOVERY_PROBE_MAX_CONCURRENT 个。 */
	private readonly _recoveryProbeGate = new AccountRecoveryProbeGate(RECOVERY_PROBE_MAX_CONCURRENT);
	/** 在飞的后台探针；生产路径不等待它们，但测试与诊断需要一个确定的收敛点。 */
	private readonly _recoveryProbes = new Set<Promise<void>>();
	/** 已经交给流式包装器的响应；`_finalize` 据此避免重复触发结束钩子。 */
	private readonly _streamResponses = new WeakSet<Response>();
	/** 已经触发过结束钩子的计划；重试与流式关闭可能多次到达。 */
	private readonly _settledPlans = new WeakSet<SubscriptionUpstreamPlan>();

	/**
	 * 读取账号最近一次限流快照。
	 * @param accountId - 账号 ID
	 */
	rateLimit(accountId: string): SubscriptionRateLimitSnapshot | undefined {
		return this._rateLimits.get(accountId);
	}

	/**
	 * 读取账号最近一次上游失败。
	 *
	 * 只在这次请求最终失败时留下记录，同一账号下一次拿到 2xx 就清空：卡片上的「当前
	 * 错误」显示的是「这个账号现在还有问题吗」，而不是历史。冷却窗口结束时错误可能
	 * 仍然留着，界面按时间显示「几分钟前」由用户自己判断。
	 * @param accountId - 账号 ID
	 */
	lastError(accountId: string): SubscriptionAccountLastError | undefined {
		return this._lastErrors.get(accountId);
	}

	/**
	 * 等待全部后台恢复探针结束。
	 *
	 * 探针不参与请求结果，生产调用方不需要等；测试与运维诊断（例如手工打一个请求后确认
	 * 探针结论）需要一个确定的收敛点，否则只能靠 sleep 猜时间。探针运行期间可能又启动
	 * 新的探针（一个请求带出多个账号），所以循环到集合为空为止。
	 * @returns 当前与后续启动的探针全部结束即 resolve
	 */
	async settleRecoveryProbes(): Promise<void> {
		while (this._recoveryProbes.size > 0) {
			await Promise.all([...this._recoveryProbes]);
		}
	}

	/**
	 * 记录或清除账号最近一次上游失败。
	 * @param accountId - 账号 ID
	 * @param status - 上游状态码
	 * @param detail - 上游错误摘要
	 * @param model - 上游模型名
	 */
	private _trackLastError(accountId: string, status: number, detail: string | undefined, model: string | undefined): void {
		if (status < 400) {
			this._lastErrors.delete(accountId);
			return;
		}
		this._lastErrors.set(accountId, {
			at: Date.now(),
			status: status,
			...(detail === undefined ? {} : { detail: detail }),
			...(model === undefined ? {} : { model: model }),
		});
	}

	constructor(dependencies: SubscriptionBridgeDependencies) {
		this._accounts = dependencies.accounts;
		this._scheduler = dependencies.scheduler;
		this._providers = dependencies.providers;
		this._quota = dependencies.quota;
		this._onStateChange = dependencies.onStateChange;
		this._isEnabled = dependencies.isEnabled;
	}

	/**
	 * 执行一个桥接请求；由 ProviderRequestExecutor 在 fetch 前调用。
	 * @param request - Provider 生成的桥接请求
	 * @param options - transport 选项
	 */
	async execute(request: ProviderRequest, options: ProviderRequestExecutionOptions = {}): Promise<ProviderRequestExecutionResult> {
		if (this._isEnabled && !this._isEnabled()) {
			throw ApiError.unavailable("订阅运行时已停用");
		}
		const startedAtMs = Date.now();
		const target = parseTarget(request.url);
		const adapter = this._providers.get(target.source);
		if (!adapter) {
			throw ApiError.unavailable(`订阅 Provider 未启用：${target.source}`);
		}
		const body = normalizeBody(request.body);
		const rawBody = body === request.body ? undefined : request.body;
		const model = modelOf(request.body, request.model);
		if (!adapter.supports(target.operation, model)) {
			throw ApiError.badRequest(`${adapter.displayName} 不支持该操作或模型：${model}`);
		}
		const stream = request.stream === true || body["stream"] === true;
		const sessionKey = resolveSessionKey(request.headers, body);
		// 别名层选完目标后，把同一套分配规则带到账号层：一个目标后面往往还有多个账号，
		// 只在目标层轮转、账号层仍固定用第一个账号，免费模型照样会撞限流。
		const allocation = currentRequestAliasAllocation();
		const upstreamModel = adapter.resolveModel?.(model) ?? model;
		// 上游输出上限：缓存里有上限时把超限的请求值改写为上限。改写必须发生在协议转换
		// 之前——入站字段叫 max_completion_tokens、max_tokens 还是 generationConfig 里
		// 的 maxOutputTokens，转换器都会把改写后的值带到上游那一侧。
		const clamped = clampUpstreamOutputLimit(target.source, upstreamModel, body);
		if (clamped !== undefined) {
			llmOutputLimitClampedTotal.inc({ provider: target.source });
			// 这次改写是请求被处理的方式之一，要进 Logs 的 Feature 列：同一请求内
			// 只留一条，具体压了哪些字段写在 detail 里。
			const rewrites = clamped.rewrites.map((item) => `${item.path}: ${item.before} → ${item.after}`).join(", ");
			noteAppliedFeature({ id: "output_limit:clamped", detail: rewrites });
			// 客户端把值写死在代码里时，这条 warn 会跟着它的每一次请求出现；同一组
			// 来源/模型/改写形态一分钟内只记一条，次数看计数指标。
			if (shouldLogOutputLimitClamp(`${target.source}|${upstreamModel}|${rewrites}`)) {
				logger.warn("请求输出上限超过上游上限，已按上游上限限缩", {
					source: target.source,
					model: upstreamModel,
					limit: clamped.limit,
					rewrites: rewrites,
				});
			}
		}
		const context: SubscriptionRequestContext = {
			source: target.source,
			operation: target.operation,
			model: model,
			inbound: target.inbound,
			body: clamped?.body ?? body,
			headers: request.headers,
			rawBody: rawBody,
			stream: stream,
			signal: options.signal,
			sessionKey: sessionKey,
		};
		if (target.operation === "count_tokens" && adapter.countTokens) {
			const count = await adapter.countTokens(context);
			const counted = { input_tokens: count };
			return {
				response: new Response(JSON.stringify(counted), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
				body: counted,
				latencyMs: 0,
				startedAtMs: startedAtMs,
			};
		}
		const executionContext: ExecutionContext = {
			target: target,
			request: request,
			context: context,
			adapter: adapter,
		};
		const accounts = await this._accounts.list(target.source);
		const retryable = ACCOUNT_RETRY_OPERATIONS.has(target.operation) && accounts.length > 1;
		const maxAttempts = retryable ? Math.min(3, accounts.length) : 1;
		const excluded = new Set<string>();
		// 额度耗尽只表示「这个账号没钱了」，换账号是确定有效的动作，不应该和其他失败共用
		// 3 次预算：账号池里常有多个空账号，预算被它们吃掉就仍会跳过还有额度的账号。
		// 这里只让其他账号级失败计入预算，额度耗尽只把账号排除，最坏把账号池走一遍。
		let budgetUsed = 0;
		let lastDispatched: ProviderRequestExecutionResult | undefined;
		let lastPlan: SubscriptionUpstreamPlan | undefined;
		for (;;) {
			let selection: SubscriptionAccountSelection;
			try {
				selection = await this._selectAccount(target.source, sessionKey, accounts, excluded, upstreamModel, allocation);
			} catch (error) {
				// 账号池已走完：保留最后一次真实上游错误，让调用方看到「余额不足」这类原因，
				// 而不是合成一个「都在冷却中」的 429。
				if (lastDispatched && lastPlan) {
					return this._finalize(lastDispatched, executionContext, lastPlan, startedAtMs);
				}
				throw error;
			}
			if (selection.quotaFallback === true) {
				// 额度闸门把所有账号都挡住了，说明这份额度视图和现实不一致（接口抖动、
				// 窗口口径不同或账号刚充值）。放行一次并告警，让上游自己给出结论。
				logger.warn("额度闸门挡住了全部账号，兜底放行一个", { source: target.source });
			}
			// 已经选到可用账号，真实请求照常继续；冷却到期但没验证过的账号交给后台探针，
			// 绝不能在这里 await，否则探针的 8 秒超时会直接变成本次请求的额外延迟。
			void this._launchRecoveryProbes(executionContext, accounts, selection.pendingVerification, upstreamModel);
			// 上一轮（换号或刷新）的身份不能带进本轮；_buildPlan 拿到实际 credential 后
			// 会写入新的 identity。
			recordUpstreamIdentity(undefined);
			let plan = await this._buildPlan(executionContext, selection.account, upstreamModel, undefined);
			let dispatched = await this._dispatchPlan(plan, options);
			// 供应商明确说这套凭据的访问被停用了：这是终态，刷新 token 不会让它恢复，换号重试
			// 也不会。所以必须在凭据刷新分支之前拦下来，否则会白刷一次 token、多打一次上游，
			// 而账号仍然留在调度池里。
			const suspension =
				dispatched.response.status >= 400 ? adapter.suspendedReason?.(dispatched.response.status, dispatched.body) : undefined;
			if (suspension !== undefined) {
				const suspendedStatus = dispatched.response.status;
				this._trackLastError(selection.account.id, suspendedStatus, describeUpstreamFailure(dispatched.body), upstreamModel);
				await disableSuspendedAccount(this._accounts, selection.account, suspension).catch(() => undefined);
				this._scheduler.markFailure(target.source, selection.account.id, suspendedStatus, undefined, upstreamModel, suspension);
				this._scheduler.forget(target.source, sessionKey);
				this._onStateChange?.(target.source, selection.account.id);
				budgetUsed += 1;
				excluded.add(selection.account.id);
				logger.error("订阅账号已被上游停用", {
					source: target.source,
					account: selection.account.key,
					status: suspendedStatus,
					reason: suspension,
				});
				if (budgetUsed >= maxAttempts) {
					return this._finalize(dispatched, executionContext, plan, startedAtMs);
				}
				lastDispatched = dispatched;
				lastPlan = plan;
				continue;
			}
			// 地区限制类 403 与凭证类 403 用同一个状态码，但恢复手段完全不同：刷新凭据和
			// 换账号都不会改变出口地区，只有换模型才行，所以这两种动作都要跳过。
			const regionBlocked =
				dispatched.response.status >= 400 ? isModelRegionBlock(dispatched.response.status, dispatched.body) : false;
			if (!regionBlocked && isCredentialFailure(dispatched.response.status)) {
				try {
					if (adapter.auth.refreshForRequest) {
						await adapter.auth.refreshForRequest(selection.account, context.headers);
					} else {
						await adapter.auth.refresh(selection.account);
					}
					// refresh 只写入磁盘；必须重新读取账号，否则 ensureCredential 仍会拿旧 token
					// 按旧 exp 判定"未过期"并原样返回，重试必然再次 401。
					const refreshed = (await this._accounts.findByKey(selection.account.key).catch(() => undefined)) ?? selection.account;
					const refreshedCredential = adapter.auth.ensureCredentialForRequest
						? await adapter.auth.ensureCredentialForRequest(refreshed, context.headers)
						: await adapter.auth.ensureCredential(refreshed);
					plan = await this._buildPlan(executionContext, refreshed, upstreamModel, refreshedCredential);
					this._scheduler.forget(target.source, sessionKey);
					dispatched = await this._dispatchPlan(plan, options);
				} catch (error) {
					if (isTerminalRefreshFailure(error)) {
						await disableInvalidAccount(this._accounts, selection.account, error).catch(() => undefined);
					}
					logger.warn("订阅凭据刷新失败，保留上游错误", {
						source: target.source,
						account: selection.account.key,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			const snapshot = rateLimitSnapshot(dispatched.response.status, dispatched.response.headers);
			if (snapshot) {
				this._rateLimits.set(selection.account.id, snapshot);
			}
			const status = dispatched.response.status;
			// 错误摘要只解析一次：卡片要展示「最近错误」，调度器要拼冷却原因，两边用同一份文案，
			// 也避免对同一段错误正文重复 JSON 序列化。
			const failureDetail = status >= 400 ? describeUpstreamFailure(dispatched.body) : undefined;
			this._trackLastError(selection.account.id, status, failureDetail, upstreamModel);
			// 额度耗尽没有 Retry-After，按账号级状态单独冷却：会话亲和已经清掉，
			// 但账号若不冷却，下一轮加权轮询仍可能选中它，同一会话会反复撞同一个空账号。
			const exhausted = isCreditExhaustion(status, dispatched.body);
			// 冷却粒度跟具体模型走：429/5xx 只说明这个模型在此账号上暂时不行，
			// 不应连带同账号下的其他模型（凭证/额度类失败仍按账号冷却）。
			if (status < 400) {
				this._scheduler.markSuccess(target.source, selection.account.id, upstreamModel);
				// 能成功返回说明这个账号现在确实有额度：清掉额度闸门里可能过期的占位，
				// 否则一个被错误标记的账号要等到重置时间才会回到调度范围。
				if (this._quota?.markAvailable(target.source, selection.account.id)) {
					this._onStateChange?.(target.source, selection.account.id);
				}
			} else if (exhausted) {
				const reason = failureDetail ?? "额度耗尽";
				// 上游错误里的重置时间比额度接口更贴近这次失败，拿得到就按它冷却；
				// 拿不到时交给额度闸门的快照（有窗口重置时间）或默认 30 分钟。
				const until = creditExhaustionResetAt(dispatched.body);
				this._scheduler.markExhausted(
					target.source,
					selection.account.id,
					`额度耗尽${until === undefined ? "" : `（重置于 ${new Date(until).toISOString()}）`}`,
					until === undefined ? undefined : until - Date.now(),
				);
				this._quota?.markExhausted(target.source, selection.account.id, until, reason);
				this._scheduler.forget(target.source, sessionKey);
				this._onStateChange?.(target.source, selection.account.id);
			} else {
				// 地区限制只挡住这个模型：换模型能恢复，同账号的其它模型也没问题，
				// 所以冷却粒度收到模型级，其余失败仍按状态码默认的粒度记。
				if (regionBlocked) {
					this._scheduler.markModelFailure(
						target.source,
						selection.account.id,
						status,
						retryAfterMs(dispatched.response.headers),
						upstreamModel,
						failureDetail,
					);
					logger.warn("上游声明该模型在当前地区不可用，按模型级冷却并交给 fallback 链换模型", {
						source: target.source,
						account: selection.account.key,
						model: upstreamModel,
					});
				} else {
					this._scheduler.markFailure(
						target.source,
						selection.account.id,
						status,
						retryAfterMs(dispatched.response.headers),
						upstreamModel,
						failureDetail,
					);
				}
				this._scheduler.forget(target.source, sessionKey);
			}
			if (!exhausted && status >= 400) {
				budgetUsed += 1;
			}
			if (exhausted || (isAccountRetryable(target.operation, status) && !regionBlocked)) {
				if (!exhausted && budgetUsed >= maxAttempts) {
					return this._finalize(dispatched, executionContext, plan, startedAtMs);
				}
				excluded.add(selection.account.id);
				logger.warn(exhausted ? "订阅账号额度耗尽，切换账号重试" : "订阅账号上游失败，切换账号重试", {
					source: target.source,
					account: selection.account.key,
					status: status,
				});
				lastDispatched = dispatched;
				lastPlan = plan;
				continue;
			}
			return this._finalize(dispatched, executionContext, plan, startedAtMs);
		}
	}

	/**
	 * 拉取全部模型目录。
	 */
	async catalog(): Promise<readonly { source: SubscriptionSource; models: readonly string[] }[]> {
		const result: { source: SubscriptionSource; models: readonly string[] }[] = [];
		for (const adapter of this._providers.list()) {
			try {
				const models = await adapter.catalog();
				result.push({ source: adapter.source, models: models.map((model) => model.id) });
			} catch (error) {
				logger.warn("订阅模型目录刷新失败", {
					source: adapter.source,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		return result;
	}

	/**
	 * 查询指定来源的全部账号额度。
	 * @param source - 账号来源
	 */
	async quotas(source: SubscriptionSource): Promise<readonly { account: SubscriptionAccount; quota: unknown }[]> {
		const adapter = this._providers.get(source);
		if (!adapter) {
			throw ApiError.notFound(`订阅 Provider 不存在：${source}`);
		}
		const accounts = await this._accounts.list(source);
		return await Promise.all(
			accounts.map(async (account) => ({
				account: account,
				quota: await adapter.quota(account).catch((error: unknown) => ({
					fetchedAt: new Date().toISOString(),
					error: error instanceof Error ? error.message : String(error),
				})),
			})),
		);
	}

	/**
	 * 选账号；`model` 让调度只看该模型自己的冷却窗口。
	 *
	 * 候选由调用方一次加载后传进来：本轮请求还会用同一份列表把待验证账号 ID 还原成账号对象，
	 * 选号里再查一次库既多一次 IO，也可能拿到与后续探针不一致的账号快照。
	 * @param source - 来源
	 * @param sessionKey - 会话键
	 * @param accounts - 本次候选账号
	 * @param exclude - 本次请求已经失败过的账号
	 * @param model - 上游模型名
	 * @param allocation - 别名层传入的目标分配规则；缺省时保持既有轮询行为
	 */
	private async _selectAccount(
		source: SubscriptionSource,
		sessionKey: string,
		accounts: readonly SubscriptionAccount[],
		exclude?: ReadonlySet<string>,
		model?: string,
		allocation?: ModelGroupAliasAllocation,
	): Promise<SubscriptionAccountSelection> {
		if (accounts.length === 0) {
			throw ApiError.unavailable(`没有可用的 ${source} 订阅账号`);
		}
		return this._scheduler.select(source, sessionKey, accounts, exclude, model, allocation);
	}

	private async _buildPlan(
		execution: ExecutionContext,
		account: SubscriptionAccount,
		upstreamModel: string,
		credentialOverride: string | undefined,
	): Promise<SubscriptionUpstreamPlan> {
		const { adapter, context } = execution;
		const credential =
			credentialOverride ??
			(adapter.auth.ensureCredentialForRequest
				? await adapter.auth.ensureCredentialForRequest(account, context.headers)
				: await adapter.auth.ensureCredential(account));
		// ensureCredential 可能刷新 token 或补齐 project_id；重新读取磁盘快照，避免 build 用旧 raw。
		const latest = (await this._accounts.findByKey(account.key).catch(() => undefined)) ?? account;
		const dialect = adapter.route(context);
		const upstream = dialect.base;
		let upstreamBody = context.body;
		if (
			context.operation === "chat" ||
			context.operation === "messages" ||
			context.operation === "responses" ||
			context.operation === "count_tokens"
		) {
			upstreamBody =
				upstream === context.inbound
					? { ...context.body }
					: translateRequest(context.inbound, upstream, context.body, {
							model: context.model,
							upstreamModel: upstreamModel,
						});
		}
		const plan = await adapter.build({
			...context,
			upstream: upstream,
			upstreamBody: upstreamBody,
			account: latest,
			credential: credential,
		});
		// 方言名随计划流向下游调用点；协议对不上说明适配器路由和构体各说各话，先记下来再继续，
		// 因为响应方向的翻译已经按 dialect.base 定好了，此时换协议只会把错误推得更远。
		if (plan.protocol !== dialect.base) {
			logger.warn("订阅上游协议与路由方言不一致", {
				source: adapter.source,
				dialect: dialect.name,
				routed: dialect.base,
				built: plan.protocol,
			});
		}
		// 这里才是实际发送的 credential（OAuth 可能刚刷新过）；用最新账号 ID 关联，
		// 而不是调用方最初选中的 account，避免刷新后账号快照替换导致 ID 漂移。
		if (credential.length > 0) {
			recordUpstreamIdentity({
				keyHash: hashUpstreamKey(credential),
				account: { kind: "subscription", id: latest.id, provider: adapter.source },
			});
			// Feature 列要直接回答「这条请求是哪个订阅账号跑的」：在真正发送的 credential
			// 现场记一笔（与上面的身份归因同源），换号重试时会覆盖为最后一个账号，
			// 与最终结算行的 upstream_key_hash 一致。探针走独立交换作用域、没有能力账本，
			// 这笔不会落到用户请求上。
			noteAppliedFeature({
				id: "subscription_account",
				replaceDetail: true,
				detail: subscriptionAccountDisplayName({
					email: latest.email,
					label: latest.label,
					accountKey: latest.key,
					provider: adapter.source,
					id: latest.id,
				}),
			});
		}
		return { ...plan, dialect: dialect };
	}

	private _planRequest(plan: SubscriptionUpstreamPlan): ProviderRequest {
		return {
			url: plan.url,
			method: plan.method,
			headers: plan.headers,
			body: plan.body,
			bodyEncoding: plan.bodyEncoding,
			logBody: plan.logBody ?? redactPlanBody(plan.body),
			model: plan.model,
			stream: plan.stream,
		};
	}

	/**
	 * 记录一次适配器实际发出的上游交换到请求作用域通道。
	 *
	 * 路由层在分发前已经用桥接伪请求（`litellm-subscription://`）构造过一次上下文，
	 * 但那份记录里只有 `SubscriptionProvider` 写的 `Content-Type`，看不到适配器真正发送的
	 * 会话头与鉴权头。这里覆盖它：通道按「最近一次」保存最新交换，日志详情因此能展示真实请求。
	 * 探针走独立作用域（见 `_buildRecoveryProbePlan`），所以它的记录不会落到这里。
	 * @param request - 适配器计划转出的真实上游请求
	 * @param result - 执行结果；失败抛出时不传
	 */
	private _recordUpstreamExchange(request: ProviderRequest, result?: ProviderRequestExecutionResult): void {
		void createRecordedUpstreamLogContext(request, result?.response, result?.body);
	}

	/**
	 * 发送一次上游计划，并在编码协商失败时按明文重发。
	 *
	 * 请求体压缩是可选的发送优化，能不能接受由上游决定。如果上游回 415，说明这个端点不认
	 * `Content-Encoding: gzip`，那是编码协商的问题，不是推理失败；带着压缩体重试只会再次
	 * 拿到 415，所以这里直接用同一份请求的明文重放一次，而且只重放一次。
	 * @param plan - 上游计划
	 * @param options - 执行选项
	 */
	private async _dispatchPlan(
		plan: SubscriptionUpstreamPlan,
		options: ProviderRequestExecutionOptions,
	): Promise<ProviderRequestExecutionResult> {
		const executionOptions = plan.stream ? { ...options, readJson: false } : options;
		const request = this._planRequest(plan);
		const dispatchedRequest = await this._sendAndRecord(request, executionOptions);
		const fallback = plan.gzipFallback;
		if (fallback === undefined || dispatchedRequest.response.status !== 415) {
			return await this._validatePlanResponse(plan, dispatchedRequest);
		}
		await dispatchedRequest.response.body?.cancel().catch(() => undefined);
		logger.warn("上游不接受 gzip 请求体，改发明文", { url: plan.url, model: plan.model });
		const plainRequest: ProviderRequest = {
			url: plan.url,
			method: plan.method,
			headers: fallback.headers,
			body: fallback.body,
			bodyEncoding: "json",
			logBody: redactPlanBody(fallback.body),
			model: plan.model,
			stream: plan.stream,
		};
		return await this._validatePlanResponse(plan, await this._sendAndRecord(plainRequest, executionOptions));
	}

	/**
	 * 在桥接层判断成功前给方言一次改写响应的机会。
	 *
	 * DevEco 用 HTTP 200 承载 `errorCode`；如果等到 `_finalize` 才识别，调度器已经按
	 * 成功结算，账号不会冷却，也不会换号重试。这里保持响应体原样，只替换状态码。
	 * @param plan - 上游计划
	 * @param result - 传输层结果
	 */
	private async _validatePlanResponse(
		plan: SubscriptionUpstreamPlan,
		result: ProviderRequestExecutionResult,
	): Promise<ProviderRequestExecutionResult> {
		const validate = plan.dialect?.validateResponse;
		if (!validate) {
			return result;
		}
		const body =
			result.body !== null && typeof result.body === "object" && !Array.isArray(result.body)
				? (result.body as Record<string, unknown>)
				: undefined;
		const replacement = await validate(result.response, body);
		return replacement === undefined ? result : { ...result, response: replacement };
	}

	/**
	 * 触发一次计划的响应结束钩子；同一计划只触发一次，失败只记日志。
	 * @param plan - 上游计划
	 */
	private async _settlePlan(plan: SubscriptionUpstreamPlan): Promise<void> {
		if (!plan.onResponseSettled || this._settledPlans.has(plan)) {
			return;
		}
		this._settledPlans.add(plan);
		try {
			await plan.onResponseSettled();
		} catch (error) {
			logger.warn("订阅响应结束钩子失败", {
				url: plan.url,
				model: plan.model,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/**
	 * 发送一次上游请求并记录真实交换；发送失败时记录请求侧事实后向上抛出。
	 * @param request - 适配器计划转出的真实上游请求
	 * @param options - 执行选项
	 * @returns 传输层结果
	 */
	private async _sendAndRecord(
		request: ProviderRequest,
		options: ProviderRequestExecutionOptions,
	): Promise<ProviderRequestExecutionResult> {
		let result: ProviderRequestExecutionResult;
		try {
			result = await executeProviderRequest(request, options);
		} catch (error) {
			this._recordUpstreamExchange(request);
			throw error;
		}
		this._recordUpstreamExchange(request, result);
		return result;
	}

	/**
	 * 为本次选号带出的待验证账号各发一个后台探针。
	 *
	 * 探针不进入请求的等待路径：真实请求已经选到可用账号，探针只决定那个冷却过的账号什么
	 * 时候能回到轮转。这里只负责并发闸门与登记，异常全部在 _runRecoveryProbe 里吞掉。
	 * @param execution - 本次真实请求的上下文；探针复用它的凭据、请求头与协议
	 * @param accounts - 本次候选账号，用于把选号结果里的 ID 还原成账号
	 * @param pending - select 排除的待验证账号 ID
	 * @param upstreamModel - 本次真实请求的上游模型
	 */
	private _launchRecoveryProbes(
		execution: ExecutionContext,
		accounts: readonly SubscriptionAccount[],
		pending: readonly string[] | undefined,
		upstreamModel: string,
	): void {
		if (pending === undefined || pending.length === 0) {
			return;
		}
		const { source } = execution.target;
		for (const accountId of pending) {
			const account = accounts.find((item) => item.id === accountId);
			if (account === undefined) {
				continue;
			}
			// 同一账号同时只允许一个探针：并发探测只会重复消耗上游额度，结论不会更快。
			if (!this._recoveryProbeGate.tryAcquire(source, accountId)) {
				continue;
			}
			const tracked: Promise<void> = this._runRecoveryProbe(execution, account, upstreamModel).finally(() => {
				this._recoveryProbeGate.release(source, accountId);
				this._recoveryProbes.delete(tracked);
			});
			this._recoveryProbes.add(tracked);
			// 探针是旁路：任何拒绝都不能变成未处理拒绝，也不能冒泡到真实请求。
			void tracked.catch(() => undefined);
		}
	}

	/**
	 * 发一个探针并把结论回写到调度器。
	 *
	 * 代价不同的错误要分开处理：构造阶段（凭据、协议、模型映射）失败说明探针自己有问题，
	 * 只能按未验证放行；发送阶段抛错（网络错误、超时）说明账号此刻连不上，按不健康冷却；
	 * 拿到响应则按状态码回写。混为一谈会让一次探针自己的 bug 把一个健康账号按住。
	 * @param execution - 真实请求上下文
	 * @param account - 待验证账号
	 * @param upstreamModel - 本次真实请求的上游模型
	 */
	private async _runRecoveryProbe(execution: ExecutionContext, account: SubscriptionAccount, upstreamModel: string): Promise<void> {
		const { source } = execution.target;
		try {
			// 图片、视频等操作的请求体不是对话形状，拿它派生探针只会得到一个上游不认识的请求。
			// 这类操作按「协议不支持」处理：放回轮转，不拿探针的 400 去惩罚账号。
			if (!RECOVERY_PROBE_OPERATIONS.has(execution.target.operation)) {
				this._failOpenRecoveryProbe(execution, account, new Error(`操作 ${execution.target.operation} 不支持恢复探针`));
				return;
			}
			const timeoutMs = this._recoveryProbeTimeoutMs();
			const probeBody = buildAccountRecoveryProbeBody(execution.context.body, execution.context.inbound);
			const probeExecution = this._probeExecution(execution, probeBody);
			let plan: SubscriptionUpstreamPlan;
			try {
				plan = await this._buildRecoveryProbePlan(probeExecution, account, upstreamModel);
			} catch (error) {
				this._failOpenRecoveryProbe(execution, account, error);
				return;
			}
			// 请求已经构造成功：后半程无论结论如何都不再算「构造失败」。
			this._scheduler.resetRecoveryProbeFailures(source, account.id);
			const first = await this._sendRecoveryProbe(plan, timeoutMs);
			if (first.kind === "error") {
				this._recordRecoveryProbeFailure(execution, account, upstreamModel, {
					status: 503,
					detail: `探针请求失败：${describeUnknownError(first.error)}`,
				});
				return;
			}
			const status = first.result.response.status;
			if (status < 400) {
				this._markRecoveryProbeHealthy(execution, account, upstreamModel);
				return;
			}
			const detail = describeUpstreamFailure(first.result.body);
			// 400 抱怨思考参数：探针摘掉了思考字段，遇到要求显式声明的上游就换个形状再试一次。
			if (status === 400 && detail !== undefined && isThinkingShapeRejection(detail)) {
				const retried = await this._retryRecoveryProbeWithThinking(
					probeExecution,
					account,
					upstreamModel,
					plan.protocol,
					timeoutMs,
				);
				if (retried) {
					this._markRecoveryProbeHealthy(execution, account, upstreamModel);
					return;
				}
				// 重试仍失败：说明这个账号吃不下的只是探针的请求形状，证据不足以判定账号不健康。
				this._failOpenRecoveryProbe(execution, account, new Error(`思考参数不合规：${detail}`));
				return;
			}
			this._recordRecoveryProbeFailure(execution, account, upstreamModel, {
				status: status,
				retryAfter: retryAfterMs(first.result.response.headers),
				body: first.result.body,
				detail: detail,
			});
		} catch (error) {
			// 探针是旁路：没预料到的异常只能记 warn，不能影响真实请求，也不能变成未处理拒绝。
			logger.warn("订阅账号恢复探针异常", {
				source: source,
				account: account.key,
				model: upstreamModel,
				error: describeUnknownError(error),
			});
		}
	}

	/**
	 * 构造探针专用的执行上下文：只替换请求体与流式标记，其余（协议、模型、请求头、会话键）
	 * 沿用真实请求，这样适配器看到的仍是一个合法请求。
	 * @param execution - 真实请求上下文
	 * @param body - 探针请求体
	 */
	private _probeExecution(execution: ExecutionContext, body: Record<string, unknown>): ExecutionContext {
		const context: SubscriptionRequestContext = { ...execution.context, body: body, rawBody: undefined, stream: false };
		return { target: execution.target, request: execution.request, context: context, adapter: execution.adapter };
	}

	/**
	 * 在独立的上游交换作用域里构造探针计划。
	 *
	 * `_buildPlan` 会写当前请求的上游身份；探针是后台旁路，不能让它的凭据指纹覆盖真实请求
	 * 正在记录的账号，所以用一个空作用域把它隔开。
	 * @param execution - 探针上下文
	 * @param account - 待验证账号
	 * @param upstreamModel - 上游模型
	 */
	private _buildRecoveryProbePlan(
		execution: ExecutionContext,
		account: SubscriptionAccount,
		upstreamModel: string,
	): Promise<SubscriptionUpstreamPlan> {
		return runWithUpstreamExchangeScope(() => this._buildPlan(execution, account, upstreamModel, undefined));
	}

	/**
	 * 发送探针；只区分「拿到响应」与「请求本身失败」，状态码交给调用方判定。
	 * @param plan - 上游请求计划
	 * @param timeoutMs - 探针超时
	 */
	private async _sendRecoveryProbe(plan: SubscriptionUpstreamPlan, timeoutMs: number): Promise<RecoveryProbeAttempt> {
		// 探针在独立作用域里发送/记录：它不能把自己的上游交换写进用户请求的通道，
		// 否则详情页会把后台探针的请求头当成真实请求展示。
		return runWithUpstreamExchangeScope(async (): Promise<RecoveryProbeAttempt> => {
			try {
				// 必须读 JSON 体：探针要区分 200 与「200 但返回失败信封」，也要拿到错误原文判断
				// 是不是思考形状被拒。
				const result = await this._sendAndRecord(this._planRequest(plan), { timeoutMs: timeoutMs, readJson: true });
				return { kind: "response", result: result };
			} catch (error) {
				return { kind: "error", error: error };
			}
		});
	}

	/**
	 * 思考形状被拒后换一次请求形状重试。
	 * @param execution - 首次探针上下文
	 * @param account - 待验证账号
	 * @param upstreamModel - 上游模型
	 * @param protocol - 上游实际协议；决定补哪种思考字段
	 * @param timeoutMs - 探针超时
	 * @returns 重试拿到 2xx 时 true；协议无法表达或重试仍失败时 false
	 */
	private async _retryRecoveryProbeWithThinking(
		execution: ExecutionContext,
		account: SubscriptionAccount,
		upstreamModel: string,
		protocol: SubscriptionWireProtocol,
		timeoutMs: number,
	): Promise<boolean> {
		const retryBody = withExplicitRecoveryProbeThinking(execution.context.body, protocol);
		if (retryBody === undefined) {
			return false;
		}
		let plan: SubscriptionUpstreamPlan;
		try {
			plan = await this._buildRecoveryProbePlan(this._probeExecution(execution, retryBody), account, upstreamModel);
		} catch {
			return false;
		}
		const retried = await this._sendRecoveryProbe(plan, timeoutMs);
		return retried.kind === "response" && retried.result.response.status < 400;
	}

	/**
	 * 探针通过：清冷却，让账号立刻回到轮转。
	 * @param execution - 真实请求上下文
	 * @param account - 待验证账号
	 * @param upstreamModel - 上游模型
	 */
	private _markRecoveryProbeHealthy(execution: ExecutionContext, account: SubscriptionAccount, upstreamModel: string): void {
		const { source } = execution.target;
		this._scheduler.markSuccess(source, account.id, upstreamModel);
		llmRecoveryProbesTotal.inc({ scope: "subscription", result: "healthy" });
		logger.info("订阅账号恢复探针通过，账号回到轮转", { source: source, account: account.key, model: upstreamModel });
	}

	/**
	 * 探针失败：按与真实请求相同的规则重新冷却。
	 *
	 * 额度耗尽（含套餐窗口用尽）走 markExhausted，按错误里的重置时间或默认分钟级冷却；其余
	 * 状态交给 markFailure 的既有退避。网络错误没有状态码，用 503 表达「上游此刻不可达」，
	 * 落到 10 秒的瞬时故障退避，避免把一个可能只是抖了一下的账号按太久。
	 * @param execution - 真实请求上下文
	 * @param account - 待验证账号
	 * @param upstreamModel - 上游模型
	 * @param failure - 状态码、Retry-After 与错误摘要
	 */
	private _recordRecoveryProbeFailure(
		execution: ExecutionContext,
		account: SubscriptionAccount,
		upstreamModel: string,
		failure: RecoveryProbeFailure,
	): void {
		const { source } = execution.target;
		if (isCreditExhaustion(failure.status, failure.body)) {
			const until = creditExhaustionResetAt(failure.body);
			this._scheduler.markExhausted(
				source,
				account.id,
				`额度耗尽${until === undefined ? "" : `（重置于 ${new Date(until).toISOString()}）`}`,
				until === undefined ? undefined : until - Date.now(),
			);
		} else {
			this._scheduler.markFailure(source, account.id, failure.status, failure.retryAfter, upstreamModel, failure.detail);
		}
		llmRecoveryProbesTotal.inc({ scope: "subscription", result: "unhealthy" });
		logger.warn("订阅账号恢复探针未通过，继续冷却", {
			source: source,
			account: account.key,
			model: upstreamModel,
			status: failure.status,
			...(failure.detail === undefined ? {} : { detail: failure.detail }),
		});
	}

	/**
	 * 探针构造失败：按「未验证」放行，并说明这不是账号的问题。
	 * @param execution - 真实请求上下文
	 * @param account - 待验证账号
	 * @param error - 构造失败原因
	 */
	private _failOpenRecoveryProbe(execution: ExecutionContext, account: SubscriptionAccount, error: unknown): void {
		const { source } = execution.target;
		const failures = this._scheduler.failOpenRecoveryProbe(source, account.id);
		llmRecoveryProbesTotal.inc({ scope: "subscription", result: "invalid" });
		logger.warn(
			failures >= DEFAULT_RECOVERY_PROBE_FAIL_OPEN_LIMIT
				? "订阅账号恢复探针构造失败，已放回轮转并暂停探测"
				: "订阅账号恢复探针构造失败，按未验证放行",
			{ source: source, account: account.key, failures: failures, error: describeUnknownError(error) },
		);
	}

	/**
	 * 解析单次探针超时。
	 *
	 * 0 在「待验证窗口」里表示关闭机制，但单次探针若按 0 毫秒调度会立即中止，反而把所有
	 * 探针都判成超时；因此这里把非正数回落到默认值。
	 */
	private _recoveryProbeTimeoutMs(): number {
		const configured = resolveProbeMs(process.env[RECOVERY_PROBE_TIMEOUT_MS_ENV], DEFAULT_RECOVERY_PROBE_TIMEOUT_MS);
		return configured > 0 ? configured : DEFAULT_RECOVERY_PROBE_TIMEOUT_MS;
	}

	/**
	 * 完成响应翻译并在适当时机触发结束钩子。
	 * @param dispatched - 传输层结果
	 * @param execution - 本次请求上下文
	 * @param plan - 上游计划
	 * @param startedAtMs - 请求开始时间
	 */
	private async _finalize(
		dispatched: ProviderRequestExecutionResult,
		execution: ExecutionContext,
		plan: SubscriptionUpstreamPlan,
		startedAtMs: number,
	): Promise<ProviderRequestExecutionResult> {
		try {
			const result = await this._finalizeInner(dispatched, execution, plan, startedAtMs);
			if (!this._streamResponses.has(result.response)) {
				void this._settlePlan(plan);
			}
			return result;
		} catch (error) {
			void this._settlePlan(plan);
			throw error;
		}
	}

	/**
	 * 真正完成响应翻译；结束钩子由外层 `_finalize` 统一收口。
	 * @param dispatched - 传输层结果
	 * @param execution - 本次请求上下文
	 * @param plan - 上游计划
	 * @param startedAtMs - 请求开始时间
	 */
	private async _finalizeInner(
		dispatched: ProviderRequestExecutionResult,
		execution: ExecutionContext,
		plan: SubscriptionUpstreamPlan,
		startedAtMs: number,
	): Promise<ProviderRequestExecutionResult> {
		const { context } = execution;
		let response = dispatched.response;
		let aggregatedBody: Record<string, unknown> | undefined;
		if (!response.ok) {
			return {
				response: response,
				body: dispatched.body,
				latencyMs: dispatched.latencyMs,
				startedAtMs: startedAtMs,
			};
		}
		if (plan.aggregateSse && !context.stream) {
			const parsedBody =
				dispatched.body && typeof dispatched.body === "object" && !Array.isArray(dispatched.body)
					? (dispatched.body as Record<string, unknown>)
					: undefined;
			aggregatedBody = parsedBody ?? (await aggregateUpstreamResponse(response));
			const headers = new Headers(response.headers);
			headers.set("content-type", "application/json");
			headers.delete("content-length");
			headers.delete("content-encoding");
			response = new Response(JSON.stringify(aggregatedBody), { status: response.status, headers: headers });
		}
		const sameProtocol = plan.protocol === context.inbound;
		const hooks = plan.dialect;
		const hasHooks =
			hooks?.unwrapResponse !== undefined ||
			hooks?.unwrapEvent !== undefined ||
			hooks?.patchResponse !== undefined ||
			hooks?.patchEvent !== undefined;
		if (sameProtocol && !hasHooks) {
			const preserved = aggregatedBody ?? dispatched.body;
			if (plan.toolNames === undefined || preserved === undefined) {
				return {
					response: response,
					body: preserved,
					latencyMs: dispatched.latencyMs,
					startedAtMs: startedAtMs,
				};
			}
			restoreToolNames(plan.toolNames, preserved);
			const headers = new Headers(response.headers);
			headers.set("content-type", "application/json");
			headers.delete("content-length");
			headers.delete("content-encoding");
			return {
				response: new Response(JSON.stringify(preserved), { status: response.status, headers: headers }),
				body: preserved,
				latencyMs: dispatched.latencyMs,
				startedAtMs: startedAtMs,
			};
		}
		// ChatGPT/Codex 的 SSE 响应可能不带 Content-Type，不能只按响应头判断；
		// 流式计划与调用方流式入口同时成立时按 SSE 处理，否则会把实时流当 JSON 读坏。
		const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
		const plannedStream = plan.stream && context.stream && !contentType.includes("application/json");
		if (response.body && (isSseResponse(response) || plannedStream)) {
			const wrapped = this._wrapStream(response, execution, plan);
			return {
				response: wrapped,
				body: undefined,
				latencyMs: dispatched.latencyMs,
				startedAtMs: startedAtMs,
			};
		}
		let resolvedBody: unknown = aggregatedBody ?? dispatched.body;
		if (resolvedBody === undefined && !response.bodyUsed) {
			try {
				resolvedBody = (await response.json()) as unknown;
			} catch {
				resolvedBody = undefined;
			}
		}
		const upstreamBody = asRecord(resolvedBody);
		if (!upstreamBody) {
			return {
				response: response,
				body: dispatched.body,
				latencyMs: dispatched.latencyMs,
				startedAtMs: startedAtMs,
			};
		}
		const unwrap = plan.dialect?.unwrapResponse;
		const transformedUpstream = unwrap === undefined ? upstreamBody : unwrap(context, upstreamBody);
		restoreToolNames(plan.toolNames, transformedUpstream);
		const translated =
			plan.protocol === context.inbound
				? transformedUpstream
				: translateResponse(context.inbound, plan.protocol, transformedUpstream, {
						model: context.model,
						upstreamModel: plan.model,
					});
		const patch = plan.dialect?.patchResponse;
		const finalBody = patch === undefined ? translated : patch(context, translated);
		const headers = new Headers(response.headers);
		headers.set("content-type", "application/json");
		headers.delete("content-length");
		headers.delete("content-encoding");
		return {
			response: new Response(JSON.stringify(finalBody), { status: response.status, headers: headers }),
			body: finalBody,
			latencyMs: dispatched.latencyMs,
			startedAtMs: startedAtMs,
		};
	}

	private _wrapStream(response: Response, execution: ExecutionContext, plan: SubscriptionUpstreamPlan): Response {
		const { context } = execution;
		const unwrapEvent = plan.dialect?.unwrapEvent;
		const patchEvent = plan.dialect?.patchEvent;
		const sameProtocol = plan.protocol === context.inbound;
		const translator = sameProtocol
			? undefined
			: createStreamTranslator(context.inbound, plan.protocol, {
					model: context.model,
					upstreamModel: plan.model,
					includeDone: true,
				});
		const source = response.body;
		if (!source) {
			this._streamResponses.add(response);
			void this._settlePlan(plan);
			return response;
		}
		let settled = false;
		const settle = (): void => {
			if (settled) {
				return;
			}
			settled = true;
			void this._settlePlan(plan);
		};
		const includeEventName = context.inbound !== "chat" && context.inbound !== "gemini";
		const stream = new ReadableStream<Uint8Array>({
			start: async (controller) => {
				const encoder = new TextEncoder();
				const emit = (event: ProtocolEvent): void => {
					const payload = asRecord(event.data);
					if (patchEvent !== undefined && payload) {
						const transformed = patchEvent(context, payload);
						if (transformed === null) {
							return;
						}
						const next: ProtocolEvent =
							event.event === undefined ? { data: transformed } : { event: event.event, data: transformed };
						controller.enqueue(encoder.encode(encodeSseEvent(next, includeEventName)));
						return;
					}
					controller.enqueue(encoder.encode(encodeSseEvent(event, includeEventName)));
				};
				try {
					for await (const rawEvent of readSseEvents(source)) {
						let event: ProtocolEvent = rawEvent;
						if (unwrapEvent !== undefined) {
							const payload = asRecord(event.data);
							if (payload) {
								const transformed = unwrapEvent(context, payload);
								if (transformed === null) {
									continue;
								}
								event = event.event === undefined ? { data: transformed } : { event: event.event, data: transformed };
							}
						}
						restoreToolNames(plan.toolNames, event.data);
						if (translator) {
							for (const translated of translator.push(event)) {
								emit(translated);
							}
						} else {
							emit(event);
						}
					}
					if (translator) {
						for (const translated of translator.flush()) {
							emit(translated);
						}
					}
					controller.close();
					settle();
				} catch (error) {
					if (!isClientAbortError(error)) {
						logger.warn("订阅流式转换失败", {
							source: context.source,
							model: context.model,
							error: error instanceof Error ? error.message : String(error),
						});
					}
					controller.error(error);
					settle();
				}
			},
			cancel: async () => {
				await source.cancel().catch(() => undefined);
				settle();
			},
		});
		const headers = new Headers(response.headers);
		headers.set("content-type", includeEventName ? "text/event-stream; charset=utf-8" : "text/event-stream");
		headers.set("cache-control", "no-cache");
		headers.delete("content-length");
		headers.delete("content-encoding");
		const wrapped = new Response(stream, { status: response.status, headers: headers });
		this._streamResponses.add(wrapped);
		return wrapped;
	}
}

/**
 * 把未知请求体归一化为记录；FormData/二进制请求返回空对象，由适配器读取原始 body。
 * @param body - 请求体
 */
/**
 * 聚合上游 SSE，返回最终 Responses 对象；上游直接返回 JSON 时原样解析。
 * @param response - 上游响应
 * @throws {ApiError} SSE 没有完成事件或携带失败事件时抛出
 */
async function aggregateUpstreamResponse(response: Response): Promise<Record<string, unknown>> {
	const contentType = response.headers.get("content-type") ?? "";
	if (contentType.includes("application/json")) {
		const parsed = (await response.json()) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return parsed as Record<string, unknown>;
		}
		throw ApiError.unavailable("订阅上游返回了非对象 JSON");
	}
	const raw = await response.text();
	let final: Record<string, unknown> | undefined;
	for (const block of raw.split(/\r?\n\r?\n/)) {
		for (const line of block.split(/\r?\n/)) {
			if (!line.startsWith("data:")) {
				continue;
			}
			const data = line.slice(5).trim();
			if (!data || data === "[DONE]") {
				continue;
			}
			let event: Record<string, unknown>;
			try {
				const parsed = JSON.parse(data) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					continue;
				}
				event = parsed as Record<string, unknown>;
			} catch {
				continue;
			}
			const type = typeof event["type"] === "string" ? event["type"] : "";
			if (type === "response.failed" || type === "error") {
				const detail = typeof event["message"] === "string" ? event["message"] : "上游流式响应失败";
				throw ApiError.unavailable(detail);
			}
			const responseObject = event["response"];
			if (responseObject && typeof responseObject === "object" && !Array.isArray(responseObject)) {
				final = responseObject as Record<string, unknown>;
			}
		}
	}
	if (!final) {
		throw ApiError.unavailable("订阅上游流式响应未产生完整结果");
	}
	return final;
}

/**
 * 递归替换请求体里的图片 data URL，避免上游日志写入大段 base64。
 * @param value - 请求体
 * @param depth - 递归深度
 */
function redactPlanBody(value: unknown, depth = 0): unknown {
	if (depth > 6) {
		return "[truncated]";
	}
	if (typeof value === "string") {
		return value.startsWith("data:image/") ? `[image data url ${value.length} chars]` : value;
	}
	if (Array.isArray(value)) {
		return value.map((item) => redactPlanBody(item, depth + 1));
	}
	if (value && typeof value === "object" && !(typeof FormData !== "undefined" && value instanceof FormData)) {
		const result: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			result[key] =
				key === "b64_json" && typeof item === "string" ? `[base64 ${item.length} chars]` : redactPlanBody(item, depth + 1);
		}
		return result;
	}
	return value;
}

function normalizeBody(body: unknown): Record<string, unknown> {
	if (body && typeof body === "object" && !Array.isArray(body) && !(typeof FormData !== "undefined" && body instanceof FormData)) {
		return body as Record<string, unknown>;
	}
	return {};
}

/**
 * 断言对象。
 * @param value - 待判定值
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 创建桥接实例。
 * @param dependencies - 依赖
 */
export function createSubscriptionBridge(dependencies: SubscriptionBridgeDependencies): SubscriptionBridge {
	return new SubscriptionBridge(dependencies);
}

/**
 * 供协议转换器复用的载荷判定。
 * @param payload - 事件载荷
 */
export function isObjectPayload(payload: ProtocolPayload): payload is Record<string, unknown> {
	return typeof payload === "object" && payload !== null && !Array.isArray(payload);
}
