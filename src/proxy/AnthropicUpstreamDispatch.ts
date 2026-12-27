/**
 * AnthropicUpstreamDispatch — Anthropic Messages 端点的上游派发与 fallback 链执行
 *
 * /v1/messages 端点是手工 fetch 透传（不走 Router.completion），因此 fallback /
 * 冷却 / model 替换需要在端侧显式编排。本模块把这套编排抽成独立算法：
 *
 *   - buildUpstreamAttempt      —— 选 deployment 并构造上游 URL/headers/上游 model 名
 *   - executeWithFallbackChain  —— 同组 deployment 循环 + Router fallback 链重试
 *
 * 冷却副作用全部委托 Router.recordDeploymentSuccess / recordDeploymentFailure
 * （内部复用 RouterExecution 同一套 CooldownManager + buildCooldownDecision），
 * 本模块不自造冷却逻辑。
 *
 * fallback 语义对齐 RouterExecution.executeWithFallback（src/router/RouterExecution.ts）：
 *   - 当前 model 的可用 deployment 全部失败后，getNextFallback(currentModel, 0)
 *     查当前 model 自身 fallback 链的链首；fallbackDepth 仅是跳数计数器，直到链耗尽
 *   - model_group_alias 解析先于 deployment 选择（getAvailableDeployment /
 *     getFallbackChain 内部均已 resolveModelGroup）
 *   - 仅 provider 侧错误（上游 HTTP 非 2xx / 网络错误）进入本循环触发 fallback；
 *     本地 4xx 请求构造错误在 execute 之前抛出，天然不 fallback。
 *     与 Python 实测一致：GLM 400（1211 模型不存在 / 1309 套餐到期）也 fallback。
 */
import { hostedProvider } from "../subscriptions/SubscriptionProviders";
import { trackIteratorLifetime } from "../router/TrackedStream";
import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";
import { ForwardedAnthropicStreamError } from "./anthropic/nativeStream";
import { ApiError, type NoDeploymentsErrorInfo } from "../core/api/ApiError";
import { createModuleLogger } from "../core/utils/logger";
import { APIConnectionError } from "../core/api/RouterErrors";
import { buildInvalidModelError, formatInvalidModelMessage } from "../router/RouterExecution";
import { chooseInformativeProviderError, providerErrorStatus } from "../core/api/ProviderErrorPriority";
import { carryProviderFailure, providerFailureOf } from "../core/api/ProviderFailure";
import { type RecoveryRoute, RecoveryPendingError, runWithRecoveryAlternative } from "../router/RecoveryRoute";
import type { FallbackPlanEntry } from "../router/FallbackHandler";
import { getDeploymentKey } from "../router/RouterModelGroupCache";
import { noteResolutionAppliedFeatures } from "../router/AppliedFeatures";
import {
	appendModelResolutionTrace,
	appendRoutingTrace,
	copyModelResolutionChain,
	copyRoutingTrace,
	createModelResolutionTraceCollector,
	type ModelGroupResolution,
	type ModelResolutionChainEntry,
	type ModelResolutionTraceCollector,
	type RoutingTraceEntry,
} from "../router/ModelResolutionTrace";
import { publishModelResolutionTrace } from "../router/UpstreamExchange";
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
 * Provider 上游 HTTP 错误（非 2xx）。message 中保留 3 位状态码，
 * 供冷却决策 castExceptionStatusToInt 解析（正则 \b(\d{3})\b）。
 */
export class ProviderUpstreamError extends Error {
	override readonly name = "ProviderUpstreamError";

	constructor(
		/** 上游 HTTP 状态码 */
		readonly status: number,
		message: string,
	) {
		super(message);
	}
}

/** 单次上游直连尝试所需的一切（URL / headers / deployment / 上游 model 名） */
export interface UpstreamAttempt {
	/** 订阅选号时判断是否还有可用后备。 */
	readonly hasRecoveryAlternative?: () => boolean;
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
	): { deployment: Deployment; provider: ProviderConfig; hasRecoveryAlternative?: () => boolean } | null;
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
 * 带 fallback 链的上游执行：对当前 model 的可用 deployment 逐个直连，
 * 失败（provider 非 2xx / 网络错误）登记冷却后沿 Router fallback 链重试下一跳。
 *
 * 与 RouterExecution 的差异：RouterExecution 在 retry 循环中重复打同一 deployment
 * （num_retries 语义），本函数每个 deployment 只打一次——直连端点没有 retry 语义，
 * 且失败 deployment 未必进入冷却（如 400 非冷却目标），用 attemptedDeploymentKeys
 * 去重防止同组死循环，随后推进 fallback 链。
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
	const attemptedDeploymentKeys = new Set<string>();
	/** 已经作为一跳尝试过的模型组，避免同一组被多条 fallback 路径重复访问。 */
	const attemptedGroups = new Set<string>();
	const plan = router.getFallbackPlan?.(model, router.maxFallbacks) ?? null;
	let planCursor = 0;
	let currentModel: string | null = model;
	let fallbackDepth = 0;
	const fallbackModels: string[] = [model];
	let lastError: Error | null = null;
	// lastError 继续表示「最后一跳」，用于账务归因；状态码优先取最有信息量的那一次，
	// 避免后面的无状态网络/流内错误覆盖已经确认的上游 429。
	let informativeError: Error | null = null;

	/**
	 * 取下一个 fallback 候选。
	 * 计划存在时严格按计划顺序推进（深度优先，兄弟目标不会被跳过）；
	 * 只提供链式接口的 facade 退回「当前模型链首」的历史行为。
	 */
	const nextFallbackTarget = (): ModelGroupResolution | null => {
		if (plan !== null) {
			while (planCursor < plan.length) {
				const entry = plan[planCursor]!;
				planCursor += 1;
				if (!attemptedGroups.has(entry.resolvedModel)) {
					// 换候选说明原目标不可用：作废本会话的别名亲和，下一次请求重新参与分配。
					router.forgetSessionAliasAffinity?.();
					return entry;
				}
			}
			return null;
		}
		if (currentModel === null) {
			return null;
		}
		const fallbackResolution = router.getNextFallbackWithTrace?.(currentModel, 0);
		if (fallbackResolution) {
			router.forgetSessionAliasAffinity?.();
			return fallbackResolution;
		}
		const plainFallback: string | null = router.getNextFallback(currentModel, 0);
		if (plainFallback === null) {
			return null;
		}
		router.forgetSessionAliasAffinity?.();
		return { inputModel: plainFallback, resolvedModel: plainFallback, resolutionPath: [plainFallback] };
	};

	/**
	 * 构造带冷却原因的无部署错误；trace 与最终响应共用同一份解释。
	 * @param targetModel - 无可用 deployment 的模型组
	 */
	const noDeploymentError = (targetModel: string): Error =>
		Object.assign(ApiError.noDeploymentsAvailable(targetModel, router.getNoAvailableDeploymentInfo(targetModel)), {
			name: "NoAvailableDeploymentError",
		});

	while (currentModel !== null) {
		const resolution = router.resolveModelGroupWithTrace?.(currentModel) ?? {
			inputModel: currentModel,
			resolvedModel: currentModel,
			resolutionPath: [currentModel],
		};
		appendModelResolutionTrace(modelResolutionTrace, fallbackDepth, resolution);
		noteResolutionAppliedFeatures(resolution);
		// 每次解析推进都重新发布：在途日志补写器据此在本轮请求发出之前就写出
		// 执行模型名与解析链，而不是等这一轮的上游交换（可能整条请求都没有）。
		publishModelResolutionTrace(modelResolutionTrace);
		attemptedGroups.add(resolution.resolvedModel);
		if (fallbackStats) {
			fallbackStats.fallbackDepth = fallbackDepth;
			fallbackStats.fallbackModels = [...fallbackModels];
			fallbackStats.modelResolutionChain = copyModelResolutionChain(modelResolutionTrace);
			fallbackStats.routingTrace = copyRoutingTrace(modelResolutionTrace);
		}
		// 同模型组循环：失败 deployment 入冷却后，组内其余健康 deployment 继续承担
		const route: RecoveryRoute | undefined =
			plan === null
				? undefined
				: {
						attempted: attemptedDeploymentKeys,
						remaining: () =>
							plan
								.slice(planCursor)
								.filter((entry) => !attemptedGroups.has(entry.resolvedModel))
								.slice(0, Math.max(0, router.maxFallbacks - fallbackDepth - 1)),
					};
		let attempt = buildUpstreamAttempt(router, currentModel, requestApiKey, requestAnthropicVersion, route);
		let lastAttemptedDeployment: string | undefined;
		let groupLastError: Error | null = null;
		while (attempt !== null && !attemptedDeploymentKeys.has(attempt.deploymentKey)) {
			attemptedDeploymentKeys.add(attempt.deploymentKey);
			const deploymentKey = attempt.deploymentKey;
			let released = false;
			let releaseActiveSlot: () => void;
			if (typeof router.acquireActiveRequestSlot === "function") {
				releaseActiveSlot = await router.acquireActiveRequestSlot(attempt.deployment);
			} else {
				router.trackActiveRequest?.(deploymentKey, 1);
				releaseActiveSlot = () => router.trackActiveRequest?.(deploymentKey, -1);
			}
			const release = (): void => {
				if (!released) {
					released = true;
					releaseActiveSlot();
				}
			};
			try {
				const currentAttempt = attempt;
				const result = await runWithRecoveryAlternative(currentAttempt.hasRecoveryAlternative, () => execute(currentAttempt));
				router.recordDeploymentSuccess(attempt.deployment);
				if (fallbackStats) {
					fallbackStats.fallbackDepth = fallbackDepth;
					fallbackStats.fallbackModels = [...fallbackModels];
					fallbackStats.modelResolutionChain = copyModelResolutionChain(modelResolutionTrace);
					fallbackStats.routingTrace = copyRoutingTrace(modelResolutionTrace);
				}
				return trackIteratorLifetime(result, release);
			} catch (err) {
				release();
				if (err !== null && typeof err === "object" && "name" in err && err.name === "AbortError") {
					throw err;
				}
				const failure = normalizeProviderFailure(err);
				failure.message = redactConfiguredSecrets(failure.message, {
					...attempt.deployment.litellm_params,
					...attempt.upstreamHeaders,
				});
				lastError = failure;
				informativeError = informativeError === null ? failure : chooseInformativeProviderError(informativeError, failure);
				groupLastError = failure;
				lastAttemptedDeployment = attempt.deployment.model_name;
				router.recordDeploymentFailure(attempt.deployment, failure);
				if (canReplay && !canReplay()) {
					throw attachUpstreamLogContext(failure, getUpstreamLogContext(err));
				}
				// 上游错误不是本服务的逻辑错误：只要还能换 deployment / 走 fallback，
				// 就没到需要人介入的程度，降到 debug 只留排障线索。
				// 真正会返回给调用方的那次失败由下方统一 warn 记录（避免每跳刷屏）。
				logger.debug("上游 deployment 失败，尝试同组下一 deployment 或 fallback 链", {
					model: currentModel,
					deployment: attempt.deployment.model_name,
					status: providerErrorStatus(failure),
					error: failure.message,
				});
				attempt = buildUpstreamAttempt(router, currentModel, requestApiKey, requestAnthropicVersion, route);
			}
		}
		// 组内耗尽 → 按请求级计划取下一个候选（兄弟目标与各目标自身的链都在计划里，
		// fallbackDepth 仅是跳数计数器，与 RouterExecution 一致）
		fallbackDepth += 1;
		if (fallbackDepth >= router.maxFallbacks) {
			// 对齐 PY max_fallbacks 上限：防环型配置（A→B→A）死循环
			break;
		}
		const nextResolution = nextFallbackTarget();
		if (nextResolution) {
			const routingError = groupLastError ?? noDeploymentError(resolution.resolvedModel);
			appendRoutingTrace(modelResolutionTrace, {
				fromModel: currentModel,
				toResolution: nextResolution,
				routingType: "general_fallback",
				...(groupLastError ? {} : { reason: "no_available_deployment" as const }),
				error: routingError,
				attemptedDeployment: lastAttemptedDeployment,
			});
			// fallback 决策本身就是路由变化：不重新发布，在途行要等下一轮交换才知道换了模型。
			publishModelResolutionTrace(modelResolutionTrace);
			currentModel = nextResolution.inputModel;
			fallbackModels.push(nextResolution.resolvedModel);
		} else {
			currentModel = null;
		}
	}

	if (lastError !== null) {
		const status = providerErrorStatus(informativeError ?? lastError) ?? 500;
		// 这是最终会透传给调用方的那次失败：整条 fallback 链只有这一条 warn，
		// 记录模型、状态码与上游正文，便于判断该扩配额还是该改配置。
		logger.warn("上游全部 deployment 失败，错误透传给调用方", {
			model: model,
			status: status,
			attemptedDeployments: attemptedDeploymentKeys.size,
			fallbackDepth: fallbackDepth,
			error: lastError.message,
		});
		// 重建 ApiError 时透传最后一次 attempt 的上游日志上下文（新建对象会丢不可枚举 Symbol）。
		throw attachUpstreamLogContext(new ApiError(status, lastError.message), getUpstreamLogContext(lastError));
	}
	// 链耗尽且无任何 provider 错误：模型不存在 → 400（PY ProxyModelNotFoundError）；
	// 模型存在但全部署冷却 → 429 no-deployments
	if (!router.hasModel(model)) {
		throw buildAnthropicInvalidModelError(model);
	}
	throw ApiError.noDeploymentsAvailable(model, router.getNoAvailableDeploymentInfo(model));
}
