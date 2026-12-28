/**
 * LiteLLM Router — 主类。
 * 持有 deployments / cooldown / tpmRpmLimiter / fallbackHandler / providerRegistry；
 * 对外暴露 completion / acompletion / getAvailableDeployment；
 * 内部 _executeWithFallback 主循环委托给 RouterExecution.executeWithFallback。
 *
 * 候选顺序由 FallbackHandler 展开，请求级去重和跳数上限由 RequestFallbackPlan 管理。
 */
import { withoutFallbackTiming } from "../observability/FallbackTiming";
import { stripRoutingMetadata } from "../core/api/RoutingMetadata";
import { countInputTokens, countInputTokenUpperBound } from "../core/utils/inputTokens";
import { runRecoveryProbe, probeFailureStatus, type RecoveryRoute } from "./RecoveryRoute";
import { filterDeploymentsByTags } from "./TagRouting";

import { AsyncLocalStorage } from "node:async_hooks";
import { isDeepStrictEqual } from "node:util";
import type {
	Deployment,
	RouterConfig,
	RouterModelGroupAliasValue,
	RouterCallbacks,
	RetryPolicy,
	AllowedFailsPolicy,
	CredentialValuesAccessor,
	LitellmParams,
} from "../types/router";
import type { ProviderConfig as ProviderConfigType, ProviderRequest, ProviderResponseProtocol } from "../types/provider";
import { defaultProviderRegistry, type ProviderRegistry } from "../providers/ProviderRegistry";
import { CooldownManager } from "./CooldownManager";
import { TPMRPMLimiter } from "./TPMRPMLimiter";
import { FallbackHandler } from "./FallbackHandler";
import type { FallbackPlanEntry } from "./FallbackHandler";
import { FifoConcurrencyGate } from "./ConcurrencyGate";
import { SessionAffinityAliasAllocator } from "./AliasTargetAllocation";
import { currentRequestSessionKey, runWithRequestRoutingContext } from "./RequestRoutingContext";
import type { FallbackEntries } from "../shared/FallbackEntry";
import { getModelGroupAliasMaxParallelRequests } from "../shared/ModelGroupAlias";
import { RedisCooldownBackend } from "./RedisCooldownBackend";
import { extractProviderHeaders } from "./RouterResponseHeaders";
import { isCliProxyDeploymentParams } from "../cliproxy/CliProxyTypes";
import { buildStreamWithTtft } from "./RouterStreamWrapper";
import {
	simpleShuffle,
	leastBusy,
	usageBasedRouting,
	latencyBasedRouting,
	costBasedRouting,
	usageBasedRoutingV2,
} from "./RoutingStrategies";
import type { RoutingContext } from "./RoutingStrategies";
import { logger } from "../core/utils/logger";
import {
	DEEPSEEK_THINKING_DOWNGRADE_PARAM,
	buildThinkingDowngradedResponsesBody,
	isThinkingReplayRejection,
} from "../providers/compatibility/DeepSeekReasoningReplay";
import { RouterCompletionSyncRemovedError } from "../core/api/RouterErrors";
import { getDeploymentKey } from "./RouterModelGroupCache";
import {
	recoveryProbeTimeoutMs,
	RECOVERY_PROBE_MAX_OUTPUT_TOKENS,
	RECOVERY_PROBE_PROMPT,
	isThinkingShapeRejection,
	stripReasoningControls,
} from "../shared/RecoveryProbe";
import { llmRecoveryProbesTotal } from "../observability/MetricCatalog";
import { recordDeploymentFailure } from "./RouterExecutor";
import type { NoDeploymentsErrorInfo } from "../core/api/ApiError";
import { buildCooldownDiagnostics } from "./CooldownDiagnostics";
import { ApiError } from "../core/api/ApiError";
import { normalizeMockTestingParams, tryDispatchMockTestingExceptions, shouldDispatchMockRateLimit } from "./RouterMockTesting";
import { executeWithFallback, isKnownModel, type RouterExecContext } from "./RouterExecution";
import {
	attachModelResolutionMetadataToError,
	createModelResolutionTraceCollector,
	type ModelGroupResolution,
	type ModelResolutionTraceCollector,
} from "./ModelResolutionTrace";
import { RoutingStrategyName } from "../types/router";
import { executeProviderRequest } from "./ProviderRequestExecutor";
import { describeProbeException, describeProbeHttpFailure } from "./HealthProbeErrors";
import { buildModelGroupOverrides } from "./ModelOverrides";
import { applyReasoningEffortOverride } from "./ReasoningEffortOverride";
import { clampDeploymentOutputLimit } from "./OutputLimitClamp";
import { attachUpstreamLogContext, createUpstreamLogContext, getUpstreamLogContext } from "./UpstreamLogContext";
import type { UpstreamLogContext } from "../types/upstreamLog";
import { resolveDeploymentProvider } from "./RouterSpendInfo";
import { attachUpstreamIdentity, type UpstreamIdentity } from "./UpstreamKeyIdentity";
import { hashUpstreamKey, resolveDirectUpstreamSecret } from "../shared/UpstreamKeyHash";
import { isSubscriptionProvider } from "../types/providerName";
import { applyPrivacyMaskingToUpstream } from "../privacy/PrivacyDispatch";
import { privacyScopeTargetOf } from "../privacy/PrivacyScope";

type RouteFn = (deployments: Deployment[], ctx: RoutingContext) => Deployment | null;

/**
 * 模型列表展示的 deployment 冷却快照。
 * `remaining_ms` 在响应构造时计算，前端据此起本地倒计时；`expires_at` 用于排查与提示，
 * 不把异常正文或上游错误混入模型管理接口。
 */
export interface DeploymentCooldownSnapshot {
	/** deployment key（model_info.id，缺失时为 model_name） */
	deployment_id: string;
	/** 本次冷却配置的总时长 */
	duration_ms: number;
	/** 响应构造时剩余的冷却时长 */
	remaining_ms: number;
	/** 冷却结束的绝对时间（ISO） */
	expires_at: string;
}

interface Message {
	role: string;
	content: string | null;
}

interface ExecResult {
	response: Response;
	body: unknown;
	ttft: number;
	stream?: AsyncGenerator<unknown>;
	cancelStream?: () => void;
	/** 实际执行上游完整 URL（provider.transformRequest 产出），spend log api_base 用 */
	upstreamUrl: string;
	/** 最终上游 HTTP 请求/响应，供开启详细日志时持久化。 */
	upstreamLogContext: UpstreamLogContext;
	/** 实际上游响应协议。 */
	responseProtocol: ProviderResponseProtocol;
}

interface AvailDeployment {
	canDispatch?: () => boolean;
	hasRecoveryAlternative?: (scope?: "same_group") => boolean;
	hasReachableFallback?: () => boolean;
	deployment: Deployment;
	provider: ProviderConfigType;
}

/**
 * 单次 HTTP 请求使用的数据库配置快照。
 * 该对象只在 AsyncLocalStorage 请求上下文内存活，不是跨请求缓存。
 */
export interface RouterRuntimeSnapshot {
	/** 当前可路由的部署列表。 */
	readonly deployments: Deployment[];
	/** 当前请求使用的 fallback 处理器。 */
	readonly fallbackHandler: FallbackHandler;
	/** 当前请求使用的部署选择函数。 */
	readonly routeFn: RouteFn;
	/**
	 *
	 */
	readonly routingStrategyArgs?: { ttft_percentile?: number };
	/** 默认冷却时长（毫秒）。 */
	readonly cooldownTimeMs: number;
	/** 默认重试次数。 */
	readonly numRetries: number;
	/** 全局重试策略。 */
	readonly retryPolicy: RetryPolicy | undefined;
	/** 按模型组覆盖的重试策略。 */
	readonly modelGroupRetryPolicy: Record<string, RetryPolicy> | undefined;
	/** 最大 fallback 次数。 */
	readonly maxFallbacks: number;
	/** 是否启用调用前检查。 */
	readonly preCallChecks: boolean;
	/** 可选调用前检查开关。 */
	readonly optionalPreCallChecks: Record<string, boolean> | undefined;
	/** 默认重试等待时间。 */
	readonly retryAfter: number;
	/** Router 级允许失败次数。 */
	readonly allowedFails: number | AllowedFailsPolicy | null;
	/** 当前请求使用的凭证读取器。 */
	readonly credentialValues: CredentialValuesAccessor | undefined;
	/** 快照对应的运行时配置版本号；同一请求内据此复用已绑定的快照。 */
	readonly configRevision: number;
}

/** 精确 deployment ID 不存在。 */
export class DeploymentNotFoundError extends Error {
	constructor(readonly modelId: string) {
		super(`Deployment not found: ${modelId}`);
		this.name = "DeploymentNotFoundError";
	}
}

/**
 * 一条别名在模型列表里的呈现：它解析到的模型组，以及该组的部署。
 *
 * 模型列表要给别名生成和底层模型一样的元信息行，就必须知道「照抄哪一组部署」。
 * 解析别名属于 FallbackHandler，匹配部署属于 Router，这个结构是两侧的接缝：
 * 调用方拿到的已经是同属一个模型组的部署，不需要再实现一遍解析或通配匹配。
 * 目标没有任何部署的别名（悬空配置）不会出现在结果里。
 */
export interface ModelGroupAliasTargetGroup {
	/** 别名本身，也就是客户端请求里写的模型名。 */
	alias: string;
	/** 承载该别名的模型组名，即解析后的目标。 */
	modelGroup: string;
	/** 该模型组内的部署，按 Router 持有顺序排列。 */
	deployments: Deployment[];
	/** 该别名是否只参与路由、不出现在列表里。 */
	hidden: boolean;
}

/** 主动健康探测的参数；不传时按 `/health` 的既有行为执行。 */
export interface DeploymentProbeOptions {
	/** 探针提示词；恢复探针用一个只要一个字符的短句，健康检查沿用 `health-check`。 */
	readonly prompt?: string;
	/** 输出上限（`max_tokens`）；只在传入 `prompt` 的恢复探针里生效。 */
	readonly maxOutputTokens?: number;
	/** 超时毫秒；缺省取部署的 `health_check_timeout` 或 `timeout`。 */
	readonly timeoutMs?: number;
}

/** 单个 deployment 的主动健康探测结果。 */
export interface DeploymentProbeResult {
	/**
	 *
	 */
	readonly model_id: string;
	/**
	 *
	 */
	readonly model_name: string;
	/**
	 *
	 */
	readonly status: "healthy" | "unhealthy";
	/**
	 *
	 */
	readonly checked_at: string;
	/**
	 *
	 */
	readonly latency_ms: number;
	/**
	 *
	 */
	readonly error?: string;
	/**
	 * 探针拿到的上游状态码；网络错误或未发出请求时省略。恢复探针据此区分
	 * 「目标真的不可用」与「探针请求形状不被接受」。
	 */
	readonly status_code?: number;
}

const STRATEGY_MAP: Record<string, RouteFn> = {
	[RoutingStrategyName.SimpleShuffle]: simpleShuffle,
	[RoutingStrategyName.LeastBusy]: leastBusy,
	[RoutingStrategyName.UsageBasedRouting]: usageBasedRouting,
	[RoutingStrategyName.LatencyBasedRouting]: latencyBasedRouting,
	[RoutingStrategyName.CostBasedRouting]: costBasedRouting,
	[RoutingStrategyName.UsageBasedRoutingV2]: usageBasedRoutingV2,
};

const RECENT_LATENCY_COUNT = 10;
const FAILURE_LATENCY_PENALTY_SEC = 1000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_FALLBACKS = 5;
export const ROUTER_CALL_TYPE_PARAM = "__litellm_call_type";
export const ROUTER_RESPONSES_BODY_PARAM = "__litellm_responses_body";
export const ROUTER_IMAGE_EDIT_INPUTS_PARAM = "__litellm_image_edit_inputs";
/**
 * `completionSync` 已废弃，保留参数签名仅为兼容。
 * 该常量是历史默认超时（毫秒），保留为常量是为了避免在签名里出现裸魔法数。
 */
const DEFAULT_COMPLETION_SYNC_TIMEOUT_MS = 60_000;

/**
 * LiteLLM Router 入口。
 * 持有 model_list 派发 + fallback chain + cooldown + TPM/RPM 限流等状态；
 * 公共 API：getDeployments / getAvailableDeployment / completion / acompletion / completionSync。
 */
export class Router {
	private readonly _runtimeSnapshots = new AsyncLocalStorage<RouterRuntimeSnapshot>();
	private readonly _deployments: Deployment[];
	private readonly _cooldownManager: CooldownManager;
	private readonly _tpmRpmLimiter: TPMRPMLimiter;
	private readonly _fallbackHandler: FallbackHandler;
	/**
	 * 别名目标分配状态（会话亲和 + 轮转/LRU 游标）。请求快照每次都会新建
	 * FallbackHandler，所以状态挂在 Router 上，由所有快照共享。
	 */
	private readonly _aliasTargetAllocator = new SessionAffinityAliasAllocator();
	private readonly _providerRegistry: ProviderRegistry;
	private _routeFn: RouteFn;
	private _routingStrategyArgs: { ttft_percentile?: number } | undefined;
	private _cooldownTimeMs: number;
	private _numRetries: number;
	private readonly _modelGroupAlias: Record<string, RouterModelGroupAliasValue>;
	private readonly _disableCooldowns: boolean;
	private readonly _contextWindowFallbacks: Record<string, string[]>;
	private readonly _contentPolicyFallbacks: Record<string, string[]>;
	private readonly _retryPolicy;
	private _modelGroupRetryPolicy;
	private _maxFallbacks: number;
	private _preCallChecks: boolean;
	private readonly _optionalPreCallChecks: Record<string, boolean> | undefined;
	private _retryAfter: number;
	private _allowedFails: number | AllowedFailsPolicy | null;
	private readonly _modelCostMap: Record<string, { input_cost_per_token: number; output_cost_per_token: number }> | undefined;
	private readonly _routerCallbacks: RouterCallbacks | undefined;
	private readonly _credentialValues: CredentialValuesAccessor | undefined;

	private readonly _requestRoutingParams = new AsyncLocalStorage<Record<string, unknown>>();

	private readonly _activeRequests: Map<string, number> = new Map();
	/** 活跃请求计数与排队共用同一份状态；部署 key 与 alias 前缀 key 分属不同资源。 */
	private readonly _concurrencyGate = new FifoConcurrencyGate(this._activeRequests);
	/** 最近一次配置同步过的资源键，用于清掉已从配置中删除的资源上限。 */
	private readonly _knownDeploymentLimitKeys = new Set<string>();
	private readonly _knownAliasLimitKeys = new Set<string>();
	private readonly _latencies: Map<string, number> = new Map();
	private readonly _previousModels: Map<string, number[]> = new Map();
	private readonly _totalCalls: Map<string, number> = new Map();
	private readonly _successCalls: Map<string, number> = new Map();
	private readonly _failCalls: Map<string, number> = new Map();
	private readonly _ttft: Map<string, number> = new Map();
	private readonly _ttftSamples = new Map<string, number[]>();
	private readonly _latencySamples: Map<string, number[]> = new Map();

	constructor(
		config: RouterConfig,
		modelGroupAlias?: Record<string, RouterModelGroupAliasValue>,
		credentialValues?: CredentialValuesAccessor,
		providerRegistry = defaultProviderRegistry,
	) {
		this._deployments = [...config.model_list];
		this._routingStrategyArgs = config.routing_strategy_args;
		Router._validateRoutingArgs(this._routingStrategyArgs);
		this._credentialValues = credentialValues;
		this._cooldownTimeMs = (config.cooldown_time != null && config.cooldown_time > 0 ? config.cooldown_time : 5) * 1000;
		// PY router.py:497-502：`if num_retries is not None: self.num_retries = num_retries`——
		// 显式传 0 表示不重试（0 次），仅缺省（undefined/null）才回退 DEFAULT_MAX_RETRIES。
		this._numRetries = config.num_retries ?? DEFAULT_MAX_RETRIES;
		this._modelGroupAlias = modelGroupAlias ?? config.model_group_alias ?? {};
		this._disableCooldowns = config.disable_cooldowns ?? false;
		this._contextWindowFallbacks = config.context_window_fallbacks ?? {};
		this._contentPolicyFallbacks = config.content_policy_fallbacks ?? {};
		this._retryPolicy = config.retry_policy;
		this._modelGroupRetryPolicy = config.model_group_retry_policy;
		this._maxFallbacks = config.max_fallbacks != null && config.max_fallbacks > 0 ? config.max_fallbacks : DEFAULT_MAX_FALLBACKS;
		this._preCallChecks = config.pre_call_checks ?? false;
		this._optionalPreCallChecks = config.optional_pre_call_checks;
		this._retryAfter = config.retry_after ?? 0;
		this._allowedFails = config.allowed_fails ?? null;
		this._modelCostMap = config.model_cost_map;
		this._routerCallbacks = config.router_callbacks;

		const providerDefaultDeploymentIds: string[] = [];
		for (const dep of config.model_list) {
			if (dep.model_info?.id && dep.model_info?.mode === "default") {
				providerDefaultDeploymentIds.push(dep.model_info.id);
			}
		}
		this._cooldownManager = new CooldownManager(
			this._disableCooldowns,
			config.allowed_fails,
			providerDefaultDeploymentIds,
			this._cooldownTimeMs,
			config.redis_cooldown_client ? new RedisCooldownBackend(config.redis_cooldown_client) : undefined,
			config.cooldown_callbacks,
		);
		this._tpmRpmLimiter = new TPMRPMLimiter();
		this._providerRegistry = providerRegistry;

		const mergedFallbacks: FallbackEntries = {};
		for (const fb of config.fallbacks ?? []) {
			for (const [key, vals] of Object.entries(fb)) {
				if (!(key in mergedFallbacks)) {
					mergedFallbacks[key] = vals;
				}
			}
		}
		if (config.default_fallbacks && config.default_fallbacks.length > 0) {
			mergedFallbacks["*"] = config.default_fallbacks;
		}
		this._fallbackHandler = new FallbackHandler(
			mergedFallbacks,
			this._modelGroupAlias,
			this._contextWindowFallbacks,
			this._contentPolicyFallbacks,
			buildModelGroupOverrides(config.model_list),
			undefined,
			this._aliasTargetAllocator,
		);

		this._routeFn = this._selectStrategy(config.routing_strategy);
		this._syncDeploymentConcurrencyLimits(this._deployments, true);
		this._syncAliasConcurrencyLimits(this._modelGroupAlias, true);
	}

	/**
	 * 将部署配置中的并发上限同步给门禁。
	 *
	 * replace=true 用于完整配置来源（构造与请求级数据库快照）：从配置消失的部署上限
	 * 一并清为不限制，避免旧快照的排队者继续被一个已删除的上限卡住。
	 * @param deployments - 完整或仅更新的部署集合
	 * @param replace - 是否把集合视为完整的当前部署清单
	 */
	private _syncDeploymentConcurrencyLimits(deployments: readonly Deployment[], replace: boolean): void {
		const present = new Set<string>();
		for (const deployment of deployments) {
			const key = getDeploymentKey(deployment);
			present.add(key);
			const raw = deployment.litellm_params["max_parallel_requests"];
			this._concurrencyGate.setLimit(key, typeof raw === "number" ? raw : undefined);
			this._knownDeploymentLimitKeys.add(key);
		}
		if (replace) {
			for (const key of this._knownDeploymentLimitKeys) {
				if (!present.has(key)) {
					this._concurrencyGate.setLimit(key, undefined);
					this._knownDeploymentLimitKeys.delete(key);
				}
			}
		}
	}

	/**
	 * 将 model_group_alias 原始记录中的并发上限同步给门禁。
	 *
	 * 门禁按 alias owner 建键；主名字与 names 里的额外公开名字在解析后映射到同一 owner，
	 * 因此这里只需为每条记录登记一个上限。只使用 shared helper 的运行时归一化口径，
	 * 保存前校验仍由配置写入端点负责。
	 * @param aliases - 原始 model_group_alias 配置
	 * @param replace - 是否把映射视为完整的当前 alias 清单
	 */
	private _syncAliasConcurrencyLimits(aliases: Record<string, RouterModelGroupAliasValue>, replace: boolean): void {
		const present = new Set<string>();
		for (const [name, value] of Object.entries(aliases)) {
			const key = `alias:${name}`;
			present.add(key);
			this._concurrencyGate.setLimit(key, getModelGroupAliasMaxParallelRequests(value));
			this._knownAliasLimitKeys.add(key);
		}
		if (replace) {
			for (const key of this._knownAliasLimitKeys) {
				if (!present.has(key)) {
					this._concurrencyGate.setLimit(key, undefined);
					this._knownAliasLimitKeys.delete(key);
				}
			}
		}
	}

	/**
	 * 管理面写入 router_settings.model_group_alias 后立即通知门禁。
	 *
	 * 请求级配置快照按需从数据库构建；若管理端保存后没有新的推理请求先到，单靠下一次
	 * 快照同步会让已有排队者继续等。这里传入数据库写入后的完整生效别名表，让新上限
	 * 立刻参与出队（调高/清空会马上唤醒等待者）。
	 * @param aliases - 合并并校验后的完整生效 model_group_alias 配置
	 */
	applyModelGroupAliasConcurrencyLimits(aliases: Record<string, RouterModelGroupAliasValue>): void {
		this._syncAliasConcurrencyLimits(aliases, true);
	}

	/** 返回 Router 持有的 deployments 列表的拷贝 */
	getDeployments(): Deployment[] {
		return [...this._runtimeState().deployments];
	}

	/**
	 * 当前可供管理端选择的逻辑模型名与 alias key，不暴露 provider model 或 deployment id。
	 *
	 * 这里不按 `hidden` 过滤：该列表供管理端的「选一个模型」控件使用，隐藏只作用于
	 * 模型发现接口（`/v1/models`），不影响管理端能否把某个别名选为配置目标。
	 */
	getAvailableModelNames(): Array<{ model_name: string; type: "model" | "alias"; mode: string }> {
		const names = new Map<string, { type: "model" | "alias"; mode: string }>();
		const runtime = this._runtimeState();
		for (const deployment of runtime.deployments) {
			if (deployment.model_name) {
				names.set(deployment.model_name, { type: "model", mode: deployment.model_info?.mode ?? "chat" });
			}
		}
		for (const group of this.getModelGroupAliasTargets()) {
			names.set(group.alias, { type: "alias", mode: group.deployments[0]?.model_info?.mode ?? "chat" });
		}
		return [...names.entries()]
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([model_name, candidate]) => ({ model_name: model_name, type: candidate.type, mode: candidate.mode }));
	}

	/**
	 * 模型列表用的别名视图：每条别名连同它实际承载请求的那一组部署。
	 *
	 * 别名在列表里应当和它指向的模型组看起来一样——同样的费用、上下文窗口与能力，
	 * 只有名字不同。所以这里一次把「解析目标」和「匹配部署」都做完，调用方直接拿
	 * `deployments` 生成元信息，不必自己拼解析逻辑或通配匹配。
	 *
	 * 悬空别名（目标没有任何部署）不会出现在结果里：它在列表里没有可展示的元信息，
	 * 列出来只会让人以为可以调用。`hidden` 的别名照样返回，由各个列表入口自己过滤——
	 * 不同入口的可见性规则不一样，放在这里过滤会让调用方无从选择。
	 */
	getModelGroupAliasTargets(): ModelGroupAliasTargetGroup[] {
		const runtime = this._runtimeState();
		const deployments = runtime.deployments;
		const groups: ModelGroupAliasTargetGroup[] = [];
		for (const listing of runtime.fallbackHandler.getModelGroupAliasListings()) {
			// 主目标没有部署时退到下一个候选：时段别名另一侧的目标可能暂时下线，
			// 但这一侧仍然可用，没有理由因为它解析失败就把整条别名隐藏掉。
			for (const target of listing.targets) {
				const group = deployments.filter((deployment) => this._matchDeploymentPattern(deployment, target));
				if (group.length > 0) {
					groups.push({ alias: listing.alias, modelGroup: target, deployments: group, hidden: listing.hidden });
					break;
				}
			}
		}
		return groups;
	}

	/**
	 * 读取当前 fallback 配置（对齐 PY Router.fallbacks 运行时值），
	 * 供 /v2/model/info 按 model_group 反查展示（PY get_all_fallbacks 等价数据源）。
	 * 运行时经 updateSettings 热更新后反映最新值。
	 */
	getFallbacks(): Record<string, string[]> {
		return this._runtimeState().fallbackHandler.getFallbacks();
	}

	/**
	 * 返回当前所有 deployment 的活跃冷却快照，供模型列表展示失败后的 fallback 冷却倒计时。
	 *
	 * 冷却属于进程内运行态；配置了 Redis 时先补一次后端 hydration，保证多实例部署下
	 * 列表也能看到其他实例写入的冷却。没有命中或已过期的 deployment 不会出现在结果中。
	 */
	async getActiveCooldownSnapshots(): Promise<Map<string, DeploymentCooldownSnapshot>> {
		const deploymentIds = this.getDeployments().map((deployment) => getDeploymentKey(deployment));
		// 先清掉本地已过期条目；hydration 会跳过“本地有记录”的 key，否则过期条目会挡住远端状态一拍。
		this._cooldownManager.getActiveCooldowns(deploymentIds);
		await this._cooldownManager.hydrateFromBackend(deploymentIds);
		const now = Date.now();
		const snapshots = new Map<string, DeploymentCooldownSnapshot>();
		for (const [deploymentId, value] of this._cooldownManager.getActiveCooldowns(deploymentIds)) {
			const expiresAt = value.timestamp + value.cooldown_time;
			snapshots.set(deploymentId, {
				deployment_id: deploymentId,
				duration_ms: value.cooldown_time,
				remaining_ms: Math.max(0, expiresAt - now),
				expires_at: new Date(expiresAt).toISOString(),
			});
		}
		return snapshots;
	}

	/**
	 * 路由链可以引用当前页之外的模型或别名。只投影活跃冷却，避免轮询拉取整份部署配置。
	 */
	async getRouteCooldowns(): Promise<Array<DeploymentCooldownSnapshot & { targets: string[] }>> {
		const active = await this.getActiveCooldownSnapshots();
		if (!active.size) {
			return [];
		}
		const runtime = this._runtimeState();
		const routes = runtime.fallbackHandler.getRouteTargets();
		return runtime.deployments.flatMap((deployment) => {
			const cooldown = active.get(getDeploymentKey(deployment));
			if (!cooldown) {
				return [];
			}
			const targets = routes.filter(({ model }) => this._matchDeploymentPattern(deployment, model)).map(({ name }) => name);
			return [{ ...cooldown, targets: targets }];
		});
	}

	/**
	 * 只允许撤销看到的那一轮冷却，避免旧页面或重复点击解除后续请求造成的新冷却。
	 * @param deploymentId - 快照中的部署键
	 * @param expiresAt - 快照中的截止时间
	 */
	clearDeploymentCooldown(deploymentId: string, expiresAt: string): boolean {
		if (!this._runtimeState().deployments.some((deployment) => getDeploymentKey(deployment) === deploymentId)) {
			return false;
		}
		const entry = this._cooldownManager.getActiveCooldowns([deploymentId])[0]?.[1];
		if (!entry || entry.timestamp + entry.cooldown_time !== Date.parse(expiresAt)) {
			return false;
		}
		this._cooldownManager.clearCooldown(deploymentId);
		return true;
	}

	/**
	 * 按 model_info.id 查找 deployment（对齐 PY Router.get_deployment）。
	 * @param modelId - deployment model_info.id
	 */
	getDeployment(modelId: string): Deployment | null {
		return this._runtimeState().deployments.find((dep) => dep.model_info?.id === modelId) ?? null;
	}

	/**
	 * 返回逻辑模型（含 alias）最终可解析到的 deployment ID。
	 * 健康检查使用精确 ID 探测，因此这里不受 cooldown 状态影响。
	 * @param model - 模型组或 alias
	 */
	getDeploymentIdsForModel(model: string): string[] {
		const runtime = this._runtimeState();
		const resolvedModel = runtime.fallbackHandler.resolveModelGroup(model);
		return runtime.deployments
			.filter((deployment) => this._matchDeploymentPattern(deployment, resolvedModel))
			.map((deployment) => deployment.model_info?.id)
			.filter((id): id is string => typeof id === "string" && id.length > 0);
	}

	/**
	 * 按 model_info.id 精确探测一个 deployment，不经过路由、重试、fallback 或 cooldown。
	 *
	 * 两种用途共用这条链路：`/health` 的主动检查（不传 options）与冷却到期后的恢复探针
	 * （传一个极小 prompt 与输出上限）。恢复探针必须比健康检查更「宽容」：它会摘掉思考
	 * 控制字段，并在上游明确抱怨思考形状时补一次 adaptive 再试，因为探针要回答的是
	 * 「连通性是否恢复」，不该被请求形状差异判成不健康。
	 * @param modelId - deployment model_info.id
	 * @param options - 探针参数；不传则按 `/health` 的既有行为执行
	 */
	async probeDeployment(modelId: string, options: DeploymentProbeOptions = {}): Promise<DeploymentProbeResult> {
		const deployment = this.getDeployment(modelId);
		if (deployment === null) {
			throw new DeploymentNotFoundError(modelId);
		}
		return this._probeTarget(deployment, options);
	}

	private async _probeTarget(target: Deployment, options: DeploymentProbeOptions): Promise<DeploymentProbeResult> {
		const modelId = getDeploymentKey(target);
		const deployment = this._resolveDeploymentForExecution(target);

		const checkedAt = new Date().toISOString();
		const startedAt = Date.now();
		const mode = deployment.model_info?.mode ?? "chat";
		if (mode !== "chat" && mode !== "completion" && mode !== "embedding") {
			return {
				model_id: modelId,
				model_name: deployment.model_name,
				status: "unhealthy",
				checked_at: checkedAt,
				latency_ms: 0,
				error: `Unsupported health check mode: ${mode}`,
			};
		}

		const probePrompt = options.prompt ?? "health-check";
		const isRecoveryProbe = options.prompt !== undefined;
		const redactionConfig: Record<string, unknown> = { ...deployment.litellm_params };
		try {
			const provider = this._providerRegistry.getProvider(
				deployment.litellm_params.model,
				deployment.litellm_params.custom_llm_provider,
				deployment.litellm_params,
			);
			let baseParams: Record<string, unknown> = { ...deployment.litellm_params, stream: false };
			if (isRecoveryProbe) {
				// 探针只验证连通性：摘掉思考控制，避免「上游要求 adaptive」这类请求形状问题
				// 被误判成目标不健康。必须整对象替换，`Object.assign` 删不掉键。
				baseParams = stripReasoningControls(baseParams);
				baseParams["max_tokens"] = options.maxOutputTokens ?? RECOVERY_PROBE_MAX_OUTPUT_TOKENS;
			}
			const buildRequest = (params: Record<string, unknown>): ProviderRequest | undefined => {
				if (mode === "embedding") {
					return provider.transformEmbeddingRequest?.(deployment.litellm_params.model, probePrompt, params);
				}
				return provider.transformRequest(deployment.litellm_params.model, [{ role: "user", content: probePrompt }], params);
			};
			const providerRequest = buildRequest(baseParams);
			if (providerRequest === undefined) {
				return {
					model_id: modelId,
					model_name: deployment.model_name,
					status: "unhealthy",
					checked_at: checkedAt,
					latency_ms: Date.now() - startedAt,
					error: `Provider does not support ${mode} health checks`,
				};
			}
			const withHeaders = (request: NonNullable<typeof providerRequest>) => ({
				...request,
				headers: { ...request.headers, ...deployment.litellm_params.extra_headers },
			});
			let requestWithHeaders = withHeaders(providerRequest);
			// 错误体可能回显请求头里的凭据；脱敏配置必须在发请求前就包含最终 headers。
			Object.assign(redactionConfig, requestWithHeaders.headers);
			const configuredTimeout = deployment.litellm_params["health_check_timeout"] ?? deployment.litellm_params.timeout;
			const timeoutSec = typeof configuredTimeout === "number" && configuredTimeout > 0 ? configuredTimeout : 10;
			const timeoutMs = options.timeoutMs ?? (isRecoveryProbe ? recoveryProbeTimeoutMs() : timeoutSec * 1000);
			let execution = await executeProviderRequest(requestWithHeaders, { timeoutMs: timeoutMs, readJson: isRecoveryProbe });
			if (isRecoveryProbe && execution.response.status === 400 && isThinkingShapeRejection(JSON.stringify(execution.body))) {
				// 摘掉思考字段后仍被拒绝，说明这个模型要求显式声明思考形态：补一次 adaptive 再判断。
				// 仍然失败就保留未恢复状态，不能据此把真实流量送回去。
				const retryRequest = buildRequest({ ...baseParams, thinking: { type: "adaptive" } });
				if (retryRequest !== undefined) {
					requestWithHeaders = withHeaders(retryRequest);
					Object.assign(redactionConfig, requestWithHeaders.headers);
					execution = await executeProviderRequest(requestWithHeaders, { timeoutMs: timeoutMs, readJson: isRecoveryProbe });
				}
			}

			const failureStatus = execution.response.ok
				? isRecoveryProbe
					? probeFailureStatus(resolveDeploymentProvider(deployment), execution.body)
					: undefined
				: execution.response.status;
			if (failureStatus !== undefined) {
				return {
					model_id: modelId,
					model_name: deployment.model_name,
					status: "unhealthy",
					checked_at: checkedAt,
					latency_ms: execution.latencyMs,
					error: describeProbeHttpFailure(failureStatus, execution.body, redactionConfig),
					status_code: failureStatus,
				};
			}
			return {
				model_id: modelId,
				model_name: deployment.model_name,
				status: "healthy",
				checked_at: checkedAt,
				latency_ms: execution.latencyMs,
			};
		} catch (error) {
			const safeMessage = describeProbeException(error, redactionConfig);
			return {
				model_id: modelId,
				model_name: deployment.model_name,
				status: "unhealthy",
				checked_at: checkedAt,
				latency_ms: Date.now() - startedAt,
				error: safeMessage,
			};
		}
	}

	/**
	 * 新增 deployment（对齐 PY Router.add_deployment）。
	 * 同 model_info.id 已存在时的替换语义请用 upsertDeployment。
	 * @param deployment - 待新增 deployment
	 */
	addDeployment(deployment: Deployment): void {
		const nextDeployments = [...this._deployments, deployment];
		const overrides = buildModelGroupOverrides(nextDeployments);
		this._deployments.push(deployment);
		this._fallbackHandler.setModelOverrides(overrides);
		this._syncDeploymentConcurrencyLimits([deployment], false);
	}

	/**
	 * 新增或按 model_info.id 替换 deployment（对齐 PY Router.upsert_deployment）：
	 * 同 id 且 litellm_params 相同 → no-op；同 id 参数不同 → 替换；无同 id → 追加。
	 * @param deployment - 待 upsert 的 deployment（model_info.id 为匹配键）
	 * @returns 是否发生了新增/替换
	 */
	upsertDeployment(deployment: Deployment): boolean {
		const modelId = deployment.model_info?.id;
		const nextDeployments = [...this._deployments];
		if (modelId) {
			const existingIdx = nextDeployments.findIndex((dep) => dep.model_info?.id === modelId);
			if (existingIdx >= 0) {
				const existing = nextDeployments[existingIdx]!;
				if (isDeepStrictEqual(existing, deployment)) {
					return false;
				}
				nextDeployments.splice(existingIdx, 1);
			}
		}
		nextDeployments.push(deployment);
		const overrides = buildModelGroupOverrides(nextDeployments);
		this._deployments.splice(0, this._deployments.length, ...nextDeployments);
		this._fallbackHandler.setModelOverrides(overrides);
		this._syncDeploymentConcurrencyLimits([deployment], false);
		return true;
	}

	/**
	 * 按 model_info.id 移除 deployment（对齐 PY Router.delete_deployment）。
	 * @param modelId - deployment model_info.id
	 * @returns 是否找到并移除
	 */
	removeDeployment(modelId: string): boolean {
		const existingIdx = this._deployments.findIndex((dep) => dep.model_info?.id === modelId);
		if (existingIdx < 0) {
			return false;
		}
		this._deployments.splice(existingIdx, 1);
		this._fallbackHandler.setModelOverrides(buildModelGroupOverrides(this._deployments));
		this._concurrencyGate.setLimit(modelId, undefined);
		this._knownDeploymentLimitKeys.delete(modelId);
		return true;
	}

	/**
	 * 运行时更新 router 设置（对齐 PY Router.update_settings，router.py:8491-8540）。
	 * 白名单内才生效；fallbacks / context_window_fallbacks / model_group_alias 委托
	 * FallbackHandler（链缓存随之失效）；allowed_fails 委托 CooldownManager；
	 * 整型设置（timeout/num_retries/retry_after/allowed_fails/cooldown_time）按 PY 做 int 转换。
	 * routing_strategy_args / timeout / max_retries 在白名单内但 TS 无运行时消费方，跳过；
	 * 非白名单键忽略（PY 仅 debug 日志）。
	 * @param settings - snake_case 设置键值（router_settings 段）
	 * @throws 未知 routing_strategy 名称（对齐 PY routing_strategy_init 失败）
	 */
	updateSettings(settings: Record<string, unknown>): void {
		for (const [key, value] of Object.entries(settings)) {
			if (value === undefined || value === null) {
				continue;
			}
			switch (key) {
				case "fallbacks":
					this._fallbackHandler.setFallbacks(value as FallbackEntries);
					break;
				case "context_window_fallbacks":
					this._fallbackHandler.setContextWindowFallbacks(value as Record<string, string[]>);
					break;
				case "model_group_alias":
					this._fallbackHandler.setModelGroupAlias(value as Record<string, RouterModelGroupAliasValue>);
					this._syncAliasConcurrencyLimits(value as Record<string, RouterModelGroupAliasValue>, true);
					break;
				case "routing_strategy":
					this._routeFn = this._selectStrategy(String(value));
					break;
				case "num_retries":
					this._numRetries = Router._castIntSetting(key, value) ?? this._numRetries;
					break;
				case "cooldown_time": {
					const cooldownSec = Router._castIntSetting(key, value);
					if (cooldownSec !== null) {
						this._cooldownTimeMs = cooldownSec * 1000;
					}
					break;
				}
				case "retry_after":
					this._retryAfter = Router._castIntSetting(key, value) ?? this._retryAfter;
					break;
				case "allowed_fails": {
					// number（PY _int_settings int 转换）或 AllowedFailsPolicy 分类阈值对象
					if (typeof value === "object") {
						this._allowedFails = value as AllowedFailsPolicy;
						this._cooldownManager.setAllowedFails(this._allowedFails);
					} else {
						const allowedFails = Router._castIntSetting(key, value);
						if (allowedFails !== null) {
							this._allowedFails = allowedFails;
							this._cooldownManager.setAllowedFails(this._allowedFails);
						}
					}
					break;
				}
				case "model_group_retry_policy":
					this._modelGroupRetryPolicy = value as Record<string, RetryPolicy>;
					break;
				case "max_fallbacks": {
					const maxFb = Router._castIntSetting(key, value);
					if (maxFb !== null && maxFb > 0) {
						this._maxFallbacks = maxFb;
					}
					break;
				}
				case "enable_pre_call_checks":
					this._preCallChecks = Boolean(value);
					break;
				case "routing_strategy_args":
					Router._validateRoutingArgs(value as { ttft_percentile?: number });
					this._routingStrategyArgs = value as { ttft_percentile?: number };
					break;
				case "timeout":
				case "max_retries":
					// PY 白名单内；TS Router 无对应运行时字段（超时走 deployment.litellm_params），跳过
					break;
				default:
					logger.debug(`Router.updateSettings: 忽略非白名单设置 ${key}`);
			}
		}
	}

	/**
	 * PY update_settings 的 _int_settings 转换：int(kwargs[var])。
	 * @param key - 设置名（日志用）
	 * @param value - 原始值
	 * @returns 转换后的整数；不可转换时返回 null（调用方保留原值）
	 */
	private static _castIntSetting(key: string, value: unknown): number | null {
		const num = Number(value);
		if (!Number.isFinite(num)) {
			logger.debug(`Router.updateSettings: ${key} 无法转换为整数，忽略`, { value: value });
			return null;
		}
		return Math.trunc(num);
	}

	private _selectStrategy(name: string): RouteFn {
		const fn = STRATEGY_MAP[name];
		if (fn) {
			return fn;
		}
		throw new Error(`Unknown routing strategy: "${name}". Valid strategies: ${Object.keys(STRATEGY_MAP).join(", ")}`);
	}

	/**
	 * 从数据库查询结果构造请求级运行时快照。所有可变配置均从传入 settings
	 * 重新计算，避免继承上一请求或管理写路径留下的进程内状态。
	 * @param deployments
	 * @param settings
	 * @param credentialValues
	 * @param configRevision - 构造快照时的运行时配置版本号
	 */
	createRuntimeSnapshot(
		deployments: Deployment[],
		settings: Record<string, unknown>,
		credentialValues?: CredentialValuesAccessor,
		configRevision = 0,
	): RouterRuntimeSnapshot {
		const mergedFallbacks: FallbackEntries = {};
		const configuredFallbacks = settings["fallbacks"];
		if (Array.isArray(configuredFallbacks)) {
			for (const entry of configuredFallbacks) {
				if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
					continue;
				}
				for (const [model, targets] of Object.entries(entry)) {
					if (!(model in mergedFallbacks) && Array.isArray(targets)) {
						mergedFallbacks[model] = targets.filter((target): target is string => typeof target === "string");
					}
				}
			}
		} else if (typeof configuredFallbacks === "object" && configuredFallbacks !== null) {
			for (const [model, targets] of Object.entries(configuredFallbacks)) {
				if (Array.isArray(targets)) {
					mergedFallbacks[model] = targets.filter((target): target is string => typeof target === "string");
				}
			}
		}
		const defaultFallbacks = settings["default_fallbacks"];
		if (Array.isArray(defaultFallbacks)) {
			mergedFallbacks["*"] = defaultFallbacks.filter((target): target is string => typeof target === "string");
		}

		const aliases =
			typeof settings["model_group_alias"] === "object" &&
			settings["model_group_alias"] !== null &&
			!Array.isArray(settings["model_group_alias"])
				? (settings["model_group_alias"] as Record<string, RouterModelGroupAliasValue>)
				: {};
		const contextWindowFallbacks =
			typeof settings["context_window_fallbacks"] === "object" &&
			settings["context_window_fallbacks"] !== null &&
			!Array.isArray(settings["context_window_fallbacks"])
				? (settings["context_window_fallbacks"] as Record<string, string[]>)
				: {};
		const contentPolicyFallbacks =
			typeof settings["content_policy_fallbacks"] === "object" &&
			settings["content_policy_fallbacks"] !== null &&
			!Array.isArray(settings["content_policy_fallbacks"])
				? (settings["content_policy_fallbacks"] as Record<string, string[]>)
				: {};
		const routingStrategy =
			typeof settings["routing_strategy"] === "string" ? settings["routing_strategy"] : RoutingStrategyName.LatencyBasedRouting;
		const numRetries = Router._castIntSetting("num_retries", settings["num_retries"]) ?? DEFAULT_MAX_RETRIES;
		const cooldownSeconds = Router._castIntSetting("cooldown_time", settings["cooldown_time"]);
		const retryAfter = Router._castIntSetting("retry_after", settings["retry_after"]) ?? 0;
		const maxFallbacks = Router._castIntSetting("max_fallbacks", settings["max_fallbacks"]);
		const allowedFailsValue = settings["allowed_fails"];
		const allowedFails =
			typeof allowedFailsValue === "object" && allowedFailsValue !== null
				? (allowedFailsValue as AllowedFailsPolicy)
				: Router._castIntSetting("allowed_fails", allowedFailsValue);
		const retryPolicy =
			typeof settings["retry_policy"] === "object" && settings["retry_policy"] !== null
				? (settings["retry_policy"] as RetryPolicy)
				: undefined;
		const modelGroupRetryPolicy =
			typeof settings["model_group_retry_policy"] === "object" && settings["model_group_retry_policy"] !== null
				? (settings["model_group_retry_policy"] as Record<string, RetryPolicy>)
				: undefined;
		const optionalPreCallChecks =
			typeof settings["optional_pre_call_checks"] === "object" && settings["optional_pre_call_checks"] !== null
				? (settings["optional_pre_call_checks"] as Record<string, boolean>)
				: undefined;

		Router._validateRoutingArgs(settings["routing_strategy_args"] as { ttft_percentile?: number } | undefined);
		this._syncDeploymentConcurrencyLimits(deployments, true);
		this._syncAliasConcurrencyLimits(aliases, true);
		return {
			routingStrategyArgs: settings["routing_strategy_args"] as { ttft_percentile?: number } | undefined,
			deployments: deployments.map((deployment) => ({
				...deployment,
				litellm_params: structuredClone(deployment.litellm_params),
				model_info: deployment.model_info === undefined ? undefined : structuredClone(deployment.model_info),
			})),
			fallbackHandler: new FallbackHandler(
				mergedFallbacks,
				aliases,
				contextWindowFallbacks,
				contentPolicyFallbacks,
				buildModelGroupOverrides(deployments),
				new Date(),
				this._aliasTargetAllocator,
			),
			routeFn: this._selectStrategy(routingStrategy),
			cooldownTimeMs: (cooldownSeconds !== null && cooldownSeconds > 0 ? cooldownSeconds : 5) * 1000,
			numRetries: numRetries,
			retryPolicy: retryPolicy,
			modelGroupRetryPolicy: modelGroupRetryPolicy,
			maxFallbacks: maxFallbacks !== null && maxFallbacks > 0 ? maxFallbacks : DEFAULT_MAX_FALLBACKS,
			preCallChecks: Boolean(settings["enable_pre_call_checks"] ?? settings["pre_call_checks"] ?? false),
			optionalPreCallChecks: optionalPreCallChecks,
			retryAfter: retryAfter,
			allowedFails: allowedFails,
			credentialValues: credentialValues,
			configRevision: configRevision,
		};
	}

	/**
	 * 在请求级数据库快照中执行下游 Express 调用链。
	 * @param snapshot
	 * @param callback
	 */
	runWithRuntimeSnapshot<T>(snapshot: RouterRuntimeSnapshot, callback: () => T): T {
		return this._runtimeSnapshots.run(snapshot, callback);
	}

	/** 当前请求已绑定的运行时快照；未绑定（或非请求上下文）时返回 undefined。 */
	currentRuntimeSnapshot(): RouterRuntimeSnapshot | undefined {
		return this._runtimeSnapshots.getStore();
	}

	private _runtimeState(): RouterRuntimeSnapshot {
		return (
			this._runtimeSnapshots.getStore() ?? {
				deployments: this._deployments,
				fallbackHandler: this._fallbackHandler,
				routeFn: this._routeFn,
				routingStrategyArgs: this._routingStrategyArgs,
				cooldownTimeMs: this._cooldownTimeMs,
				numRetries: this._numRetries,
				retryPolicy: this._retryPolicy,
				modelGroupRetryPolicy: this._modelGroupRetryPolicy,
				maxFallbacks: this._maxFallbacks,
				preCallChecks: this._preCallChecks,
				optionalPreCallChecks: this._optionalPreCallChecks,
				retryAfter: this._retryAfter,
				allowedFails: this._allowedFails,
				credentialValues: this._credentialValues,
				configRevision: 0,
			}
		);
	}

	private _estimateInputTokens(messages: Message[], optionalParams: Record<string, unknown> = {}): number {
		return countInputTokens(messages, optionalParams["tools"]);
	}

	/**
	 * 把路由上下文里的输入 token 估算改成按需计算，并且只算一次。
	 *
	 * 只有按 TPM 判定的路由策略会读这个值，而且只在 deployment 配了 tpm 上限时才用得上。
	 * 生产上多数 deployment 没有 tpm/rpm 限制，若在选路前无条件分词，等于让每个请求都为
	 * 一次用不到的计算付出整包编码的时间，直接顶在事件循环上。这里保留调用方原来的读取
	 * 方式（普通属性读取），只在真正读到时才编码，同一请求内不重复计算。
	 * @param ctx - 待补齐的路由上下文
	 * @param messages - 本次请求的消息列表
	 * @param optionalParams - 可能携带 tools 的请求参数
	 */
	private _attachLazyInputTokens(ctx: RoutingContext, messages: Message[], optionalParams: Record<string, unknown>): void {
		let computed = false;
		let value: number | undefined;
		Object.defineProperty(ctx, "estimatedInputTokens", {
			configurable: true,
			enumerable: true,
			get: (): number | undefined => {
				if (!computed) {
					computed = true;
					value = this._estimateInputTokens(messages, optionalParams);
				}
				return value;
			},
		});
	}

	private _buildRoutingContext(deployments: Deployment[], estimatedInputTokens?: number): RoutingContext {
		return {
			deployments: deployments,
			tpmRpmLimiter: {
				getUsage: (name: string) => this._tpmRpmLimiter.getUsage(name),
			},
			activeRequests: this._activeRequests,
			latencies: this._latencies,
			estimatedInputTokens: estimatedInputTokens,
			ttft: this._ttft,
			modelCostMap: this._modelCostMap,
		};
	}

	private _stable(deployment: Deployment): boolean {
		const key = getDeploymentKey(deployment);
		return !this._cooldownManager.isInCooldown(key) && !this._cooldownManager.isRecoveryPending(key);
	}

	private _matchingDeployments(resolved: string, params: Record<string, unknown>, attempted?: ReadonlySet<string>): Deployment[] {
		const matching = this._runtimeState().deployments.filter(
			(dep) => this._matchDeploymentPattern(dep, resolved) && !attempted?.has(getDeploymentKey(dep)),
		);
		return filterDeploymentsByTags(matching, params);
	}

	private _getDeploymentsForModel(model: string): Deployment[] {
		const resolved = this._runtimeState().fallbackHandler.resolveModelGroup(model);
		return this._matchingDeployments(resolved, this._requestRoutingParams.getStore() ?? {}).filter((dep) => this._stable(dep));
	}

	/**
	 * 探针不阻塞当前用户。只有同组和剩余计划都没有稳定部署，才保留最后的真实请求机会。
	 * 检查后续组只读取可用性，不执行分配策略、不预占额度，也不提前启动后续组的探针。
	 * @param deployments - 当前组符合请求条件的部署
	 * @param hasFallback - 本次请求还能到达其他稳定组
	 */
	private _excludeUnavailable(deployments: Deployment[], hasFallback: () => boolean): Deployment[] {
		const eligible: Deployment[] = [];
		const probation: Deployment[] = [];
		for (const deployment of deployments) {
			const key = getDeploymentKey(deployment);
			if (this._cooldownManager.isInCooldown(key)) {
				continue;
			}
			if (!this._cooldownManager.isRecoveryPending(key)) {
				eligible.push(deployment);
				continue;
			}
			probation.push(deployment);
			const token = this._cooldownManager.beginProbe(key);
			if (token !== undefined) {
				void runRecoveryProbe(() => this._runRecoveryProbe(deployment, key, token));
			}
		}
		if (!probation.length) {
			return eligible;
		}
		if (eligible.length || hasFallback()) {
			llmRecoveryProbesTotal.inc({ scope: "deployment", result: "withheld" });
			return eligible;
		}
		llmRecoveryProbesTotal.inc({ scope: "deployment", result: "skipped" });
		return probation;
	}

	private async _runRecoveryProbe(deployment: Deployment, key: string, token: symbol): Promise<void> {
		const modelId = deployment.model_info?.id;
		const options = { prompt: RECOVERY_PROBE_PROMPT };
		try {
			const result = await (modelId ? this.probeDeployment(modelId, options) : this._probeTarget(deployment, options));
			if (result.status === "healthy") {
				if (!this._cooldownManager.completeRecovery(key, token)) {
					return;
				}
				llmRecoveryProbesTotal.inc({ scope: "deployment", result: "healthy" });
				logger.info("恢复探针通过，目标重新进入轮转", {
					deployment: deployment.model_name,
					model_id: modelId,
					latencyMs: result.latency_ms,
				});
				return;
			}
			const status = result.status_code ?? 0;
			const cooldownMs = this._cooldownManager.failRecovery(key, status, result.error ?? "recovery probe failed", token);
			if (!cooldownMs) {
				return;
			}
			llmRecoveryProbesTotal.inc({ scope: "deployment", result: "unhealthy" });
			logger.warn("恢复探针未通过，延长冷却", {
				deployment: deployment.model_name,
				model_id: modelId,
				status: status,
				cooldownMs: cooldownMs,
				error: result.error,
			});
		} catch {
			const cooldownMs = this._cooldownManager.abortProbe(key, token);
			if (!cooldownMs) {
				return;
			}
			llmRecoveryProbesTotal.inc({ scope: "deployment", result: "invalid" });
			logger.warn("恢复探针无法完成，稍后重试", { deployment: deployment.model_name, model_id: modelId, cooldownMs: cooldownMs });
		}
	}

	private _matchDeploymentPattern(dep: Deployment, model: string): boolean {
		if (dep.model_name === model) {
			return true;
		}
		const slashIdx = model.indexOf("/");
		if (slashIdx > 0 && slashIdx < model.length - 1) {
			const stripped = model.slice(slashIdx + 1);
			if (dep.model_name === stripped) {
				return true;
			}
			if (dep.model_name.includes("*")) {
				const prefix = dep.model_name.replace(/\*/g, "");
				if (stripped.startsWith(prefix) || model.startsWith(prefix)) {
					return true;
				}
			}
		}
		if (dep.model_name.includes("*")) {
			const prefix = dep.model_name.replace(/\*/g, "");
			if (model.startsWith(prefix)) {
				return true;
			}
		}
		return false;
	}

	/**
	 * 将 deployment 复制为仅供本次出站使用的已解析副本。运行期凭据优先于 inline 参数，
	 * 但引用名绝不传递给 provider；原 deployment 保持可供管理端展示的配置原样。
	 * @param deployment
	 * @throws Credential 引用无效或不存在时抛出脱敏配置错误。
	 */
	private _resolveDeploymentForExecution(deployment: Deployment): Deployment {
		const inlineParams = deployment.litellm_params;
		const credentialName = inlineParams["litellm_credential_name"];
		let resolvedParams: Record<string, unknown> = { ...inlineParams };
		let credential: string | undefined;
		let namedValues: Record<string, unknown> = {};
		if (credentialName !== undefined) {
			if (credentialName === null || (typeof credentialName === "string" && credentialName.trim().length === 0)) {
				delete resolvedParams["litellm_credential_name"];
			} else if (typeof credentialName !== "string") {
				throw new Error("Credential configuration is invalid");
			} else {
				const credentialValues = this._runtimeState().credentialValues?.getValues(credentialName);
				if (credentialValues === undefined) {
					throw new Error("Credential configuration is invalid");
				}
				namedValues = credentialValues;
				resolvedParams = { ...inlineParams, ...credentialValues };
				delete resolvedParams["litellm_credential_name"];
				credential = credentialName;
			}
		}
		const resolved: Deployment = { ...deployment, litellm_params: resolvedParams as LitellmParams };
		return attachUpstreamIdentity(resolved, this._directUpstreamIdentity(resolved, credential, namedValues));
	}

	/**
	 * 解析本次直连请求实际发送的 key 指纹与 Credential 身份。
	 *
	 * 订阅 Provider 不走这里：桥接层会选择账号并可能刷新 OAuth token，只有它知道
	 * 真正发出的 credential；在这里按 deployment 参数推断会记错。inline key 没有
	 * 账号，只记录指纹。
	 * @param deployment - 已合并 Credential 值的 deployment
	 * @param credential - 本次实际引用的 Credential 名；inline 时 undefined
	 * @param namedValues - 仅有地址等非密钥参数的凭据不能认领内联密钥的用量
	 */
	private _directUpstreamIdentity(
		deployment: Deployment,
		credential: string | undefined,
		namedValues: Record<string, unknown>,
	): UpstreamIdentity | undefined {
		const provider = resolveDeploymentProvider(deployment);
		if (isSubscriptionProvider(provider)) {
			return undefined;
		}
		const secret = resolveDirectUpstreamSecret(deployment.litellm_params as unknown as Record<string, unknown>, provider);
		if (secret === undefined) {
			return undefined;
		}
		const belongsToCredential = credential !== undefined && resolveDirectUpstreamSecret(namedValues, provider) === secret;
		return {
			keyHash: hashUpstreamKey(secret),
			...(belongsToCredential ? { account: { kind: "credential" as const, id: credential, provider: provider } } : {}),
		};
	}

	/**
	 * Keep client routing metadata isolated through native adapters and fallback calls.
	 *
	 * `sessionKey` 不是发往上游的参数：它只用于本次请求的别名目标分配与会话亲和，
	 * 进入作用域前要从路由参数里摘掉，避免被 provider 当成普通字段转发。
	 * @template T
	 * @param params
	 * @param callback
	 */
	runWithRequestRoutingParams<T>(params: Record<string, unknown>, callback: () => T): T {
		const routing = { ...params };
		const sessionKey = typeof routing["sessionKey"] === "string" ? (routing["sessionKey"] as string) : "";
		delete routing["sessionKey"];
		return this._requestRoutingParams.run(structuredClone(routing), () => runWithRequestRoutingContext(sessionKey, callback));
	}

	/** 目标失败换到候选后清掉本会话的别名亲和，下一次请求重新参与分配。 */
	forgetSessionAliasAffinity(): void {
		this._aliasTargetAllocator.forgetSession(currentRequestSessionKey());
	}

	/**
	 * 选取一个可用 deployment 并附上其 provider 配置。messages 可选用于 token 估算
	 * @param model - 逻辑模型名（用户传入）
	 * @param messages - 可选消息列表（用于 token 估算）
	 * @param optionalParams
	 * @param route - 调用方实际剩余的回退计划
	 */
	getAvailableDeployment(
		model: string,
		messages?: Message[],
		optionalParams: Record<string, unknown> = {},
		route?: RecoveryRoute,
	): AvailDeployment | null {
		const routingParams = { ...this._requestRoutingParams.getStore(), ...optionalParams };
		const resolved = this._runtimeState().fallbackHandler.resolveModelGroup(model);
		const group = this._matchingDeployments(resolved, routingParams, route?.attempted);
		const hasFallback = () => {
			const remaining = route?.remaining() ?? this.getFallbackPlan(model, this.maxFallbacks - 1);
			return remaining.some((entry) =>
				this._matchingDeployments(entry.resolvedModel, routingParams, route?.attempted).some((dep) => this._stable(dep)),
			);
		};
		const deployments = this._excludeUnavailable(group, hasFallback);
		if (deployments.length === 0) {
			return null;
		}
		const ctx = this._buildRoutingContext(deployments);
		if (messages !== undefined) {
			this._attachLazyInputTokens(ctx, messages, optionalParams);
		}
		ctx.isStream = routingParams["stream"] === true;
		const selected = this._runtimeState().routeFn(deployments, ctx);
		if (!selected) {
			return null;
		}
		const deployment = this._resolveDeploymentForExecution(selected);
		const provider = this._providerRegistry.getProvider(
			deployment.litellm_params.model,
			deployment.litellm_params.custom_llm_provider,
			deployment.litellm_params,
		);
		const hasRecoveryAlternative = (scope?: "same_group") =>
			group.some((dep) => dep !== selected && !route?.attempted?.has(getDeploymentKey(dep)) && this._stable(dep)) ||
			(scope !== "same_group" && hasFallback());
		return {
			deployment: deployment,
			provider: provider,
			hasRecoveryAlternative: hasRecoveryAlternative,
			// 取到名额时排在前面的请求可能刚让该部署进入冷却。待探测状态仍沿用整条链的兜底规则。
			canDispatch: () => {
				const key = getDeploymentKey(selected);
				return (
					!this._cooldownManager.isInCooldown(key) && (!this._cooldownManager.isRecoveryPending(key) || !hasRecoveryAlternative())
				);
			},
			hasReachableFallback: hasFallback,
		};
	}

	/**
	 * 返回命名 Credential 的值读取器。
	 *
	 * 内置能力的直连执行者（如 DeepSeek Search / Fetch）不经过 deployment 解析，
	 * 但仍必须从同一套 Credential 体系取密钥；暴露这个只读视图可以避免它们
	 * 私自读环境变量或把明文密钥写进能力配置。
	 */
	listCredentialValues(): CredentialValuesAccessor | undefined {
		return this._runtimeState().credentialValues;
	}

	/**
	 * 当前模型组是否能稳定使用原生 Responses。
	 *
	 * 只有组内所有 deployment 都支持时才返回 true，避免 simple-shuffle 在协议能力
	 * 混合的组内随机选中 Chat provider 后绕过既有兼容能力。
	 * @param model
	 */
	supportsNativeResponses(model: string): boolean {
		const resolved = this._runtimeState().fallbackHandler.resolveModelGroup(model);
		const deployments = this._runtimeState().deployments.filter((deployment) => this._matchDeploymentPattern(deployment, resolved));
		if (deployments.length === 0) {
			return false;
		}
		return deployments.every((rawDeployment) => {
			const deployment = this._resolveDeploymentForExecution(rawDeployment);
			const provider = this._providerRegistry.getProvider(
				deployment.litellm_params.model,
				deployment.litellm_params.custom_llm_provider,
				deployment.litellm_params,
			);
			return (
				provider.transformResponsesRequest?.(
					deployment.litellm_params.model,
					{ model: model, input: "" },
					deployment.litellm_params,
				) !== undefined
			);
		});
	}

	private async _executeRequest(
		provider: ProviderConfigType,
		deployment: Deployment,
		messages: Message[],
		optionalParams: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<ExecResult> {
		const callType = optionalParams[ROUTER_CALL_TYPE_PARAM];
		const requestParams = { ...optionalParams };
		delete requestParams[ROUTER_CALL_TYPE_PARAM];
		const responsesBodyRaw = requestParams[ROUTER_RESPONSES_BODY_PARAM];
		delete requestParams[ROUTER_RESPONSES_BODY_PARAM];
		const imageEditInputsRaw = requestParams[ROUTER_IMAGE_EDIT_INPUTS_PARAM];
		delete requestParams[ROUTER_IMAGE_EDIT_INPUTS_PARAM];
		delete requestParams[DEEPSEEK_THINKING_DOWNGRADE_PARAM];
		const mergedParams: Record<string, unknown> = {
			...deployment.litellm_params,
			...requestParams,
			supported_endpoints: deployment.litellm_params["supported_endpoints"],
		};
		if (callType === "responses") {
			for (const field of ["api_base", "api_key", "auth_token", "extra_headers", "custom_llm_provider", "litellm_credential_name"]) {
				mergedParams[field] = deployment.litellm_params[field];
			}
		}
		let providerRequest: ProviderRequest | undefined;
		if (callType === "image_generation") {
			providerRequest = provider.transformImageRequest?.(
				deployment.litellm_params.model,
				typeof messages[0]?.content === "string" ? messages[0].content : "",
				mergedParams,
			);
		} else if (callType === "image_edit" && Array.isArray(imageEditInputsRaw)) {
			providerRequest = provider.transformImageEditRequest?.(
				deployment.litellm_params.model,
				typeof messages[0]?.content === "string" ? messages[0].content : "",
				imageEditInputsRaw as Array<{ data: Uint8Array; mediaType: string }>,
				mergedParams,
			);
		} else if (
			callType === "responses" &&
			typeof responsesBodyRaw === "object" &&
			responsesBodyRaw !== null &&
			!Array.isArray(responsesBodyRaw)
		) {
			const rawBody = responsesBodyRaw as Record<string, unknown>;
			const streamAdjustedBody =
				typeof mergedParams["stream"] === "boolean" ? { ...rawBody, stream: mergedParams["stream"] } : rawBody;
			const responsesBody = applyReasoningEffortOverride(streamAdjustedBody, deployment, "responses", rawBody);
			providerRequest = provider.transformResponsesRequest?.(deployment.litellm_params.model, responsesBody, mergedParams);
		}
		if (!providerRequest && callType !== "image_generation" && callType !== "image_edit") {
			const outboundParams = applyReasoningEffortOverride(mergedParams, deployment, "chat", requestParams);
			providerRequest = provider.transformRequest(deployment.litellm_params.model, messages as Message[], outboundParams);
		}
		if (!providerRequest) {
			// 抛结构化 ApiError 而非裸 Error：让 ImageEndpoint 返回合理的 4xx/5xx 而非通用 500。
			throw ApiError.unavailable(`Provider does not support ${String(callType)} for model ${deployment.model_name}`);
		}

		if (providerRequest.body && typeof providerRequest.body === "object" && !Array.isArray(providerRequest.body)) {
			providerRequest = {
				...providerRequest,
				body: clampDeploymentOutputLimit(stripRoutingMetadata(providerRequest.body as Record<string, unknown>), deployment),
			};
		}
		// 脱敏放在路由、重试与 fallback 之后、真正发往上游之前：此刻 deployment 已确定，
		// 按实际提供方与模型判定生效范围，鉴权/计费/响应还原仍由中间件负责。
		if (callType !== "image_generation" && callType !== "image_edit") {
			const privacyProtocol = providerRequest.responseProtocol === "responses" ? "responses" : "chat";
			applyPrivacyMaskingToUpstream(providerRequest.body, privacyScopeTargetOf(deployment), privacyProtocol);
		}
		const isStream = providerRequest.stream === true;
		const streamAbortController = isStream ? new AbortController() : undefined;
		const responseProtocol = providerRequest.responseProtocol ?? "chat_completions";
		const timeoutSec = isStream
			? (deployment.litellm_params.stream_timeout ?? deployment.litellm_params.timeout)
			: deployment.litellm_params.timeout;
		const dispatched = createUpstreamLogContext(providerRequest, undefined, undefined, deployment);
		let execution;
		try {
			execution = await executeProviderRequest(providerRequest, {
				timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
				signal:
					streamAbortController && signal
						? AbortSignal.any([streamAbortController.signal, signal])
						: (streamAbortController?.signal ?? signal),
				readJson: !isStream,
			});
		} catch (error) {
			if (typeof error === "object" && error !== null) {
				attachUpstreamLogContext(error, dispatched);
			}
			throw error;
		}
		const response = execution.response;
		// 只有订阅桥接伪请求才需要跳过第二次记录：桥接层已按适配器真实请求写进通道
		// （见 SubscriptionBridge._sendAndRecord），这里再用伪请求构造一次只会把真实上游头
		// 覆盖回只有 `Content-Type` 的伪记录。直连路径没有桥接记录，必须照常在响应后补记，
		// 否则 `upstream_response.body` 与流式终态审计都会丢失。
		const upstreamLogContext = providerRequest.url.startsWith("litellm-subscription://")
			? (getUpstreamLogContext({}) ?? createUpstreamLogContext(providerRequest, response, execution.body, deployment))
			: createUpstreamLogContext(providerRequest, response, execution.body, deployment);

		if (isStream) {
			const measured = buildStreamWithTtft(response, execution.startedAtMs, provider, responseProtocol);
			const { stream, body: streamBody } = measured;
			const providerHeaders = extractProviderHeaders(response);
			if (providerHeaders) {
				(response as Response & { _providerHeaders?: Record<string, string> })._providerHeaders = providerHeaders;
			}
			return {
				response: response,
				body: response.ok ? streamBody : execution.body,
				get ttft() {
					return measured.ttft;
				},
				stream: stream,
				cancelStream: () => streamAbortController?.abort(),
				upstreamUrl: providerRequest.url,
				upstreamLogContext: upstreamLogContext,
				responseProtocol: responseProtocol,
			};
		}

		const providerHeaders = extractProviderHeaders(response);
		if (providerHeaders) {
			(response as Response & { _providerHeaders?: Record<string, string> })._providerHeaders = providerHeaders;
		}
		return {
			response: response,
			body: execution.body,
			ttft: execution.latencyMs,
			upstreamUrl: providerRequest.url,
			upstreamLogContext: upstreamLogContext,
			responseProtocol: responseProtocol,
		};
	}

	private _buildExecContext(): RouterExecContext {
		const runtime = this._runtimeState();
		return {
			deployments: runtime.deployments,
			cooldownManager: this._cooldownManager,
			tpmRpmLimiter: this._tpmRpmLimiter,
			fallbackHandler: runtime.fallbackHandler,
			providerRegistry: this._providerRegistry,
			activeRequests: this._activeRequests,
			acquireActiveRequestSlot: (deployment) => this.acquireActiveRequestSlot(deployment),
			latencies: this._latencies,
			latencySamples: this._latencySamples,
			ttft: this._ttft,
			totalCalls: this._totalCalls,
			successCalls: this._successCalls,
			failCalls: this._failCalls,
			routerCallbacks: this._routerCallbacks,
			retryPolicy: runtime.retryPolicy,
			modelGroupRetryPolicy: runtime.modelGroupRetryPolicy,
			numRetries: runtime.numRetries,
			maxFallbacks: runtime.maxFallbacks,
			// 查询候选也用于展示和预估。只有通过上下文检查并准备执行时才占用请求名额。
			reserveUsageSlot: runtime.routeFn === usageBasedRoutingV2,
			preCallChecks: runtime.preCallChecks,
			optionalPreCallChecks: runtime.optionalPreCallChecks,
			retryAfter: runtime.retryAfter,
			cooldownTimeMs: runtime.cooldownTimeMs,
			allowedFails: runtime.allowedFails,
			recordTtft: (deployment, value) => this.recordDeploymentTtft(deployment, value),
			recentLatencyCount: RECENT_LATENCY_COUNT,
			failureLatencyPenaltySec: FAILURE_LATENCY_PENALTY_SEC,
		};
	}

	private _executeWithFallback(
		model: string,
		messages: Message[],
		optionalParams: Record<string, unknown>,
		previousError?: Error,
		modelResolutionTrace: ModelResolutionTraceCollector = createModelResolutionTraceCollector(),
	): Promise<Record<string, unknown>> {
		const ctx = this._buildExecContext();
		return executeWithFallback(
			ctx,
			{
				model: model,
				messages: messages,
				optionalParams: optionalParams,
				previousError: previousError,
				modelResolutionTrace: modelResolutionTrace,
			},
			{
				getCandidate: (m, msgs, route) => this.getAvailableDeployment(m, msgs, optionalParams, route),
				estimateInputTokens: (msgs) => this._estimateInputTokens(msgs, optionalParams),
				estimateInputTokenUpperBound: (msgs) => countInputTokenUpperBound(msgs, optionalParams["tools"]),
				executeRequest: (prov, dep, msgs, params, signal) => this._executeRequest(prov, dep, msgs, params, signal),
				matchDeploymentPattern: (dep, m) => this._matchDeploymentPattern(dep, m),
			},
		);
	}

	/**
	 * 执行请求，并在 DeepSeek 拒绝推理回显时关闭思考重试一次。
	 *
	 * 代理侧已经为停在工具循环里的 Responses 请求补齐占位推理
	 * （providers/compatibility/deepseekResponsesHistory.ts）；这里仍被拒绝说明上游校验规则变化，
	 * 此时降级为不思考比直接把 400 抛给客户端更可解释，代价是这一次回答没有思维链。
	 * @param model - 逻辑模型名
	 * @param messages - 消息列表
	 * @param optionalParams - 请求参数（含原生 Responses 请求体）
	 * @param modelResolutionTrace - 模型解析轨迹
	 */
	private async _executeWithFallbackOrDowngradeThinking(
		model: string,
		messages: Message[],
		optionalParams: Record<string, unknown>,
		modelResolutionTrace: ModelResolutionTraceCollector,
	): Promise<Record<string, unknown>> {
		try {
			return await this._executeWithFallback(model, messages, optionalParams, undefined, modelResolutionTrace);
		} catch (error) {
			const downgradedBody = buildThinkingDowngradedResponsesBody(
				optionalParams[ROUTER_CALL_TYPE_PARAM],
				optionalParams[ROUTER_RESPONSES_BODY_PARAM],
			);
			if (
				downgradedBody === undefined ||
				optionalParams[DEEPSEEK_THINKING_DOWNGRADE_PARAM] === true ||
				!isThinkingReplayRejection(error)
			) {
				throw error;
			}
			logger.warn(`[Router] ${model} 的历史未被上游接受（推理回显），已关闭思考重试一次`);
			return await this._executeWithFallback(
				model,
				messages,
				{
					...optionalParams,
					[ROUTER_RESPONSES_BODY_PARAM]: downgradedBody,
					[DEEPSEEK_THINKING_DOWNGRADE_PARAM]: true,
				},
				undefined,
				modelResolutionTrace,
			);
		}
	}

	/**
	 * PY: completion(model, messages, **kwargs) 透传 kwargs
	 * @param model - 逻辑模型名
	 * @param messages - 消息列表
	 * @param optionalParams - 请求参数（含 stream/temperature/fallbacks/mock_testing_*）
	 * @param modelResolutionTrace
	 */
	async completion(
		model: string,
		messages: Message[],
		optionalParams: Record<string, unknown> = {},
		modelResolutionTrace: ModelResolutionTraceCollector = createModelResolutionTraceCollector(),
	): Promise<Record<string, unknown>> {
		optionalParams = normalizeMockTestingParams(optionalParams);
		if (Array.isArray(optionalParams["fallbacks"])) {
			const seen = new Set<string>();
			optionalParams["fallbacks"] = (optionalParams["fallbacks"] as string[]).filter((fb) => {
				if (seen.has(fb)) {
					return false;
				}
				seen.add(fb);
				return true;
			});
		}
		const rateLimitDispatch = shouldDispatchMockRateLimit(optionalParams, model);
		if (rateLimitDispatch.dispatch) {
			throw rateLimitDispatch.error;
		}
		const retryAttempt = optionalParams["retry"];
		if (typeof retryAttempt === "number" && retryAttempt > 0) {
			let previousForModel = this._previousModels.get(model);
			if (!previousForModel) {
				previousForModel = [];
				this._previousModels.set(model, previousForModel);
			}
			previousForModel.push(retryAttempt);
			logger.debug(`Retrying request with num_retries: ${retryAttempt}`);
		}
		try {
			const silentModel = optionalParams["silent_model"];
			if (typeof silentModel === "string" && silentModel.length > 0) {
				const realResult = await this._executeWithFallbackOrDowngradeThinking(
					model,
					messages,
					optionalParams,
					modelResolutionTrace,
				);
				// 旁路评估不参与调用方的首字等待，尤其不能覆盖还在等待首帧的主请求。
				withoutFallbackTiming(() =>
					this._executeWithFallback(silentModel, messages, { ...optionalParams, isSilentCall: true }),
				).catch(() => {
					// silent_model 失败仅记录，不抛
				});
				return realResult;
			}
			return await this._executeWithFallbackOrDowngradeThinking(model, messages, optionalParams, modelResolutionTrace);
		} catch (error) {
			attachModelResolutionMetadataToError(error, modelResolutionTrace);
			throw error;
		}
	}

	/**
	 * 标准图片生成入口。复用 Router 的 deployment 选择、重试、fallback、cooldown
	 * 与响应元数据，但由 Provider 使用图片生成协议构造上游请求。
	 * @param model - 逻辑模型名
	 * @param prompt - 图片提示词
	 * @param optionalParams - 图片生成参数
	 */
	async imageGeneration(model: string, prompt: string, optionalParams: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		return this.completion(model, [{ role: "user", content: prompt }], {
			...optionalParams,
			[ROUTER_CALL_TYPE_PARAM]: "image_generation",
		});
	}

	/**
	 * Standard image editing entry point using the same deployment/fallback machinery as generation.
	 * @param model - Logical image model
	 * @param prompt - Editing instructions
	 * @param images - Source image bytes
	 * @param optionalParams - Edit output options and optional mask
	 */
	async imageEdit(
		model: string,
		prompt: string,
		images: Array<{ data: Uint8Array; mediaType: string }>,
		optionalParams: Record<string, unknown> = {},
	): Promise<Record<string, unknown>> {
		return this.completion(model, [{ role: "user", content: prompt }], {
			...optionalParams,
			[ROUTER_CALL_TYPE_PARAM]: "image_edit",
			[ROUTER_IMAGE_EDIT_INPUTS_PARAM]: images,
		});
	}

	/**
	 * 同步 completion 已移除（饿死事件循环风险）。调用方请改用 `await router.completion(...)`。
	 * @param _model - 保留参数签名兼容
	 * @param _messages - 保留参数签名兼容
	 * @param _optionalParams - 保留参数签名兼容
	 * @param _timeoutMs - 保留参数签名兼容，缺省 DEFAULT_COMPLETION_SYNC_TIMEOUT_MS
	 * @throws {RouterCompletionSyncRemovedError} 总是抛出
	 */
	completionSync(
		_model: string,
		_messages: Message[],
		_optionalParams: Record<string, unknown> = {},
		_timeoutMs = DEFAULT_COMPLETION_SYNC_TIMEOUT_MS,
	): Record<string, unknown> {
		throw new RouterCompletionSyncRemovedError(
			"Router.completionSync 已移除（饿死事件循环风险）。请改用 `await router.completion(model, messages, params)` 异步调用。",
		);
	}

	/**
	 * 异步入口：mock_testing_* 钩子分发（与 completion 等价，但显式处理异步异常）
	 * @param model - 逻辑模型名
	 * @param messages - 消息列表
	 * @param optionalParams - 请求参数
	 */
	async acompletion(model: string, messages: Message[], optionalParams: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
		optionalParams = normalizeMockTestingParams(optionalParams);
		try {
			tryDispatchMockTestingExceptions(optionalParams, model, this._runtimeState().fallbackHandler);
		} catch (mockErr) {
			return this._executeWithFallback(model, messages, optionalParams, mockErr as Error);
		}
		return this.completion(model, messages, optionalParams);
	}

	/**
	 * 把 deployment 标记为冷却（供 test/外部调用）
	 * @param modelName - deployment model_name
	 */
	markFailed(modelName: string): void {
		this._cooldownManager.markFailed(modelName, this._runtimeState().cooldownTimeMs);
	}

	/**
	 * 真实调用成功后重置连续失败计数，迟到的成功不能解除更新的冷却。
	 * @param deployment - 实际成功的部署
	 */
	recordDeploymentSuccess(deployment: Deployment): void {
		this._cooldownManager.recordSuccess(getDeploymentKey(deployment));
	}

	/**
	 * 直连端点复用 RouterExecution 的失败统计与冷却决策。
	 * @param deployment - 实际失败的部署
	 * @param error - 上游拒绝或传输错误
	 */
	recordDeploymentFailure(deployment: Deployment, error: Error): void {
		recordDeploymentFailure(this._runtimeState(), this._cooldownManager, deployment, error);
	}

	/**
	 * 解析逻辑模型并返回完整 alias 路径。
	 * @param model - 原始模型名
	 */
	resolveModelGroupWithTrace(model: string): ModelGroupResolution {
		return this._runtimeState().fallbackHandler.resolveModelGroupWithTrace(model);
	}

	/**
	 * @param model
	 * @param fallbackDepth
	 */
	getNextFallbackWithTrace(model: string, fallbackDepth: number): ModelGroupResolution | null {
		return this._runtimeState().fallbackHandler.getNextFallbackWithTrace(model, fallbackDepth);
	}

	/**
	 * @param model
	 * @param fallbackDepth
	 */
	getNextFallback(model: string, fallbackDepth: number): string | null {
		return this._runtimeState().fallbackHandler.getNextFallback(model, fallbackDepth);
	}

	/**
	 * 按配置展开整棵 fallback 树，返回请求失败后依次尝试的候选。
	 * 直连端点（Anthropic Messages / Chat 流式中途切换）没有 RouterExecution 的请求上下文，
	 * 由它们按这份序列自行推进。
	 * @param model - 请求的模型组
	 * @param limit - 展开上限，缺省用 max_fallbacks
	 */
	getFallbackPlan(model: string, limit?: number): FallbackPlanEntry[] {
		const runtime = this._runtimeState();
		return runtime.fallbackHandler.getFallbackPlan(model, limit ?? runtime.maxFallbacks);
	}

	/** fallback 链最大跳数上限（max_fallbacks 配置，防环型配置死循环） */
	get maxFallbacks(): number {
		return this._runtimeState().maxFallbacks;
	}

	/**
	 * 判断模型是否为已知模型（忽略冷却状态）。
	 * 对齐 PY route_llm_request 的 model 校验层（model_list / has_model_id /
	 * model_group_alias / deployment_names，litellm/proxy/route_llm_request.py:477-498）：
	 * 未知模型应返回 400（PY ProxyModelNotFoundError），已知但全部署冷却返回 429。
	 * 供端点层（AnthropicUpstreamDispatch 等）构造 400/429 响应。
	 * @param model - 客户端请求的逻辑模型名
	 */
	hasModel(model: string): boolean {
		const runtime = this._runtimeState();
		const resolved = runtime.fallbackHandler.resolveModelGroup(model);
		return isKnownModel(runtime.deployments, (dep, m) => this._matchDeploymentPattern(dep, m), resolved, model);
	}

	/**
	 * 该模型组当前是否可能落到 CLIProxy deployment。
	 *
	 * 启动窗口的请求路径用它在「等子进程就绪」与「立即 fallback」之间选择：组内含 CLIProxy
	 * deployment 时等待是有意义的，否则不必占用请求时间。判定与 ProviderRegistry 一致
	 * （{@link isCliProxyDeploymentParams}），并且沿用冷却过滤，全部署冷却时不再等。
	 * @param model - 客户端请求的逻辑模型名或 alias
	 * @returns 组内是否存在可用的 CLIProxy deployment
	 */
	hasCliProxyDeploymentForModel(model: string): boolean {
		return this._getDeploymentsForModel(model).some((deployment) => isCliProxyDeploymentParams(deployment.litellm_params));
	}

	/**
	 * 返回模型组的冷却上下文，供端点构造 Python 风格 no-deployments 错误
	 * （对齐 PY router.py get_available_deployment 抛 RouterRateLimitError 的字段来源）：
	 * - cooldownSeconds：组内冷却 deployment 的最小配置 cooldown_time（PY get_min_cooldown 取
	 *   CooldownCacheValue.cooldown_time 配置时长而非剩余时间）；无冷却条目时为 Router 默认 cooldown_time
	 * - cooldownList：当前全部冷却中的 deployment id（PY cooldown_list 为全模型组范围，
	 *   见 cooldown_handlers.py _get_cooldown_deployments）
	 * - preCallChecks：Router pre_call_checks 开关
	 * @param model - 客户端请求的逻辑模型名
	 */
	getNoAvailableDeploymentInfo(model: string): NoDeploymentsErrorInfo {
		const runtime = this._runtimeState();
		const resolved = runtime.fallbackHandler.resolveModelGroup(model);
		const groupKeys = runtime.deployments
			.filter((dep) => this._matchDeploymentPattern(dep, resolved))
			.map((dep) => getDeploymentKey(dep));
		const allKeys = runtime.deployments.map((dep) => getDeploymentKey(dep));
		const groupCooldowns = this._cooldownManager.getActiveCooldowns(groupKeys);
		const allCooldowns = this._cooldownManager.getActiveCooldowns(allKeys);
		const cooldownMs =
			groupCooldowns.length > 0
				? Math.min(...groupCooldowns.map(([, cacheValue]) => cacheValue.cooldown_time))
				: runtime.cooldownTimeMs;
		return {
			cooldownSeconds: cooldownMs / 1000,
			cooldownList: allCooldowns.map(([deploymentKey]) => deploymentKey),
			preCallChecks: runtime.preCallChecks,
			...(groupCooldowns.length === 0 ? {} : { cooldownContext: buildCooldownDiagnostics(groupCooldowns) }),
		};
	}

	private static _validateRoutingArgs(args?: { ttft_percentile?: number }): void {
		const value = args?.ttft_percentile;
		if (value !== undefined && (!Number.isFinite(value) || value <= 0 || value > 1)) {
			throw new Error("ttft_percentile must be greater than 0 and at most 1");
		}
	}

	/**
	 * @param deployment
	 * @param value
	 */
	recordDeploymentTtft(deployment: Deployment, value: number): void {
		if (!Number.isFinite(value) || value < 0) {
			return;
		}
		const key = getDeploymentKey(deployment);
		const samples = this._ttftSamples.get(key) ?? [];
		samples.push(value);
		if (samples.length > RECENT_LATENCY_COUNT) {
			samples.shift();
		}
		this._ttftSamples.set(key, samples);
		const percentile = this._runtimeState().routingStrategyArgs?.ttft_percentile;
		const selected =
			percentile === undefined
				? samples.reduce((sum, sample) => sum + sample, 0) / samples.length
				: [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * percentile) - 1]!;
		this._ttft.set(key, selected);
	}

	/**
	 * 仅供旧的同步观察路径增减活跃请求计数。
	 *
	 * 并发限制由 `acquireActiveRequestSlot` / `acquireAliasConcurrency`
	 * 的 FIFO 门禁负责；这里不再做拒绝判定，避免绕过队列直接抛 429。
	 * @param modelName - deployment key（或带前缀的 alias 资源键）
	 * @param delta - 增量（正/负）
	 */
	trackActiveRequest(modelName: string, delta: number): void {
		const current = this._activeRequests.get(modelName) ?? 0;
		this._activeRequests.set(modelName, Math.max(0, current + delta));
	}

	/**
	 * 取得某 deployment 的并发名额。
	 *
	 * `max_parallel_requests` 从当前请求的部署快照读取；缺省/非法值不限制。满额时
	 * 挂起等待，出队按到达顺序（FIFO），期间把在途日志状态写为排队中。
	 * @param deployment - 已选中的部署
	 * @returns 释放函数（请求尝试结束或流结束调用，幂等）
	 */
	async acquireActiveRequestSlot(deployment: Deployment): Promise<() => void> {
		const raw = deployment.litellm_params["max_parallel_requests"];
		const limit = typeof raw === "number" ? raw : undefined;
		return await this._concurrencyGate.acquire(getDeploymentKey(deployment), limit);
	}

	/**
	 * 取得请求所经 alias（含链上其它公开别名）的并发名额。
	 *
	 * 每条请求先拿齐本次别名解析路径上的名额，再进入部署并发门禁；两者都用同一套
	 * FIFO 队列。没有任何 alias 路径时返回空释放函数。调用方负责在整个请求结束后释放。
	 * @param model - 客户端请求的模型名
	 */
	async acquireAliasConcurrency(model: string): Promise<() => void> {
		const targets = this._runtimeState().fallbackHandler.getModelGroupAliasConcurrencyTargets(model);
		if (targets.length === 0) {
			return () => undefined;
		}
		const releases: Array<() => void> = [];
		try {
			for (const target of targets) {
				releases.push(await this._concurrencyGate.acquire(`alias:${target.alias}`, target.limit));
			}
		} catch (error) {
			for (const release of releases.reverse()) {
				release();
			}
			throw error;
		}
		return () => {
			for (const release of releases.reverse()) {
				release();
			}
		};
	}

	/**
	 * 统计当前在途请求数，可按 deployment 过滤。
	 *
	 * CLIProxy 升级前要等这些请求写完再重启进程，否则 SSE 会被截断。
	 * 只统计仍然出现在当前部署快照里的 deployment：已下线的部署不会再有新请求。
	 * @param isIncluded - 可选的部署过滤器
	 */
	getActiveRequestCount(isIncluded?: (deployment: Deployment) => boolean): number {
		let total = 0;
		for (const deployment of this._runtimeState().deployments) {
			if (isIncluded && !isIncluded(deployment)) {
				continue;
			}
			total += this._activeRequests.get(getDeploymentKey(deployment)) ?? 0;
		}
		return total;
	}
}
