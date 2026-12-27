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
import { isClientAbortError } from "../../core/http/ClientAbort";

import { redactConfiguredSecrets } from "../../core/api/redactConfiguredSecrets";
import { ApiError } from "../../core/api/ApiError";
import { classifyProviderStreamEvent } from "../../core/api/providerErrorPolicy";
import { providerErrorFromResolution } from "../../core/api/ProviderFailure";
import { classifyStreamChunk, RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE } from "../../core/stream/StreamSemantics";
import { clampUpstreamOutputLimit } from "./upstream/limits";
import { noteFallbackHttpFailure } from "../../observability/FallbackTiming";
import { currentRequestTrace } from "../../observability/RequestTrace";
import { llmOutputLimitClampedTotal, llmRecoveryProbesTotal } from "../../observability/MetricCatalog";
import { logger } from "../../core/utils/logger";
import type { ProviderRequest } from "../../types/provider";
import type { ProviderRequestExecutionOptions, ProviderRequestExecutionResult } from "../../router/ProviderRequestExecutionTypes";
import { executeProviderRequest } from "../../router/ProviderRequestExecutor";
import { recordUpstreamStreamError, recordUpstreamIdentity } from "../../router/UpstreamExchange";
import { createUpstreamLogContext as createRecordedUpstreamLogContext } from "../../router/UpstreamLogContext";
import { currentRequestAliasAllocation } from "../../router/RequestRoutingContext";
import { noteAppliedFeature } from "../../router/AppliedFeatures";
import { subscriptionAccountDisplayName } from "../accountEmail";
import type { SubscriptionFailureKind } from "../../shared/SubscriptionFailure";
import { classifyUpstreamFailure, creditExhaustionResetAt } from "./failure";
import { RecoveryPendingError } from "../../core/api/ProviderErrorPriority";
import { probeFailureStatus, hasRecoveryAlternative, isRecoveryProbe, runRecoveryProbe } from "../../router/RecoveryRoute";
import { recoveryProbeTimeoutMs, isThinkingShapeRejection } from "../../shared/RecoveryProbe";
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
import { stripAnthropicBillingHeaderFromMessagesBody } from "../../protocol/shared/anthropicBillingHeader";
import { isOfficialAnthropicUrl } from "../../shared/AnthropicDestination";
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
} from "./types";

import { BRIDGE_SCHEME } from "../../types/SubscriptionBridgeUrl";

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
 * 这次失败是否值得换下一个账号重试。
 *
 * 对话类操作一次尝试就是一次完整请求，失败后重试只会多打一次上游。图片、视频与语音
 * 不同：它们在上游会创建生成任务，上游故障或超时时任务可能已经开始甚至已经计费，
 * 换账号重发就是第二份账单。所以只有上游在开工之前就明确拒绝的语义（凭据、付费/
 * 额度、限流）才换号；模型权限被拒（换号通常无效）和请求错误不换号。
 * @param operation - 订阅操作
 * @param kind - 上游失败的语义类别
 */
function isAccountRetryable(operation: SubscriptionOperation, kind: SubscriptionFailureKind): boolean {
	if (kind === "upstream") {
		return !BILLABLE_GENERATION_OPERATIONS.has(operation);
	}
	return kind === "credential" || kind === "quota" || kind === "rate_limit";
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
	/** 上游失败的语义类别；账号卡片与冷却按它决定标签与处置，不再只看状态码。 */
	readonly kind: SubscriptionFailureKind;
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
 * 非官方 Messages 上游的订阅计划去掉 Claude Code 计费头。
 *
 * 这个落点拿的是 adapter 解析完账号与 base URL 后的最终 plan.url：官方 Anthropic
 * 原样保留；其它订阅源的 base_url 即使被覆盖也按真实目的地判。Claude 自己的
 * Cloaking 计费头已经由适配器按同一 final base URL 关掉，这里只兜底清掉转换后的块。
 * @param plan - 适配器刚构造好的计划
 */
function stripForeignSubscriptionMessagesBillingHeader(plan: SubscriptionUpstreamPlan): SubscriptionUpstreamPlan {
	if (plan.protocol !== "messages" || isOfficialAnthropicUrl(plan.url)) {
		return plan;
	}
	if (plan.body === null || typeof plan.body !== "object" || Array.isArray(plan.body)) {
		return plan;
	}
	const body = stripAnthropicBillingHeaderFromMessagesBody(plan.body as Record<string, unknown>);
	if (body === plan.body) {
		return plan;
	}
	return {
		...plan,
		body: body,
		...(plan.logBody === undefined ? {} : { logBody: redactPlanBody(body) }),
	};
}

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
	/** 适配器可以改写模型名。流内结论必须写回选号时的模型，并且不能覆盖期间的新失败。 */
	private readonly _planAccounts = new WeakMap<
		SubscriptionUpstreamPlan,
		{
			source: SubscriptionSource;
			accountId: string;
			model: string;
			conversation: boolean;
			isCurrent: () => boolean;
		}
	>();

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
	 * @param kind - 失败语义；成功响应时为空
	 * @param detail - 上游错误摘要
	 * @param model - 上游模型名
	 */
	private _trackLastError(
		accountId: string,
		status: number,
		kind: SubscriptionFailureKind | undefined,
		detail: string | undefined,
		model: string | undefined,
	): void {
		if (status < 400) {
			this._lastErrors.delete(accountId);
			return;
		}
		if (kind === undefined) {
			return;
		}
		this._lastErrors.set(accountId, {
			at: Date.now(),
			status: status,
			kind: kind,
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
				const decision = this._scheduler.selectForRequest(target.source, sessionKey, accounts, hasRecoveryAlternative, {
					exclude: excluded,
					model: upstreamModel,
					allocation: allocation,
				});
				// 账号池里全是待验证账号时，探测也必须发出，真实请求立即改走后备部署。
				if (!isRecoveryProbe()) {
					this._launchRecoveryProbes(executionContext, accounts, decision.pendingVerification, upstreamModel);
				}
				if (!decision.account) {
					throw new RecoveryPendingError(target.source, decision.reason);
				}
				selection = decision;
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
			// 上一轮（换号或刷新）的身份不能带进本轮；_buildPlan 拿到实际 credential 后
			// 会写入新的 identity。
			recordUpstreamIdentity(undefined);
			let plan = await this._buildPlan(executionContext, selection.account, upstreamModel, undefined);
			let dispatched = await this._dispatchPlan(plan, options);
			const initialStatus = dispatched.response.status;
			const initialFailureKind = initialStatus >= 400 ? classifyUpstreamFailure(adapter, initialStatus, dispatched.body) : undefined;
			// 供应商明确说这套凭据的访问被停用了：这是终态，刷新 token 不会让它恢复，换号重试
			// 也不会。所以必须在凭据刷新分支之前拦下来，否则会白刷一次 token、多打一次上游，
			// 而账号仍然留在调度池里。
			const suspension = initialStatus >= 400 ? adapter.suspendedReason?.(initialStatus, dispatched.body) : undefined;
			if (suspension !== undefined) {
				const suspendedStatus = initialStatus;
				const suspendedKind = initialFailureKind ?? classifyUpstreamFailure(adapter, suspendedStatus, dispatched.body);
				this._trackLastError(
					selection.account.id,
					suspendedStatus,
					suspendedKind,
					describeUpstreamFailure(dispatched.body),
					upstreamModel,
				);
				await disableSuspendedAccount(this._accounts, selection.account, suspension).catch(() => undefined);
				this._scheduler.markClassifiedFailure(target.source, selection.account.id, suspendedStatus, suspendedKind, {
					model: upstreamModel,
					detail: suspension,
				});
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
			// 只有上游明确表示「凭据无效/过期」才刷新凭据并在同账号重试。403 的语义是
			// 已认证但无权限：模型权益、地区、TOS 都不是刷新静态 API key 能解决的。
			if (initialFailureKind === "credential") {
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
			if (status < 400) {
				// 上游仍可能在 HTTP 200 正文或流内报告失败，成功由正文处理完毕的一侧确认。
				return this._finalize(dispatched, executionContext, plan, startedAtMs);
			}
			const failureKind = classifyUpstreamFailure(adapter, status, dispatched.body);
			const failureDetail = describeUpstreamFailure(dispatched.body);
			this._trackLastError(selection.account.id, status, failureKind, failureDetail, upstreamModel);
			const exhausted = failureKind === "quota";
			this._scheduler.forget(target.source, sessionKey);
			if (exhausted) {
				this._markExhausted(target.source, selection.account.id, dispatched.body, failureDetail);
			} else {
				this._scheduler.markClassifiedFailure(target.source, selection.account.id, status, failureKind, {
					retryAfterMs: retryAfterMs(dispatched.response.headers),
					model: upstreamModel,
					detail: failureDetail,
				});
				if (failureKind === "permission") {
					logger.warn("上游拒绝该账号访问此模型，按模型级冷却并交给 fallback 链换模型", {
						source: target.source,
						account: selection.account.key,
						model: upstreamModel,
					});
				}
				budgetUsed += 1;
			}
			if (exhausted || isAccountRetryable(target.operation, failureKind)) {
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
	 * 账号额度可以在请求期间独立更新。早先的在途成功不能抹掉新的额度快照或冷却。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 * @param model - 调度模型名
	 */
	private _captureAccountState(source: SubscriptionSource, accountId: string, model: string): () => boolean {
		const cooldownCurrent = this._scheduler.captureCooldown(source, accountId, model);
		const quota = this._quota?.state(source, accountId);
		return () => cooldownCurrent() && this._quota?.state(source, accountId) === quota;
	}

	/**
	 * HTTP、流内与探针观察到的额度耗尽共同约束账号。晚到的短退避不能覆盖更晚的重置时间。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 * @param body - 用于读取上游重置时间的错误体
	 * @param detail - 错误摘要
	 */
	private _markExhausted(source: SubscriptionSource, accountId: string, body: unknown, detail?: string): void {
		const reset = creditExhaustionResetAt(body);
		const known = this._quota?.state(source, accountId)?.exhaustedUntil;
		const until = known === undefined ? reset : Math.max(known, reset ?? known);
		this._scheduler.markExhausted(
			source,
			accountId,
			`额度耗尽${until === undefined ? "" : `（重置于 ${new Date(until).toISOString()}）`}`,
			until === undefined ? undefined : until - Date.now(),
		);
		this._quota?.markExhausted(source, accountId, until, detail ?? "额度耗尽");
		this._onStateChange?.(source, accountId);
	}

	private async _buildPlan(
		execution: ExecutionContext,
		account: SubscriptionAccount,
		upstreamModel: string,
		credentialOverride: string | undefined,
	): Promise<SubscriptionUpstreamPlan> {
		const { adapter, context } = execution;
		const isCurrent = this._captureAccountState(context.source, account.id, upstreamModel);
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
		const builtPlan = await adapter.build({
			...context,
			upstream: upstream,
			upstreamBody: upstreamBody,
			account: latest,
			credential: credential,
		});
		const plan = stripForeignSubscriptionMessagesBillingHeader(builtPlan);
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
					displayName: latest.displayName,
					email: latest.email,
					label: latest.label,
					accountKey: latest.key,
					provider: adapter.source,
					id: latest.id,
				}),
			});
		}
		const resolved = { ...plan, dialect: dialect };
		this._planAccounts.set(resolved, {
			source: context.source,
			accountId: account.id,
			model: upstreamModel,
			conversation: RECOVERY_PROBE_OPERATIONS.has(context.operation),
			isCurrent: isCurrent,
		});
		return resolved;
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
	 * 探针走独立作用域（见 `_launchRecoveryProbes`），所以它的记录不会落到这里。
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
		// 换号或刷新凭据时旧计划不会进入最终响应处理。只有成功的响应把收尾交给正文消费者。
		try {
			const result = await this._sendPlan(plan, options);
			if (!result.response.ok) {
				await this._settlePlan(plan);
			}
			return result;
		} catch (error) {
			if (error instanceof Error && error.message === RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE) {
				this._recordStreamFailure(plan, 503, error.message);
			}
			await this._settlePlan(plan);
			throw error;
		}
	}

	private async _sendPlan(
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
		const account = this._planAccounts.get(plan);
		const response = result.response;
		let body = asRecord(result.body);
		if (response.ok && account?.conversation && !body && response.body && !response.bodyUsed) {
			// 流式入口也可能直接收到 JSON 拒绝。保留原 Response 给直通消费者。
			if (plan.aggregateSse) {
				body = await aggregateUpstreamResponse(response, account.source);
			} else if (response.headers.get("content-type")?.toLowerCase().includes("json")) {
				body = asRecord(
					await response
						.clone()
						.json()
						.catch(() => undefined),
				);
			}
		}
		const replacement = await plan.dialect?.validateResponse?.(response, body);
		if (replacement) {
			if (!replacement.ok) {
				noteFallbackHttpFailure(replacement.status);
			}
			return { ...result, response: replacement, body: body ?? result.body };
		}
		if (!response.ok || !account?.conversation || !body) {
			return result;
		}
		const failureStatus = probeFailureStatus(account.source, body);
		if (failureStatus !== undefined) {
			noteFallbackHttpFailure(failureStatus);
		}
		if (!failureStatus && !plan.aggregateSse) {
			return result;
		}
		const headers = new Headers(response.headers);
		headers.set("content-type", "application/json");
		headers.delete("content-length");
		headers.delete("content-encoding");
		return {
			...result,
			body: body,
			response: new Response(JSON.stringify(body), {
				status: failureStatus ?? response.status,
				headers: headers,
			}),
		};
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
	 * 探针不进入请求的等待路径：真实请求继续走可用账号或后备部署，探针只决定那个冷却过的账号什么
	 * 时候能回到轮转。这里只负责并发闸门与登记，异常全部在 _runRecoveryProbe 里吞掉。
	 * @param execution - 本次真实请求的上下文；探针只复用入口协议、模型和账号适配器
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
			const isCurrent = this._captureAccountState(source, accountId, upstreamModel);
			// 订阅探测直接使用适配器，不能把上游交换、能力记录和耗时记到触发探测的请求上。
			const probe = () => this._probeWithDeadline(execution, account, upstreamModel, isCurrent);
			const tracked: Promise<void> = runRecoveryProbe(probe).finally(() => {
				this._recoveryProbeGate.release(source, accountId);
				this._recoveryProbes.delete(tracked);
			});
			this._recoveryProbes.add(tracked);
			// 探针是旁路：任何拒绝都不能变成未处理拒绝，也不能冒泡到真实请求。
			void tracked.catch(() => undefined);
		}
	}

	/**
	 * 超时覆盖凭据刷新、构造、读取响应和收尾。适配器即使忽略取消，迟到的结果也不能改变账号状态。
	 * @param execution - 当前请求上下文
	 * @param account - 探测账号
	 * @param model - 调度使用的模型
	 * @param isCurrent - 冷却记录仍属于本轮
	 */
	private async _probeWithDeadline(
		execution: ExecutionContext,
		account: SubscriptionAccount,
		model: string,
		isCurrent: () => boolean,
	): Promise<void> {
		const controller = new AbortController();
		const { signal } = controller;
		const timeout = setTimeout(() => controller.abort(), recoveryProbeTimeoutMs());
		const expired = new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		try {
			await Promise.race([expired, this._runRecoveryProbe(execution, account, model, () => !signal.aborted && isCurrent(), signal)]);
			if (signal.aborted && isCurrent()) {
				this._recordRecoveryProbeFailure(execution, account, model, { status: 503, detail: "订阅账号恢复探测超时" });
			}
		} finally {
			clearTimeout(timeout);
		}
	}

	/**
	 * 仅当前轮探测的 2xx 可以恢复账号。构造失败延后再测，真正的上游失败按语义写冷却。
	 * @param execution - 真实请求上下文
	 * @param account - 待验证账号
	 * @param upstreamModel - 本次真实请求的上游模型
	 * @param isCurrent - 探测期间冷却状态是否仍然属于本轮
	 * @param signal - 探测的独立截止信号
	 */
	private async _runRecoveryProbe(
		execution: ExecutionContext,
		account: SubscriptionAccount,
		upstreamModel: string,
		isCurrent: () => boolean,
		signal: AbortSignal,
	): Promise<void> {
		try {
			if (!RECOVERY_PROBE_OPERATIONS.has(execution.target.operation)) {
				throw new Error(`操作 ${execution.target.operation} 不支持恢复探针`);
			}
			const body = buildAccountRecoveryProbeBody(execution.context.body, execution.context.inbound);
			const probe = this._probeExecution(execution, body, signal);
			const plan = await this._buildPlan(probe, account, upstreamModel, undefined);
			let attempt = await this._sendRecoveryProbe(plan, signal);
			if (!isCurrent()) {
				return;
			}
			if (
				attempt.kind === "response" &&
				attempt.result.response.status === 400 &&
				isThinkingShapeRejection(describeUpstreamFailure(attempt.result.body) ?? "")
			) {
				const retry = withExplicitRecoveryProbeThinking(body, plan.protocol);
				if (retry) {
					const retryPlan = await this._buildPlan(this._probeExecution(probe, retry, signal), account, upstreamModel, undefined);
					attempt = await this._sendRecoveryProbe(retryPlan, signal);
					if (!isCurrent()) {
						return;
					}
				}
			}
			if (attempt.kind === "error") {
				this._recordRecoveryProbeFailure(execution, account, upstreamModel, {
					status: 503,
					detail: `探针请求失败：${describeUnknownError(attempt.error)}`,
				});
			} else {
				const status = attempt.result.response.status;
				if (attempt.result.response.ok && asRecord(attempt.result.body)) {
					this._markRecoveryProbeHealthy(execution, account, upstreamModel);
					return;
				}
				this._recordRecoveryProbeFailure(execution, account, upstreamModel, {
					status: attempt.result.response.ok ? 502 : status,
					retryAfter: retryAfterMs(attempt.result.response.headers),
					body: attempt.result.body,
					detail: describeUpstreamFailure(attempt.result.body),
				});
			}
		} catch (error) {
			if (!isCurrent()) {
				return;
			}
			const { source } = execution.target;
			this._scheduler.deferRecoveryProbe(source, account.id, upstreamModel);
			llmRecoveryProbesTotal.inc({ scope: "subscription", result: "invalid" });
			logger.warn("订阅账号恢复探针构造失败，稍后重新验证", {
				source: source,
				account: account.key,
				model: upstreamModel,
				error: describeUnknownError(error),
			});
		}
	}

	/**
	 * 复用入口协议和模型。探针不能继承真实会话、请求头或调用方的取消信号。
	 * @param execution - 真实请求上下文
	 * @param body - 探针请求体
	 * @param signal - 探测的独立截止信号
	 */
	private _probeExecution(execution: ExecutionContext, body: Record<string, unknown>, signal: AbortSignal): ExecutionContext {
		const context: SubscriptionRequestContext = {
			...execution.context,
			body: body,
			rawBody: undefined,
			stream: false,
			signal: signal,
			sessionKey: "recovery-probe",
			headers: {},
		};
		return { target: execution.target, request: execution.request, context: context, adapter: execution.adapter };
	}

	/**
	 * 发送探针；只区分「拿到响应」与「请求本身失败」，状态码交给调用方判定。
	 * @param plan - 上游请求计划
	 * @param signal - 贯穿构造与读取响应的超时信号
	 */
	private async _sendRecoveryProbe(plan: SubscriptionUpstreamPlan, signal: AbortSignal): Promise<RecoveryProbeAttempt> {
		try {
			signal.throwIfAborted();
			// 恢复探测复用真实计划的压缩协商和流式聚合。部分订阅即便关闭 stream 仍然只提供 SSE。
			const result = await this._sendPlan(plan, { signal: signal, readJson: true });
			return { kind: "response", result: result };
		} catch (error) {
			return { kind: "error", error: error };
		} finally {
			await this._settlePlan(plan);
		}
	}

	/**
	 * 探针通过：清冷却，让账号立刻回到轮转。
	 * @param execution - 真实请求上下文
	 * @param account - 待验证账号
	 * @param upstreamModel - 上游模型
	 */
	private _markRecoveryProbeHealthy(execution: ExecutionContext, account: SubscriptionAccount, upstreamModel: string): void {
		const { source } = execution.target;
		this._lastErrors.delete(account.id);
		this._scheduler.markSuccess(source, account.id, upstreamModel);
		if (this._quota?.markAvailable(source, account.id)) {
			this._onStateChange?.(source, account.id);
		}
		llmRecoveryProbesTotal.inc({ scope: "subscription", result: "healthy" });
		logger.info("订阅账号恢复探针通过，账号回到轮转", { source: source, account: account.key, model: upstreamModel });
	}

	/**
	 * 探针失败：按与真实请求相同的语义分类重新冷却。
	 *
	 * 额度耗尽（含套餐窗口用尽）走 markExhausted，按错误里的重置时间或默认分钟级冷却；其余
	 * 失败按 classifyUpstreamFailure 的类别与冷却粒度处理。网络错误没有错误体，用 503 表达
	 * 「上游此刻不可达」，落到 10 秒的瞬时故障退避，避免把一个可能只是抖了一下的账号按太久。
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
		const failureKind = classifyUpstreamFailure(execution.adapter, failure.status, failure.body);
		if (failureKind === "request") {
			// 短请求不合法不能证明账号可用，也没有理由用它更新真实失败历史。
			this._scheduler.deferRecoveryProbe(source, account.id, upstreamModel);
		} else if (failureKind === "quota") {
			this._markExhausted(source, account.id, failure.body, failure.detail);
		} else {
			this._scheduler.markClassifiedFailure(source, account.id, failure.status, failureKind, {
				retryAfterMs: failure.retryAfter && failure.retryAfter > 0 ? failure.retryAfter : undefined,
				model: upstreamModel,
				detail: failure.detail,
			});
		}
		llmRecoveryProbesTotal.inc({ scope: "subscription", result: "unhealthy" });
		logger.warn("订阅账号恢复探针未通过，稍后重新验证", {
			source: source,
			account: account.key,
			model: upstreamModel,
			status: failure.status,
			...(failure.detail === undefined ? {} : { detail: failure.detail }),
		});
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
				if (result.response.ok) {
					this._confirmAccountSuccess(plan);
				}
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
		const response = dispatched.response;
		if (!response.ok) {
			return {
				response: response,
				body: dispatched.body,
				latencyMs: dispatched.latencyMs,
				startedAtMs: startedAtMs,
			};
		}
		const sameProtocol = plan.protocol === context.inbound;
		const hooks = plan.dialect;
		const hasHooks =
			hooks?.unwrapResponse !== undefined ||
			hooks?.unwrapEvent !== undefined ||
			hooks?.patchResponse !== undefined ||
			hooks?.patchEvent !== undefined;
		// 同协议流也需要观察上游错误；仅收到 HTTP 200 不能清掉账号冷却。
		const observeStream = plan.stream && context.stream && RECOVERY_PROBE_OPERATIONS.has(context.operation);
		if (sameProtocol && !hasHooks && !observeStream) {
			const preserved = dispatched.body;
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
		let resolvedBody: unknown = dispatched.body;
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
						requestBody: context.body,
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
		// Responses 上游必须用终态事件闭合流；读到 EOF 还没见到就说明响应被截断，
		// 不能当成正常结束（生产请求 0c854768：HTTP 200 只有包络事件就结束）。
		let sawResponsesTerminal = plan.protocol !== "responses";
		const sameProtocol = plan.protocol === context.inbound;
		const translator = sameProtocol
			? undefined
			: createStreamTranslator(context.inbound, plan.protocol, {
					model: context.model,
					upstreamModel: plan.model,
					requestBody: context.body,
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
		// readSseEvents 持有源流的 reader；直接调用 source.cancel 会因锁定而失败。
		// 通过管道传递取消，避免下游切换候选后仍让旧连接与账号队列占位。
		const input = new AbortController();
		const events = source.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: input.signal });
		const timing = context.inbound === "messages" ? currentRequestTrace()?.messagesStream : undefined;
		const includeEventName = context.inbound !== "chat" && context.inbound !== "gemini";
		const stream = new ReadableStream<Uint8Array>({
			start: async (controller) => {
				const encoder = new TextEncoder();
				const writeEvent = (event: ProtocolEvent): void => {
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
					// 无协议变换时只检查错误，不重编码事件，避免丢失注释心跳、id、retry 和原始行尾。
					const passthrough =
						sameProtocol && !unwrapEvent && !patchEvent && !plan.toolNames
							? (frame: string) => controller.enqueue(encoder.encode(frame))
							: undefined;
					for await (const rawEvent of readSseEvents(events, timing?.onRead, passthrough)) {
						timing?.source(rawEvent.data);
						// 先于方言拆包与协议翻译识别上游错误。翻译器会把供应商 code 改写成
						// OpenAI/Anthropic 的语义字段；DevEco 的数值 429、OpenCode 的
						// model_rejected_request 等如果晚一步被看到，Router 就只剩裸 Error。
						const rawPayload = asRecord(rawEvent.data);
						const providerFailure =
							rawPayload === undefined ? undefined : classifyProviderStreamEvent(context.source, rawPayload);
						if (providerFailure !== undefined && rawPayload !== undefined) {
							recordUpstreamStreamError(rawPayload);
							const message = redactConfiguredSecrets(providerFailure.message ?? "上游流式响应失败", plan.headers);
							const requestError = ["content_policy", "invalid_request", "context_window"].includes(providerFailure.kind);
							this._recordStreamFailure(plan, requestError ? 400 : providerFailure.status, message, rawPayload);
							throw providerErrorFromResolution(providerFailure, message, { upstreamStatus: 200, stage: "stream" });
						}
						if (!sawResponsesTerminal && rawPayload !== undefined && classifyStreamChunk(rawPayload).terminal) {
							sawResponsesTerminal = true;
						}
						if (passthrough) {
							continue;
						}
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
								writeEvent(translated);
							}
						} else {
							writeEvent(event);
						}
					}
					if (input.signal.aborted) {
						return;
					}
					if (!sawResponsesTerminal) {
						this._recordStreamFailure(plan, 503, RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE);
						throw ApiError.unavailable(RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE);
					}
					if (translator) {
						for (const translated of translator.flush()) {
							writeEvent(translated);
						}
					}
					controller.close();
					this._confirmAccountSuccess(plan);
					settle();
				} catch (error) {
					if (input.signal.aborted) {
						return;
					}
					input.abort();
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
			cancel: () => {
				input.abort();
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

	/**
	 * 正文完整交付后才恢复账号，取消或流中错误不触发。
	 * @param plan - 实际执行的上游计划
	 */
	private _confirmAccountSuccess(plan: SubscriptionUpstreamPlan): void {
		const account = this._planAccounts.get(plan);
		if (!account?.isCurrent()) {
			return;
		}
		const { source, accountId, model } = account;
		this._lastErrors.delete(accountId);
		this._scheduler.markSuccess(source, accountId, model);
		if (this._quota?.markAvailable(source, accountId)) {
			this._onStateChange?.(source, accountId);
		}
	}

	/**
	 * 已收到 HTTP 200 的流仍可能被上游拒绝或截断。按选号时的模型记录账号失败。
	 * @param plan - 实际执行的上游计划
	 * @param status - 等价 HTTP 状态
	 * @param detail - 脱敏后的错误摘要
	 * @param body - 供分类使用的原始事件
	 */
	private _recordStreamFailure(plan: SubscriptionUpstreamPlan, status: number | undefined, detail: string, body?: unknown): void {
		// 只有 response.failed 而没有状态或错误类别，能确认本轮失败，却不足以冷却整个账号的后续请求。
		const account = this._planAccounts.get(plan);
		if (!account || status === undefined) {
			return;
		}
		const { source, accountId, model } = account;
		const kind = classifyUpstreamFailure(this._providers.get(source), status, body);
		this._trackLastError(accountId, status, kind, detail, model);
		if (kind === "quota") {
			this._markExhausted(source, accountId, body, detail);
		} else {
			this._scheduler.markClassifiedFailure(source, accountId, status, kind, { model: model, detail: detail });
		}
	}
}

/**
 * 聚合上游 SSE，返回最终 Responses 对象；上游直接返回 JSON 时原样解析。
 * @param response - 上游响应
 * @param source - 错误信封所用的提供方
 * @throws {ApiError} SSE 缺少终态事件时抛出
 */
async function aggregateUpstreamResponse(response: Response, source: SubscriptionSource): Promise<Record<string, unknown>> {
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
			if (probeFailureStatus(source, event) !== undefined) {
				return event;
			}
			if (type !== "response.completed" && type !== "response.incomplete") {
				continue;
			}
			const responseObject = event["response"];
			if (responseObject && typeof responseObject === "object" && !Array.isArray(responseObject)) {
				final = responseObject as Record<string, unknown>;
			}
		}
	}
	if (!final) {
		throw ApiError.unavailable(RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE);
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
