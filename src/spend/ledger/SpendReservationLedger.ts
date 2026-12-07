/**
 * 预算预留账本：估算上界、跨实例预留、租约续期、释放与结算。
 *
 * 单独拆出来的理由：它维护的是「请求执行前先占用预算」这一约束，跨请求共享状态只存在于
 * 数据库行与 advisory lock 里，与日志字段构建、最终 SpendLog 写入没有关系。单独成块后，
 * 预留语义（幂等、过期接管、余额重检）可以在不改动结算与日志代码的前提下被审阅和测试。
 *
 * 日志器名沿用 `SpendTracker`：线上按模块名检索的既有查询与告警要继续命中这些日志。
 */

import { get_encoding } from "tiktoken";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { ApiError } from "../../core/api/ApiError";
import { createModuleLogger } from "../../core/utils/logger";
import { costPerToken } from "../../cost/CostCalculator";
import type { CustomCostPerToken } from "../../cost/CostCalculator";
import { adjustCost, costTrackingConfigService, resolveCostProvider } from "../../cost/CostTrackingConfig";
import type * as schema from "../../db/schema";
import { spendRepositoryFor } from "../../repositories/SpendRepository";
import { parseReservationScopeKey, reservationScopeKey } from "../../repositories/SpendReservationRepository";
import type { UserAPIKeyAuth } from "../../types/auth";
import type { SpendReservationInput, SpendReservationResult, SpendReservationScope } from "../../types/spend";

const logger = createModuleLogger("SpendTracker");

const DEFAULT_RESERVATION_COMPLETION_TOKENS = 4096;
/**
 * 快速路径的字节/token 估算比。
 *
 * cl100k_base 在英文与代码上约 3.5~4 字节一个 token，中文约 2 字节。快速路径只在预算
 * 余量超过「1 字节 = 1 token」的严格上界时才启用，因此这里偏小的比值最多把金额压低
 * 数倍，仍被上界与余量共同兜住；不能用它替代预算紧张时的精确分词。
 */
const RESERVATION_BYTES_PER_TOKEN = 3.5;
let reservationTokenizer: ReturnType<typeof get_encoding> | undefined;

/**
 * 从认证上下文构造所有适用且独立核算的预算主体。
 * @param auth
 */
export function buildSpendReservationScopes(auth: UserAPIKeyAuth): SpendReservationScope[] {
	const snapshots = auth.budget_snapshots;
	if (!snapshots) {
		return [];
	}
	const scopes: SpendReservationScope[] = [];
	if (snapshots.key?.max_budget != null && Number.isFinite(snapshots.key.max_budget)) {
		scopes.push({ kind: "key", id: snapshots.key.id });
	}
	if (snapshots.user?.max_budget != null && Number.isFinite(snapshots.user.max_budget)) {
		scopes.push({ kind: "user", id: snapshots.user.id });
	}
	if (snapshots.team?.max_budget != null && Number.isFinite(snapshots.team.max_budget)) {
		scopes.push({ kind: "team", id: snapshots.team.id });
	}
	if (snapshots.organization?.max_budget != null && Number.isFinite(snapshots.organization.max_budget)) {
		scopes.push({ kind: "organization", id: snapshots.organization.id });
	}
	if (snapshots.project?.max_budget != null && Number.isFinite(snapshots.project.max_budget)) {
		scopes.push({ kind: "project", id: snapshots.project.id });
	}
	if (snapshots.team_member?.max_budget != null && Number.isFinite(snapshots.team_member.max_budget)) {
		const separator = snapshots.team_member.id.indexOf(":");
		const userId = auth.user_id ?? snapshots.team_member.id.slice(0, separator);
		const teamId = auth.team_id ?? snapshots.team_member.id.slice(separator + 1);
		if (separator > 0 && userId && teamId) {
			scopes.push({ kind: "team_member", userId: userId, teamId: teamId });
		}
	}
	if (snapshots.end_user?.max_budget != null && Number.isFinite(snapshots.end_user.max_budget)) {
		scopes.push({ kind: "end_user", id: snapshots.end_user.id });
	}
	return scopes;
}

/** 预留估算用的请求体度量结果。 */
export interface ReservationPromptMetrics {
	/**
	 * JSON 序列化后的 UTF-8 字节数，用作 token 的严格上界。
	 *
	 * token 会切分同一段字节流且每个 token 至少占 1 字节，因此字节数不会小于 token 数；
	 * 用 UTF-16 字符数则会被 emoji 之类的代理对打破（1 个字符可对应 2~3 个 token）。
	 */
	readonly jsonBytes: number;
	/** 输入 token 数；未分词时为按字符比估算的近似值 */
	readonly promptTokens: number;
	/** 是否真的做了分词（false 表示近似值） */
	readonly exact: boolean;
}

/**
 * 度量请求体一次：先 stringify，再按需分词。
 *
 * 同一请求必然被 Router 逐个候选 deployment 估算多次，而一次 180KB 请求体的
 * `stringify + cl100k 编码` 约 50ms；重复分词会把预算预留放大到秒级并直接抬高 TTFT。
 * 因此调用方应当在循环外度量一次，再把 `promptTokens` 传下去。
 * @param requestBody - 请求体
 * @param options - `skipTokenization` 为真时只做字符数统计（预算充裕的快速路径）
 */
export function measureReservationPrompt(
	requestBody: Record<string, unknown>,
	options: { skipTokenization?: boolean } = {},
): ReservationPromptMetrics {
	const json = JSON.stringify(requestBody);
	const jsonBytes = Buffer.byteLength(json, "utf8");
	if (options.skipTokenization === true) {
		return { jsonBytes: jsonBytes, promptTokens: Math.ceil(jsonBytes / RESERVATION_BYTES_PER_TOKEN), exact: false };
	}
	reservationTokenizer ??= get_encoding("cl100k_base");
	return { jsonBytes: jsonBytes, promptTokens: reservationTokenizer.encode(json).length, exact: true };
}

/**
 * 取请求声明的输出上限；未声明时按默认预留额度。
 * @param requestBody - 请求体
 */
export function reservationCompletionTokens(requestBody: Record<string, unknown>): number {
	const configuredLimits = [requestBody["max_completion_tokens"], requestBody["max_output_tokens"], requestBody["max_tokens"]].filter(
		(value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0,
	);
	return configuredLimits.length > 0 ? Math.ceil(Math.max(...configuredLimits)) : DEFAULT_RESERVATION_COMPLETION_TOKENS;
}

/**
 * 用已知的输入 token 数估算预留费用；不重新分词。
 * 费用口径与落账一致：先按 provider 折扣、再加保证金（默认空配置不影响金额）。
 * @param model
 * @param promptTokens - 输入 token 数
 * @param requestBody - 请求体（只用于读取输出上限）
 * @param customCost
 * @param provider - 实际执行 deployment 的 provider；缺省从模型名解析
 */
export function estimateSpendFromPromptTokens(
	model: string,
	promptTokens: number,
	requestBody: Record<string, unknown>,
	customCost?: CustomCostPerToken,
	provider?: string,
): number {
	const completionTokens = reservationCompletionTokens(requestBody);
	const baseCost = costPerToken(model, promptTokens, completionTokens, 0, 0, {
		customCostPerToken: customCost,
		provider: provider,
	}).totalCost;
	const estimate = adjustCost(baseCost, resolveCostProvider(provider, model), costTrackingConfigService.getSnapshot()).total;
	return Number.isFinite(estimate) ? Math.max(0, estimate) : 0;
}

/**
 * 估算请求最大费用；输入使用 cl100k_base tokenizer，输出使用请求声明的最大 token 数。
 * 费用口径与落账一致：先按 provider 折扣、再加保证金（默认空配置不影响金额）。
 * @param model
 * @param requestBody
 * @param customCost
 * @param provider - 实际执行 deployment 的 provider；缺省从模型名解析
 * @param promptTokens - 已算好的输入 token 数；省略时在本函数内分词
 */
export function estimateSpendReservation(
	model: string,
	requestBody: Record<string, unknown>,
	customCost?: CustomCostPerToken,
	provider?: string,
	promptTokens?: number,
): number {
	const tokens = promptTokens ?? measureReservationPrompt(requestBody).promptTokens;
	return estimateSpendFromPromptTokens(model, tokens, requestBody, customCost, provider);
}

const SPEND_RESERVATION_LEASE_MS = 15 * 60 * 1_000;

function reservationLeaseExpiresAt(): Date {
	return new Date(Date.now() + SPEND_RESERVATION_LEASE_MS);
}

/** 单请求 reservation 租约续期控制器；不持有跨请求共享状态。 */
export interface SpendReservationHeartbeat {
	/** 在调用 provider 前标记执行开始；若此前续租失败则同步抛出 503。 */
	markProviderStarted(): void;
	/** 显式执行一次续租，供测试和长时间 provider 前处理使用。 */
	renewNow(): Promise<boolean>;
	/** 停止定时续租。 */
	stop(): void;
}

/**
 * 原子延长仍活跃且未过期的 reservation 租约。
 * @param db
 * @param requestId
 */
export async function renewSpendReservation(db: NodePgDatabase<typeof schema>, requestId: string): Promise<SpendReservationResult> {
	if (!requestId) {
		throw ApiError.badRequest("requestId 必填");
	}
	try {
		const row = await spendRepositoryFor(db).renewSpendReservationLease(db, requestId, reservationLeaseExpiresAt(), new Date());
		if (!row) {
			throw ApiError.unavailable(`费用预留租约已失效: ${requestId}`);
		}
		return { status: "reserved", requestId: requestId, reserved: row.reserved, actual: row.actual };
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用预留续租数据库暂不可用");
	}
}

/**
 * 启动无共享 Map 的单请求 reservation heartbeat。
 * provider 开始前的续租失败会阻止调用；provider 执行中的失败只记录，最终由结算事务重检预算。
 * @param db
 * @param requestId
 * @param options
 */
export function startSpendReservationHeartbeat(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
	options: { intervalMs?: number; renew?: () => Promise<unknown> } = {},
): SpendReservationHeartbeat {
	const intervalMs = options.intervalMs ?? Math.floor(SPEND_RESERVATION_LEASE_MS / 3);
	const renew = options.renew ?? (() => renewSpendReservation(db, requestId));
	let providerStarted = false;
	let stopped = false;
	let preProviderFailure: ApiError | undefined;
	let inFlight: Promise<boolean> | undefined;

	const runRenew = (explicit: boolean): Promise<boolean> => {
		if (stopped) {
			return Promise.resolve(false);
		}
		if (inFlight) {
			return inFlight;
		}
		inFlight = renew()
			.then(() => true)
			.catch((error: unknown) => {
				logger.error("Spend reservation 续租失败", { error: error, providerStarted: providerStarted, requestId: requestId });
				if (!providerStarted) {
					preProviderFailure = ApiError.unavailable(`费用预留续租失败: ${requestId}`);
					if (explicit) {
						throw preProviderFailure;
					}
				}
				return false;
			})
			.finally(() => {
				inFlight = undefined;
			});
		return inFlight;
	};

	const timer = setInterval(() => {
		void runRenew(false);
	}, intervalMs);
	timer.unref();

	return {
		markProviderStarted: function (): void {
			if (preProviderFailure) {
				throw preProviderFailure;
			}
			providerStarted = true;
		},
		renewNow: function (): Promise<boolean> {
			return runRenew(true);
		},
		stop: function (): void {
			stopped = true;
			clearInterval(timer);
		},
	};
}

/**
 * 跨实例安全预留请求费用。每个 scope 取得 PostgreSQL advisory transaction lock，
 * 因而同一预算主体的余额校验与 ledger 写入不会并发穿透。
 *
 * 「历史流水判存 → 过期租约接管 / 新预留」都发生在调用方的同一个事务里；余额校验先于
 * 本轮预留写入，`SUM` 用 request_id 排除自己，因此过期接管不会把自己的旧预留算两遍。
 * @param db - Drizzle 数据库实例
 * @param input - 预留请求
 */
export async function reserveSpend(db: NodePgDatabase<typeof schema>, input: SpendReservationInput): Promise<SpendReservationResult> {
	if (!input.requestId || !Number.isFinite(input.reserved) || input.reserved < 0 || input.scopes.length === 0) {
		throw ApiError.badRequest("requestId 必填，reserved 必须为非负数且至少指定一个预算主体");
	}
	const repository = spendRepositoryFor(db);
	try {
		return await db.transaction(async (tx) => {
			const historicalSpend = await spendRepositoryFor(db).findSpendByRequestId(tx, input.requestId);
			if (historicalSpend !== null) {
				return {
					status: "duplicate" as const,
					requestId: input.requestId,
					reserved: 0,
					actual: historicalSpend,
				};
			}
			const existing = await repository.findSpendReservationByRequestId(tx, input.requestId);
			const scopeIds = [...new Set(input.scopes.map(reservationScopeKey))].sort();
			if (existing) {
				if (existing.status !== "reserved" || existing.expires_at.getTime() > Date.now()) {
					return {
						status: "duplicate",
						requestId: input.requestId,
						reserved: existing.reserved,
						actual: existing.actual,
					};
				}
				await repository.assertSpendReservationFits(tx, input.scopes, input.reserved, input.requestId);
				const renewed = await repository.resumeExpiredSpendReservation(tx, {
					requestId: input.requestId,
					scopeIds: scopeIds,
					reserved: input.reserved,
					expiresAt: reservationLeaseExpiresAt(),
					now: new Date(),
				});
				if (renewed) {
					return { status: "reserved", requestId: input.requestId, reserved: renewed.reserved, actual: renewed.actual };
				}
				const concurrent = await repository.findSpendReservationByRequestId(tx, input.requestId);
				return {
					status: "duplicate",
					requestId: input.requestId,
					reserved: concurrent?.reserved ?? input.reserved,
					actual: concurrent?.actual ?? null,
				};
			}
			await repository.assertSpendReservationFits(tx, input.scopes, input.reserved);
			const inserted = await repository.insertSpendReservation(tx, {
				requestId: input.requestId,
				scopeIds: scopeIds,
				reserved: input.reserved,
				expiresAt: reservationLeaseExpiresAt(),
			});
			if (!inserted) {
				const concurrent = await repository.findSpendReservationByRequestId(tx, input.requestId);
				return {
					status: "duplicate",
					requestId: input.requestId,
					reserved: concurrent?.reserved ?? input.reserved,
					actual: concurrent?.actual ?? null,
				};
			}
			return { status: "reserved", requestId: input.requestId, reserved: input.reserved, actual: null };
		});
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用预留数据库暂不可用");
	}
}

/**
 * 幂等释放未结算预留。
 *
 * 释放前先删除同 id 的在途行：「先释放预留、后删行」的中间态如果被观测到，详情页会展示
 * 一个既没有预留、也不会再结算的请求。
 * @param db - Drizzle 数据库实例
 * @param requestId - 请求 ID
 */
export async function releaseSpend(db: NodePgDatabase<typeof schema>, requestId: string): Promise<SpendReservationResult> {
	if (!requestId) {
		throw ApiError.badRequest("requestId 必填");
	}
	const repository = spendRepositoryFor(db);
	try {
		return await db.transaction(async (tx) => {
			const removedActive = await spendRepositoryFor(db).deleteActiveRequestReturning(tx, requestId);
			const rows = await repository.markSpendReservationReleased(tx, requestId, new Date());
			const row = rows[0];
			if (row) {
				return { status: "released", requestId: requestId, reserved: row.reserved, actual: row.actual };
			}
			const existing = await repository.findSpendReservationByRequestId(tx, requestId);
			if (!existing) {
				if (removedActive) {
					return { status: "released", requestId: requestId, reserved: 0, actual: null };
				}
				throw ApiError.badRequest(`预留不存在: ${requestId}`);
			}
			return {
				status: existing.status === "settled" ? "settled" : "released",
				requestId: requestId,
				reserved: existing.reserved,
				actual: existing.actual,
			};
		});
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用释放数据库暂不可用");
	}
}

/**
 * 幂等结算预留；实际 spend 由随后唯一的 SpendLog 事务累计。
 *
 * 结算前重检余额：预留金额只是上界，实际费用可能更高，必须确认实际值仍放得下，否则
 * 这条请求会绕过开始时的预算保护。
 * @param db - Drizzle 数据库实例
 * @param requestId - 请求 ID
 * @param actual - 实际费用
 */
export async function settleSpend(db: NodePgDatabase<typeof schema>, requestId: string, actual: number): Promise<SpendReservationResult> {
	if (!requestId || !Number.isFinite(actual) || actual < 0) {
		throw ApiError.badRequest("requestId 必填且 actual 必须为非负数");
	}
	const repository = spendRepositoryFor(db);
	try {
		return await db.transaction(async (tx) => {
			const existing = await repository.findSpendReservationByRequestId(tx, requestId);
			if (!existing) {
				throw ApiError.badRequest(`预留不存在: ${requestId}`);
			}
			if (existing.status !== "reserved") {
				return {
					status: existing.status === "released" ? "released" : "settled",
					requestId: requestId,
					reserved: existing.reserved,
					actual: existing.actual,
				};
			}
			await repository.assertSpendReservationFits(tx, existing.scope_ids.map(parseReservationScopeKey), actual, requestId);
			const rows = await repository.markSpendReservationSettled(tx, requestId, actual, new Date());
			const row = rows[0];
			if (row) {
				return { status: "settled", requestId: requestId, reserved: row.reserved, actual: row.actual };
			}
			const concurrent = await repository.findSpendReservationByRequestId(tx, requestId);
			if (!concurrent) {
				throw ApiError.badRequest(`预留不存在: ${requestId}`);
			}
			return {
				status: concurrent.status === "released" ? "released" : "settled",
				requestId: requestId,
				reserved: concurrent.reserved,
				actual: concurrent.actual,
			};
		});
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用结算数据库暂不可用");
	}
}
