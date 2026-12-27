/** Messages 协议只负责构造单次请求和映射错误。同组重选、换组和并发名额由请求调度器管理。 */
import { executeFallback } from "../router/FallbackExecution";
import { hostedProvider } from "../subscriptions/SubscriptionProviders";
import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";
import { ForwardedAnthropicStreamError } from "./anthropic/nativeStream";
import { ApiError, type NoDeploymentsErrorInfo } from "../core/api/ApiError";
import { createModuleLogger } from "../core/utils/logger";
import { APIConnectionError } from "../core/api/RouterErrors";
import { buildInvalidModelError, formatInvalidModelMessage } from "../router/RouterExecution";
import { retryAfterSeconds } from "../core/http/RetryAfter";
import { endpointFallbackPlan } from "../router/FallbackPlanCursor";
import { RecoveryPendingError, providerErrorStatus } from "../core/api/ProviderErrorPriority";
import { carryProviderFailure, providerFailureOf } from "../core/api/ProviderFailure";
import type { RecoveryRoute } from "../router/RecoveryRoute";
import type { FallbackPlanEntry } from "../router/FallbackHandler";
import { getDeploymentKey } from "../router/RouterModelGroupCache";
import {
	copyModelResolutionChain,
	copyRoutingTrace,
	createModelResolutionTraceCollector,
	type ModelGroupResolution,
	type ModelResolutionChainEntry,
	type ModelResolutionTraceCollector,
	type RoutingTraceEntry,
} from "../router/ModelResolutionTrace";
import type { Deployment } from "../types/router";
import type { ProviderConfig } from "../types/provider";
import { attachUpstreamLogContext, getUpstreamLogContext } from "../router/UpstreamLogContext";

const logger = createModuleLogger("AnthropicDispatch");

/**
 * PY route_llm_request 中 /v1/messages 的 route_type（未入 ROUTE_ENDPOINT_MAPPING，
 * 按原名使用），用于未知模型 400 消息。
 */
const ANTHROPIC_MESSAGES_ROUTE_NAME = "anthropic_messages";

/**
 * Provider 上游 HTTP 错误（非 2xx）。冷却与下游错误分类直接读取 status。
 */
export class ProviderUpstreamError extends Error {
	override readonly name = "ProviderUpstreamError";
	readonly retryAfterSeconds?: number;

	constructor(
		/** 上游 HTTP 状态码 */
		readonly status: number,
		message: string,
		headers?: Headers,
	) {
		super(message);
		if (headers) {
			this.retryAfterSeconds = retryAfterSeconds(headers);
		}
	}
}

/** 单次上游直连尝试所需的一切（URL / headers / deployment / 上游 model 名） */
export interface UpstreamAttempt {
	/** 订阅选号时判断是否还有可用后备。 */
	readonly hasRecoveryAlternative?: () => boolean;
	/** 等待并发名额后重新确认部署的恢复状态。 */
	readonly canDispatch?: () => boolean;
	/** 上游完整 URL（provider.transformRequest 产出，含 deployment.api_base 覆盖） */
	readonly upstreamUrl: string;
	/** 上游请求头（含鉴权） */
	readonly upstreamHeaders: Record<string, string>;
	/** 本次选中的 deployment（用于冷却登记） */
	readonly deployment: Deployment;
	/** deployment 稳定 key（model_info.id ?? model_name），用于已尝试去重 */
	readonly deploymentKey: string;
	/** 剥离 provider 前缀后的上游 model 名（写入转发 body.model） */
	readonly upstreamModel: string;
	/** 本次尝试实际使用的 Provider；请求改写按它的能力标记决定是否生效。 */
	readonly provider: ProviderConfig;
	/**
	 * 该出口实际说哪种线协议。
	 *
	 * `messages` 表示上游原生接受 Anthropic Messages（含订阅桥与声明了
	 * supported_endpoints=/v1/messages 的 OpenAI 兼容出口）；`chat` 表示上游只有
	 * OpenAI Chat Completions，端点必须先用协议层翻译请求、再翻译响应。
	 */
	readonly messagesProtocol: "messages" | "chat";
}

/**
 * executeWithFallbackChain 依赖的 Router 能力子集。
 * 与 Router 类的同名方法结构兼容，测试可用 mock 注入。
 */
export interface FallbackRouterFacade {
	/** 选取一个可用 deployment（内部已解析 model_group_alias 并排除冷却中的实例） */
	trackActiveRequest?(deploymentKey: string, delta: number): void;
	/** 按部署并发上限取得名额（满额时 FIFO 等待）；旧测试替身缺省时退回同步计数。 */
	acquireActiveRequestSlot?(deployment: Deployment): Promise<() => void>;
	/**
	 *
	 */
	getAvailableDeployment(
		model: string,
		messages?: undefined,
		params?: undefined,
		route?: RecoveryRoute,
	): { deployment: Deployment; provider: ProviderConfig; canDispatch?: () => boolean; hasRecoveryAlternative?: () => boolean } | null;
	/** 解析逻辑模型并返回完整 alias 路径。 */
	resolveModelGroupWithTrace?(model: string): ModelGroupResolution;
	/** 取该 model 自身 fallback 链上第 fallbackDepth 跳的 model 名，链耗尽返回 null（调用方恒传 0 取链首） */
	getNextFallback(model: string, fallbackDepth: number): string | null;
	/** 结构化 fallback 解析，保留 fallback 配置中的 alias 输入。 */
	getNextFallbackWithTrace?(model: string, fallbackDepth: number): ModelGroupResolution | null;
	/** 展开整棵 fallback 树后的候选顺序；缺省时退回链式接口（旧调用方/测试替身）。 */
	getFallbackPlan?(model: string, limit: number): FallbackPlanEntry[];
	/** 换候选时作废本会话的别名目标亲和（实现方缺省时忽略）。 */
	forgetSessionAliasAffinity?(): void;
	/** 单 deployment 调用成功登记（重置连续失败计数） */
	recordDeploymentSuccess(deployment: Deployment): void;
	/** 单 deployment 调用失败登记（buildCooldownDecision 判定后按决策冷却） */
	recordDeploymentFailure(deployment: Deployment, error: Error): void;
	/** 判断模型是否已知（忽略冷却状态）：未知 → 400，已知但全部署冷却 → 429 */
	hasModel(model: string): boolean;
	/** 模型组冷却上下文（构造 Python 风格 no-deployments 错误用） */
	getNoAvailableDeploymentInfo(model: string): NoDeploymentsErrorInfo;
	/** fallback 链最大跳数上限（max_fallbacks 配置，防环型配置死循环） */
	readonly maxFallbacks: number;
}

/**
 * 剥离 provider 前缀（"anthropic/glm-4.7" → "glm-4.7"）。
 * 与 AnthropicProvider._stripProviderPrefix 行为一致：无条件剥离首个 "/" 前段。
 * @param model - deployment.litellm_params.model
 */
export function stripProviderPrefix(model: string): string {
	const slashIndex = model.indexOf("/");
	if (slashIndex !== -1) {
		return model.slice(slashIndex + 1);
	}
	return model;
}

/**
 * 选取 model 的一个可用 deployment 并构造上游直连参数。
 * @param router - Router 能力子集
 * @param model - 路由 model 名（websearch override 之后）
 * @param requestApiKey - 客户端请求透传的 api_key（兜底）
 * @param requestAnthropicVersion - 客户端请求透传的 anthropic-version
 * @param route - 当前请求剩余计划及已尝试的部署
 * @returns 上游尝试参数；无可用 deployment 时返回 null
 */
export function buildUpstreamAttempt(
	router: FallbackRouterFacade,
	model: string,
	requestApiKey?: string,
	requestAnthropicVersion?: string,
	route?: RecoveryRoute,
): UpstreamAttempt | null {
	const candidate = route ? router.getAvailableDeployment(model, undefined, undefined, route) : router.getAvailableDeployment(model);
	if (!candidate) {
		return null;
	}
	const { deployment, provider } = candidate;
	// deployment.litellm_params.api_key 优先，requestApiKey 兜底（用户请求头透传）
	const apiKey = (deployment.litellm_params.api_key as string | undefined) ?? requestApiKey ?? process.env["ANTHROPIC_API_KEY"] ?? "";
	const anthropicVersion = requestAnthropicVersion ?? "2023-06-01";
	const deploymentModel = deployment.litellm_params.model ?? model;
	// 原生支持 Anthropic Messages 的 provider（如 DeepSeek）使用自己的协议出口；
	// 其余 provider 沿用 transformRequest 构造 URL/headers。
	const requestParams = {
		...deployment.litellm_params,
		api_key: apiKey,
		anthropic_version: anthropicVersion,
	};
	const providerReq =
		provider.transformAnthropicRequest?.(deploymentModel, requestParams) ??
		provider.transformRequest(deploymentModel, [], requestParams);
	// URL 是两条出口唯一的共同事实源：原生 Messages（含订阅桥）的最后一段是 /messages，
	// 其余（OpenAI 兼容、Gemini 等）由 transformRequest 返回各自 Chat 协议的地址。
	const messagesProtocol = isAnthropicMessagesUrl(providerReq.url) ? "messages" : "chat";
	return {
		upstreamUrl: providerReq.url,
		hasRecoveryAlternative: candidate.hasRecoveryAlternative,
		canDispatch: candidate.canDispatch,
		upstreamHeaders: providerReq.headers,
		deployment: deployment,
		deploymentKey: getDeploymentKey(deployment),
		provider: provider,
		messagesProtocol: messagesProtocol,
		upstreamModel:
			hostedProvider(deployment.litellm_params) &&
			providerReq.body &&
			typeof providerReq.body === "object" &&
			"model" in providerReq.body &&
			typeof providerReq.body.model === "string"
				? providerReq.body.model
				: stripProviderPrefix(deploymentModel),
	};
}

/**
 * 判断 provider 生成的 URL 是否指向原生 Anthropic Messages 出口。
 *
 * 订阅桥用自定义 scheme（`litellm-subscription://<source>/messages`），普通上游是
 * `.../v1/messages`；URL 解析失败时退回路径片段判断，不因不透明地址误判成原生出口。
 * @param url - provider 生成的 URL
 */
function isAnthropicMessagesUrl(url: string): boolean {
	try {
		return new URL(url).pathname.replace(/\/+$/, "").endsWith("/messages");
	} catch {
		return /\/messages(?:[?#]|$)/.test(url);
	}
}

/**
 * 构造 /v1/messages 家族端点的未知模型 400。
 * PY 实测：anthropic_messages 端点把 ProxyModelNotFoundError（HTTPException）以
 * str() 包装进 ProxyException.message，故 message 带 "400: " 前缀。
 * @param model - 客户端请求的模型名
 */
function buildAnthropicInvalidModelError(model: string): ApiError {
	return buildInvalidModelError(`400: ${formatInvalidModelMessage(ANTHROPIC_MESSAGES_ROUTE_NAME, model)}`);
}

/**
 * buildUpstreamAttempt 的抛出变体：无可用 deployment 时按模型存在性抛错——
 * 模型不存在抛 400（PY ProxyModelNotFoundError），模型存在但全部署冷却抛
 * ApiError.noDeploymentsAvailable（HTTP 429，Python 风格错误体）。
 * 供 count_tokens / files / batches 等单次转发端点使用。
 * @param router - Router 能力子集
 * @param model - 路由 model 名
 * @param requestApiKey - 客户端请求透传的 api_key（兜底）
 * @param requestAnthropicVersion - 客户端请求透传的 anthropic-version
 * @throws {ApiError} 模型不存在（HTTP 400）或无可用 deployment（HTTP 429）
 */
export function requireUpstreamAttempt(
	router: FallbackRouterFacade,
	model: string,
	requestApiKey?: string,
	requestAnthropicVersion?: string,
): UpstreamAttempt {
	const attempt = buildUpstreamAttempt(router, model, requestApiKey, requestAnthropicVersion);
	if (!attempt) {
		if (!router.hasModel(model)) {
			throw buildAnthropicInvalidModelError(model);
		}
		throw ApiError.noDeploymentsAvailable(model, router.getNoAvailableDeploymentInfo(model));
	}
	return attempt;
}

/**
 * 把 execute 抛出的异常归一为可进入 fallback 循环的错误。
 *
 * - `ProviderUpstreamError` 原样保留（上游 HTTP 非 2xx）。
 * - `ApiError` 是订阅桥在进程内抛出的上游状态错误（如「所有订阅账号冷却中」的 429），
 *   不是网络故障：包装成 `ProviderUpstreamError` 保留其状态码，链耗尽时调用方看到
 *   真实的 429/503 而不是笼统的 500，冷却决策也能从消息里的状态码按 RateLimit 语义判定。
 *   生产回归：commandcode 账号全部冷却时 /v1/messages 客户端收到 500 internal_server_error，
 *   日志与客户端都无法区分「稍后重试」与「服务端 bug」。
 * - `ForwardedAnthropicStreamError` 是上游 HTTP 200 后流内 error 事件的语义失败，
 *   原样保留才会让冷却按它自己的类别判定；包成连接错误会被 Timeout 豁免绕过冷却。
 * - 其余异常（fetch 网络错误 / 响应解析失败）包装为 `APIConnectionError`。它在冷却判定中
 *   豁免（对齐 PY：连接错误触发 fallback 但不计冷却），且错误类别归 TimeoutError。
 * @param err - execute 抛出的原始异常
 */
function normalizeProviderFailure(err: unknown): Error {
	if (err instanceof ProviderUpstreamError || err instanceof RecoveryPendingError) {
		return err;
	}
	if (err instanceof ApiError) {
		return carryProviderFailure(new ProviderUpstreamError(err.statusCode, err.message), err);
	}
	if (err instanceof ForwardedAnthropicStreamError) {
		return err;
	}
	const structured = providerFailureOf(err);
	if (structured?.status !== undefined) {
		return carryProviderFailure(new ProviderUpstreamError(structured.status, err instanceof Error ? err.message : String(err)), err);
	}
	const message = err instanceof Error ? err.message : String(err);
	return new APIConnectionError(message);
}

/** Anthropic 上游 fallback 执行过程中回写的统计与共享轨迹。 */
export interface FallbackExecutionStats {
	/** 已进入的 fallback 深度。 */
	fallbackDepth: number;
	/** 原始请求模型及实际 fallback 模型。 */
	fallbackModels?: string[];
	/** 已展开的 alias 解析链快照。 */
	modelResolutionChain?: ModelResolutionChainEntry[];
	/** 跨模型 fallback 的逐跳原因与错误。 */
	routingTrace?: RoutingTraceEntry[];
	/** 请求级共享 alias 解析轨迹。 */
	modelResolutionTrace?: ModelResolutionTraceCollector;
}

/**
 * Messages 每个部署仅直连一次，允许在未提交答案时改用同组其他部署。
 * @template T - execute 的返回类型
 * @param router - Router 能力子集
 * @param model - 路由 model 名（fallback 链查表与 no-deployments 错误均以此为准）
 * @param requestApiKey - 客户端请求透传的 api_key（兜底）
 * @param requestAnthropicVersion - 客户端请求透传的 anthropic-version
 * @param execute - 对单个 deployment 执行上游调用；provider 失败必须抛
 * ProviderUpstreamError，其余异常按连接错误处理（均可 fallback）
 * @param options - 可传入账务路由统计。流式尝试对外写出内容后不能重播。
 * @returns execute 的成功结果
 * @throws {ApiError} 链耗尽后抛最后一个 provider 错误（保留其 HTTP 状态码）；
 *   模型不存在抛 400（PY ProxyModelNotFoundError）；
 *   模型存在但全程无可用 deployment 时抛 noDeploymentsAvailable（HTTP 429）
 */
export async function executeWithFallbackChain<T>(
	router: FallbackRouterFacade,
	model: string,
	requestApiKey: string | undefined,
	requestAnthropicVersion: string | undefined,
	execute: (attempt: UpstreamAttempt) => Promise<T>,
	options: { stats?: FallbackExecutionStats; canReplay?: () => boolean } = {},
): Promise<T> {
	const { stats: fallbackStats, canReplay } = options;
	const modelResolutionTrace = fallbackStats?.modelResolutionTrace ?? createModelResolutionTraceCollector();
	const plan = endpointFallbackPlan(router, model);
	return executeFallback<UpstreamAttempt, T>({
		initial: router.resolveModelGroupWithTrace?.(model) ?? { inputModel: model, resolvedModel: model, resolutionPath: [model] },
		plan: plan,
		trace: modelResolutionTrace,
		slots: router,
		tryGroupPeers: true,
		canReplay: canReplay,
		onStep: function (step) {
			if (fallbackStats) {
				fallbackStats.fallbackDepth = step.depth;
				fallbackStats.fallbackModels = [...step.models];
				fallbackStats.modelResolutionChain = copyModelResolutionChain(modelResolutionTrace);
				fallbackStats.routingTrace = copyRoutingTrace(modelResolutionTrace);
			}
		},
		select: function (step, route) {
			const attempt = buildUpstreamAttempt(
				router,
				step.model,
				requestApiKey,
				requestAnthropicVersion,
				router.getFallbackPlan ? route : undefined,
			);
			if (attempt) {
				return attempt;
			}
			return {
				skip: Object.assign(
					ApiError.noDeploymentsAvailable(step.resolvedModel, router.getNoAvailableDeploymentInfo(step.resolvedModel)),
					{ name: "NoAvailableDeploymentError" },
				),
				reason: "no_available_deployment",
			};
		},
		execute: async function (attempt) {
			const result = await execute(attempt);
			router.recordDeploymentSuccess(attempt.deployment);
			return result;
		},
		normalize: function (attempt, err) {
			const failure = attachUpstreamLogContext(normalizeProviderFailure(err), getUpstreamLogContext(err));
			failure.message = redactConfiguredSecrets(failure.message, {
				...attempt.deployment.litellm_params,
				...attempt.upstreamHeaders,
			});
			return failure;
		},
		onFailure: function (attempt, error) {
			router.recordDeploymentFailure(attempt.deployment, error);
		},
		exhausted: function ({ lastError, previousError: informativeError, depth: fallbackDepth }) {
			if (lastError) {
				const status = providerErrorStatus(informativeError ?? lastError) ?? 500;
				// 这是最终会透传给调用方的那次失败：整条 fallback 链只有这一条 warn，
				// 记录模型、状态码与上游正文，便于判断该扩配额还是该改配置。
				logger.warn("上游全部 deployment 失败，错误透传给调用方", {
					model: model,
					status: status,
					attemptedDeployments: plan.excludedDeployments.size,
					fallbackDepth: fallbackDepth,
					error: lastError.message,
				});
				// 重建 ApiError 时透传最后一次 attempt 的上游日志上下文（新建对象会丢不可枚举 Symbol）。
				const finalError = carryProviderFailure(new ApiError(status, lastError.message), informativeError ?? lastError);
				if (informativeError instanceof ProviderUpstreamError) {
					finalError.retryAfterSeconds = informativeError.retryAfterSeconds;
				}
				throw attachUpstreamLogContext(finalError, getUpstreamLogContext(lastError));
			}
			// 链耗尽且无任何 provider 错误：模型不存在 → 400（PY ProxyModelNotFoundError）；
			// 模型存在但全部署冷却 → 429 no-deployments
			if (!router.hasModel(model)) {
				throw buildAnthropicInvalidModelError(model);
			}
			throw ApiError.noDeploymentsAvailable(model, router.getNoAvailableDeploymentInfo(model));
		},
	});
}
