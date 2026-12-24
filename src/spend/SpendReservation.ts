/**
 * Endpoint Spend reservation orchestration.
 *
 * Uses Router read-only views to conservatively estimate every reachable deployment,
 * then owns one request-local lease heartbeat until the endpoint settles/releases it.
 */

import type { Request } from "express";
import type { BudgetGuardDecision } from "../auth/BudgetGuard";
import type { CustomCostPerToken } from "../types/pricing";
import { lookupModelCostPerToken } from "../cost/CostCalculator";
import { ApiError } from "../core/api/ApiError";
import { createModuleLogger } from "../core/utils/logger";
import type { DrizzleDb } from "../core/db/Database";
import { getModelGroupName } from "../router/RouterModelGroupCache";
import { extractDeploymentCustomCost, resolveDeploymentProvider } from "../router/RouterSpendInfo";
import { markTrace } from "../observability/RequestTrace";
import type { Deployment } from "../types/router";
import { CallType } from "../types/spend";
import { createActiveRequestJournal, type ActiveRequestJournal } from "./ActiveRequestJournal";
import { getOrCreateSpendRequestId, hasClientSuppliedRequestId } from "./log/SpendRequestId";
import { registerActiveRequest, removeActiveRequest, startActiveRequestHeartbeat } from "./ledger/ActiveRequestStore";
import type { ActiveRequestRegistration } from "./ledger/ActiveRequestStore";
import {
	buildSpendReservationScopes,
	estimateSpendFromPromptTokens,
	measureReservationPrompt,
	reserveSpend,
	startSpendReservationHeartbeat,
} from "./ledger/SpendReservationLedger";
import type { SpendReservationHeartbeat } from "./ledger/SpendReservationLedger";

/** Router 估算只依赖的只读接口。 */
export interface SpendReservationRouterView {
	/**
	 *
	 */
	getDeployments(): Deployment[];
	/**
	 *
	 */
	getFallbacks(): Record<string, string[]>;
	/**
	 * 取得这次请求经过的 alias 并发名额；满额时按 FIFO 等待，返回释放函数。
	 * 可选是为了兼容只覆盖记账查询面的测试替身；生产 Router 始终实现。
	 */
	acquireAliasConcurrency?(model: string): Promise<() => void>;
}

const logger = createModuleLogger("SpendReservation");

/** Endpoint 成功预留后的请求级状态。 */
export interface EndpointSpendReservation {
	/**
	 *
	 */
	readonly requestId: string;
	/**
	 *
	 */
	readonly heartbeat?: SpendReservationHeartbeat;
	/**
	 * 在途登记的落库承诺（仅服务端自生成 request_id 时异步化）。
	 *
	 * 登记只服务 Dashboard 的「进行中」列表，不参与预算判定，因此不必挡在上游请求前；
	 * 但如果请求在上游立刻失败，终结动作可能先于登记落库，删除变成空操作、留下一行
	 * 15 分钟租约的幽灵记录。终结前先等它落地即可避免该顺序问题。
	 */
	readonly registration?: Promise<void>;
}

/** 请求级 Provider/账务终结器；同一请求的成功、失败、断连只能提交一次。 */
export interface EndpointSpendLifecycle {
	/** 标记即将调用 Provider，并同步暴露此前 heartbeat 失败。 */
	markProviderStarted(): void;
	/** 幂等执行唯一终结动作；并发调用共享同一 Promise。 */
	finalize(action: () => Promise<void>): Promise<void>;
	/** 是否已开始执行终结动作，包括账务动作失败的情况。 */
	isFinalized(): boolean;
	/** 停止 heartbeat；可重复调用。 */
	stop(): void;
}

function combineSpendHeartbeats(...heartbeats: SpendReservationHeartbeat[]): SpendReservationHeartbeat {
	return {
		markProviderStarted: (): void => {
			for (const heartbeat of heartbeats) {
				heartbeat.markProviderStarted();
			}
		},
		renewNow: async (): Promise<boolean> => {
			const results = await Promise.all(heartbeats.map((heartbeat) => heartbeat.renewNow()));
			return results.every(Boolean);
		},
		stop: (): void => {
			for (const heartbeat of heartbeats) {
				heartbeat.stop();
			}
		},
	};
}

/**
 * 生产 Drizzle 实例始终具备这些能力。部分 endpoint 单元测试传入只覆盖旧 SpendLog
 * 查询面的轻量适配器；这类适配器不支持 ActiveRequests 时跳过实时列表登记，
 * 但仍保留原有 reservation / SpendLog 测试路径。
 * @param db - 待检测的 Drizzle 数据库实例
 */
function supportsActiveRequestTracking(db: DrizzleDb): boolean {
	const candidate = db as unknown as Record<string, unknown>;
	return (
		typeof candidate["transaction"] === "function" &&
		typeof candidate["select"] === "function" &&
		typeof candidate["insert"] === "function" &&
		typeof candidate["delete"] === "function" &&
		typeof candidate["update"] === "function"
	);
}

/**
 * 创建请求级幂等生命周期，统一 heartbeat 与唯一账务终结动作。
 * @param reservation - endpoint spend reservation
 */
export function createEndpointSpendLifecycle(reservation: EndpointSpendReservation | undefined): EndpointSpendLifecycle {
	let finalized: Promise<void> | undefined;
	let stopped = false;
	const stop = (): void => {
		if (stopped) {
			return;
		}
		stopped = true;
		reservation?.heartbeat?.stop();
	};
	return {
		markProviderStarted: (): void => reservation?.heartbeat?.markProviderStarted(),
		finalize: (action: () => Promise<void>): Promise<void> => {
			finalized ??= Promise.resolve()
				// 先让在途登记落地，终结时的删除才删得掉；失败只影响展示，不阻断终结。
				.then(async () => await reservation?.registration?.catch(() => undefined))
				.then(action)
				.finally(stop);
			return finalized;
		},
		isFinalized: (): boolean => finalized !== undefined,
		stop: stop,
	};
}

function fallbackTargets(fallbacks: Record<string, string[]>, model: string): string[] {
	const strippedModel = model.includes("/") ? model.slice(model.indexOf("/") + 1) : model;
	return fallbacks[model] ?? fallbacks[strippedModel] ?? fallbacks["*"] ?? [];
}

function collectReachableModelGroups(model: string, fallbacks: Record<string, string[]>): Set<string> {
	const groups = new Set<string>();
	const pending = [model];
	while (pending.length > 0) {
		const current = pending.shift()!;
		if (groups.has(current)) {
			continue;
		}
		groups.add(current);
		for (const fallback of fallbackTargets(fallbacks, current)) {
			if (!groups.has(fallback)) {
				pending.push(fallback);
			}
		}
	}
	return groups;
}

function conservativeDeploymentCost(deployment: Deployment): CustomCostPerToken {
	const deploymentModel = deployment.litellm_params.model;
	const custom = extractDeploymentCustomCost(deployment);
	const modelPrice = lookupModelCostPerToken(deploymentModel, undefined, deployment.litellm_params.custom_llm_provider);
	const inputPrice = custom?.input_cost_per_token ?? modelPrice?.input_cost_per_token;
	const outputPrice = custom?.output_cost_per_token ?? modelPrice?.output_cost_per_token;
	if (inputPrice === undefined || outputPrice === undefined) {
		throw ApiError.unavailable(`deployment 模型价格不完整: ${deploymentModel}`);
	}
	const conservativeInputPrice = Math.max(
		inputPrice,
		custom?.cache_creation_input_token_cost ?? inputPrice,
		custom?.cache_read_input_token_cost ?? inputPrice,
	);
	return {
		input_cost_per_token: conservativeInputPrice,
		output_cost_per_token: outputPrice,
		cache_creation_input_token_cost: conservativeInputPrice,
		cache_read_input_token_cost: conservativeInputPrice,
	};
}

/**
 * 递归覆盖原模型组及 fallback 候选，按每个 deployment 的实际 model/custom cost 估算并取最大值。
 * 无法精确匹配模型组时，保守纳入 Router 的全部 deployments。
 * @param router
 * @param model
 * @param requestBody
 * @throws {ApiError} 当没有 deployment、价格不完整或费用无法估算时
 */
export function estimateRouterSpendReservation(
	router: SpendReservationRouterView,
	model: string,
	requestBody: Record<string, unknown>,
): number {
	const metrics = measureReservationPrompt(requestBody);
	return estimateRouterCostsWithTokens(router, model, requestBody, metrics.promptTokens);
}

/**
 * 预算充裕时的预留金额：按「1 字节 = 1 token」的严格上界，不做分词。
 *
 * 这个值只会偏高、不会偏低（token 切分同一段字节流且每个 token 至少 1 字节），因此
 * 用它预留不会削弱预算约束，只是把「分词算精确值」换成「直接取安全上界」。只有在余量
 * 高于上界 1.5 倍、分词结果不可能改变判定时才走这条路径。
 * @param router - Router 只读视图
 * @param model - 请求的模型组
 * @param requestBody - 请求体
 * @throws {ApiError} 当没有 deployment 或费用无法估算时
 */
export function estimateRouterSpendReservationUpperBound(
	router: SpendReservationRouterView,
	model: string,
	requestBody: Record<string, unknown>,
): number {
	const metrics = measureReservationPrompt(requestBody, { skipTokenization: true });
	return estimateRouterCostsWithTokens(router, model, requestBody, metrics.jsonBytes);
}

/**
 * 按已算好的 token 数遍历候选 deployment 取最大费用。
 *
 * 相同价格特征的 deployment 只算一次：候选列表通常覆盖全部 deployment（30 个左右），
 * 而它们共享少数几套价格，逐个重算既无收益又放大误差面。
 * @param router - Router 只读视图
 * @param model - 请求的模型组
 * @param requestBody - 请求体（只用于读取输出上限）
 * @param promptTokens - 输入 token 数
 * @throws {ApiError} 当没有 deployment 或费用无法估算时
 */
function estimateRouterCostsWithTokens(
	router: SpendReservationRouterView,
	model: string,
	requestBody: Record<string, unknown>,
	promptTokens: number,
): number {
	const deployments = router.getDeployments();
	if (deployments.length === 0) {
		throw ApiError.unavailable(`没有可用于费用预留的 deployment: ${model}`);
	}
	const reachableGroups = collectReachableModelGroups(model, router.getFallbacks());
	const reachable = deployments.filter((deployment) => reachableGroups.has(getModelGroupName(deployment)));
	const other = deployments.filter((deployment) => !reachableGroups.has(getModelGroupName(deployment)));
	// Router 的公共读取接口不暴露 context-window/content-policy fallback；全部 deployment
	// 都必须纳入上界，普通/wildcard fallback 只用于稳定地优先计算已知可达候选。
	const candidates = [...reachable, ...other];
	const seen = new Set<string>();
	let maximum = 0;
	for (const deployment of candidates) {
		const deploymentModel = deployment.litellm_params.model;
		// provider 与落账口径一致（custom_llm_provider ?? 模型名前缀）：预算预留与实际扣费
		// 必须用同一套折扣/保证金，否则预算边界会出现预留通过、落账 429 的错位。
		const custom = conservativeDeploymentCost(deployment);
		const provider = resolveDeploymentProvider(deployment);
		const signature = `${deploymentModel}\u0000${provider ?? ""}\u0000${JSON.stringify(custom ?? null)}`;
		if (seen.has(signature)) {
			continue;
		}
		seen.add(signature);
		const estimate = estimateSpendFromPromptTokens(deploymentModel, promptTokens, requestBody, custom, provider);
		if (!Number.isFinite(estimate) || estimate < 0) {
			throw ApiError.unavailable(`deployment 模型费用无法估算: ${deploymentModel}`);
		}
		maximum = Math.max(maximum, estimate);
	}
	return maximum;
}

/** 快速路径要求的最小余量倍数：余量达到严格上界的该倍数才允许跳过分词。 */
const RESERVATION_FAST_PATH_HEADROOM_FACTOR = 1.5;

/**
 * 选择本次预留金额。
 *
 * 预算余量远高于「1 字节 = 1 token」的严格上界时，分词结果不可能改变判定，直接按字节
 * 上界预留、省掉整包编码；否则按精确分词取最大上界。没有预算守卫上下文（单测、内部调用）
 * 时一律走精确口径，保持既有语义。
 * @param req - 当前请求（携带预算守卫结论）
 * @param router - Router 只读视图
 * @param model - 请求的模型组
 * @param requestBody - 请求体
 * @throws {ApiError} 当没有 deployment 或费用无法估算时
 */
function reserveAmountForRequest(
	req: Request,
	router: SpendReservationRouterView,
	model: string,
	requestBody: Record<string, unknown>,
): number {
	return chooseReservationAmount(router, model, requestBody, req.budgetGuard);
}

/**
 * 按预算守卫结论选择预留金额；导出以便单测直接验证「跳过精确估算」的边界。
 * @param router - Router 只读视图
 * @param model - 请求的模型组
 * @param requestBody - 请求体
 * @param guard - 预算守卫结论；缺省走精确口径
 * @throws {ApiError} 当没有 deployment 或费用无法估算时
 */
export function chooseReservationAmount(
	router: SpendReservationRouterView,
	model: string,
	requestBody: Record<string, unknown>,
	guard?: BudgetGuardDecision,
): number {
	if (guard !== undefined && guard.budgeted === false) {
		// 没有带上限的预算主体时，预留金额不参与任何余额判定；按字节上界计算即可，
		// 不要为了一个用不到的数字把整包请求体编码一遍。
		return estimateRouterSpendReservationUpperBound(router, model, requestBody);
	}
	if (guard === undefined || guard.headroom === null) {
		return estimateRouterSpendReservation(router, model, requestBody);
	}
	const upperBound = estimateRouterSpendReservationUpperBound(router, model, requestBody);
	if (guard.headroom >= upperBound * RESERVATION_FAST_PATH_HEADROOM_FACTOR) {
		return upperBound;
	}
	return estimateRouterSpendReservation(router, model, requestBody);
}

/**
 * 为 endpoint 创建 reservation，并在成功后立即启动请求级 heartbeat。
 * @param db
 * @param router
 * @param req
 * @param model
 * @param requestBody
 * @param optionsOrCostMode - 计费模式与记账选项；`startTime` 必须是请求到达时刻（`requestArrivalTime(req)`），在途行与最终 SpendLog 共用它作为 TTFT 起点
 */
export async function reserveEndpointSpend(
	db: DrizzleDb | undefined,
	router: SpendReservationRouterView,
	req: Request,
	model: string,
	requestBody: Record<string, unknown>,
	optionsOrCostMode:
		| "token"
		| "image"
		| "audio"
		| { costMode?: "token" | "image" | "audio"; callType?: CallType; startTime?: Date; logRequestBody?: Record<string, unknown> } = {},
): Promise<EndpointSpendReservation | undefined> {
	if (!db || !req.auth) {
		return undefined;
	}
	const options = typeof optionsOrCostMode === "string" ? { costMode: optionsOrCostMode } : optionsOrCostMode;
	const costMode = options.costMode ?? "token";
	const requestId = getOrCreateSpendRequestId(req);
	const scopes = buildSpendReservationScopes(req.auth);
	const activeRequestTrackingSupported = supportsActiveRequestTracking(db);
	// 在途日志补写器挂在请求上：流式端点深处（首个 chunk）也能直接补写 TTFT。
	// 它与数据库写入无关，因此先同步装上，避免为了展示数据把首个上游请求挡在后面。
	const armJournal = (): { heartbeat?: SpendReservationHeartbeat; journal?: ActiveRequestJournal } => {
		if (!activeRequestTrackingSupported) {
			return {};
		}
		const journal = createActiveRequestJournal(db, requestId, model);
		journal.observeUpstream();
		req.activeRequestJournal = journal;
		return { heartbeat: startActiveRequestHeartbeat(db, requestId), journal: journal };
	};
	const writeRegistration = (deferBody: boolean): Promise<ActiveRequestRegistration> => {
		if (!activeRequestTrackingSupported) {
			return Promise.resolve({});
		}
		return registerActiveRequest(db, {
			req: req,
			requestId: requestId,
			model: model,
			callType: options.callType ?? CallType.ACompletion,
			startTime: options.startTime,
			requestBody: options.logRequestBody ?? requestBody,
			// 只有必须等登记落库才放行上游的路径（客户端自带 request_id）才推迟正文：
			// 那时把正文一起等，等于让重复拦截多付一次块判存与大插入。
			deferBody: deferBody,
		});
	};
	/**
	 * 在途登记的两种等待策略。
	 *
	 * 客户端自带 request_id（x-request-id / idempotency-key）时，登记是重复请求的唯一
	 * 拦截点，必须等它落库再放行上游；服务端自生成的 UUID 不可能重复，登记退化为纯
	 * 展示数据，异步落库即可省下一次前置往返。
	 */
	const register = async (): Promise<{
		heartbeat?: SpendReservationHeartbeat;
		journal?: ActiveRequestJournal;
		registration?: Promise<void>;
	}> => {
		if (!activeRequestTrackingSupported) {
			return {};
		}
		const armed = armJournal();
		// 正文落到在途行上是纯展示数据：登记成功后补写，绝不挡在请求前面。
		const attachBody = (registration: ActiveRequestRegistration): void => {
			if (registration.pendingBody !== undefined) {
				armed.journal?.attachBody(registration.pendingBody);
			}
		};
		if (hasClientSuppliedRequestId(req)) {
			// 客户端自带 request_id：登记行是重复请求的唯一拦截点，必须等它落库才放行上游；
			// 但正文已经不在这次等待里了，所以这里只剩一条插入。
			attachBody(await writeRegistration(true));
			return { heartbeat: armed.heartbeat, journal: armed.journal };
		}
		// 再往后推一个宏任务：登记要先按内容寻址查一次块（真实请求里 150 个 id、十几毫秒），
		// 这些往返和「把请求发给上游」没有因果关系，没理由占在首字时间上。
		const registration = new Promise<void>((resolve) => {
			setImmediate(() => {
				void writeRegistration(false).then(
					(registered: ActiveRequestRegistration) => {
						attachBody(registered);
						resolve();
					},
					(error: unknown) => {
						logger.warn("在途请求登记失败，仅影响进行中列表", {
							requestId: requestId,
							error: error instanceof Error ? error.message : String(error),
						});
						resolve();
					},
				);
			});
		});
		return { heartbeat: armed.heartbeat, journal: armed.journal, registration: registration };
	};
	if (scopes.length === 0) {
		// 没有任何预算主体：不估算、不写预留行，只保活用于在途登记。
		const pending = await register();
		return { requestId: requestId, heartbeat: pending.heartbeat, registration: pending.registration };
	}
	if (costMode !== "token") {
		throw ApiError.unavailable(`${costMode} endpoint 的实际费用无法由 token CostCalculator 可靠上界估算`);
	}
	markTrace("reservation_start");
	const reserved = reserveAmountForRequest(req, router, model, requestBody);
	const pending = await register();
	const activeHeartbeat = pending.heartbeat;
	try {
		const reservation = await reserveSpend(db, { requestId: requestId, reserved: reserved, scopes: scopes });
		if (reservation.status === "duplicate") {
			throw ApiError.conflict(`重复的 request_id: ${requestId}`);
		}
		markTrace("reservation_done");
		return {
			requestId: requestId,
			heartbeat: combineSpendHeartbeats(
				startSpendReservationHeartbeat(db, requestId),
				...(activeHeartbeat === undefined ? [] : [activeHeartbeat]),
			),
			registration: pending.registration,
		};
	} catch (error) {
		activeHeartbeat?.stop();
		if (activeRequestTrackingSupported) {
			// 登记可能还在飞：先等它落库，删除才删得掉。
			await pending.registration?.catch(() => undefined);
			await removeActiveRequest(db, requestId).catch(() => undefined);
		}
		throw error;
	}
}
