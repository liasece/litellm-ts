/**
 * 记账与结算的统一仓储入口 — 把五类记账表的访问收敛到同一个对象。
 *
 * `LiteLLM_SpendLogs`、`LiteLLM_SpendLogBlocks`、`LiteLLM_ActiveRequests`、
 * `LiteLLM_SpendReservations` 与六张 `Daily*Spend` 汇总表在同一次结算事务里一起写：
 * 落一条流水、删在途行、终结预留、累加日汇总必须同生共死。因此**事务边界就是聚合边界**，
 * 业务模块只需要在这里描述「这一笔账要落在哪些表上」，不必分别持有五个仓储、也不该
 * 自行组合它们的写入顺序。回收事务同理：一条跨表语句先写终态流水、再释放预留并删在途行，
 * 也属于同一笔账。
 *
 * 内部仍拆成五个仓储文件，是因为每张表的 SQL 形态、批量大小、索引与缓存失效规则各不相同：
 * 流水表按 `request_id` 幂等插入，块表按内容寻址分批盲插，在途表用 `jsonb ||` 做小补写，
 * 预留表要拿 advisory lock 后重检余额，日汇总按六个维度 upsert 六张表。把这些细节塞进
 * 一个文件只会让任何一处改动都要跨着读无关的 SQL；聚合入口负责「谁一起写」，各仓储负责
 * 「这张表怎么写」。
 *
 * 本文件只是组合与转发：没有 SQL、没有事务控制、没有缓存。这里出现的每个方法都必须
 * 属于上述五类表；其他表的读写请留在各自的仓储里，不要为了「看起来统一」硬塞进来。
 */

import type { DrizzleDb } from "../core/db/Database";
import { activeRequestRepositoryFor } from "./ActiveRequestRepository";
import type {
	ActiveRequestExecutor,
	ActiveRequestRecoveryPolicy,
	ActiveRequestRegisterInput,
	ActiveRequestRepository,
	ActiveRequestUpstreamUpdate,
} from "./ActiveRequestRepository";
import { dailySpendRepositoryFor } from "./DailySpendRepository";
import type { DailySpendEntry, DailySpendRepository, DailySpendTransaction } from "./DailySpendRepository";
import { spendLogRepositoryFor } from "./SpendLogRepository";
import type { RecoveredSpendLogPayload, SpendLogInsertValues, SpendLogRepository, SpendLogTransaction } from "./SpendLogRepository";
import { spendLogBlockRepositoryFor } from "./SpendLogBlockRepository";
import type { SpendLogBlockExecutor, SpendLogBlockInsert, SpendLogBlockPayload, SpendLogBlockRepository } from "./SpendLogBlockRepository";
import { spendReservationRepositoryFor } from "./SpendReservationRepository";
import type {
	SpendReservationExecutor,
	SpendReservationInsert,
	SpendReservationRepository,
	SpendReservationResume,
	SpendReservationRow,
} from "./SpendReservationRepository";
import type { SpendReservationScope } from "../types/spend";
import { singletonFor } from "./internal/registry";

/**
 * 取得与数据库连接绑定的记账聚合仓储。
 * @param db - Drizzle 数据库实例
 */
export const spendRepositoryFor = singletonFor((db: DrizzleDb) => new SpendRepository(db));

/** 记账与结算涉及的五类表的统一访问入口。 */
export class SpendRepository {
	/** `LiteLLM_SpendLogs`：账务流水。 */
	private readonly _spendLogs: SpendLogRepository;
	/** `LiteLLM_SpendLogBlocks`：按内容寻址的请求正文块。 */
	private readonly _spendLogBlocks: SpendLogBlockRepository;
	/** `LiteLLM_ActiveRequests`：尚未结算的在途请求。 */
	private readonly _activeRequests: ActiveRequestRepository;
	/** `LiteLLM_SpendReservations`：结算前的预算预留账本。 */
	private readonly _reservations: SpendReservationRepository;
	/** 六张 `Daily*Spend` 日汇总表。 */
	private readonly _dailySpend: DailySpendRepository;

	/**
	 * @param db - Drizzle 数据库实例（组合而不继承，五个仓储各自保持独立的表边界）
	 */
	constructor(db: DrizzleDb) {
		this._spendLogs = spendLogRepositoryFor(db);
		this._spendLogBlocks = spendLogBlockRepositoryFor(db);
		this._activeRequests = activeRequestRepositoryFor(db);
		this._reservations = spendReservationRepositoryFor(db);
		this._dailySpend = dailySpendRepositoryFor(db);
	}

	/**
	 * 插入一条流水；`request_id` 已存在时不覆盖。
	 *
	 * 幂等由流水表的主键保证，返回 false 表示这次 attempt 不该再累计主体与日汇总。
	 * @param tx - 调用方事务句柄
	 * @param values - 完整流水行
	 * @returns 是否真的插入了新行
	 */
	async insertSpendLog(tx: SpendLogTransaction, values: SpendLogInsertValues): Promise<boolean> {
		return await this._spendLogs.insertIgnore(tx, values);
	}

	/**
	 * 改写流水行的代理请求负载（回收路径补做内容寻址编码）。
	 * @param tx - 调用方事务句柄
	 * @param requestId - 被回收的请求 ID
	 * @param proxyServerRequest - 编码后的代理请求负载
	 */
	async updateSpendLogProxyServerRequest(tx: SpendLogTransaction, requestId: string, proxyServerRequest: unknown): Promise<void> {
		await this._spendLogs.updateProxyServerRequest(tx, requestId, proxyServerRequest);
	}

	/**
	 * 读取某次请求已落账的 spend；不存在时返回 null。
	 * @param tx - 调用方事务句柄
	 * @param requestId - 请求 ID
	 * @returns 已落账 spend；没有历史行时为 null
	 */
	async findSpendByRequestId(tx: SpendLogTransaction, requestId: string): Promise<number | null> {
		return await this._spendLogs.findSpendByRequestId(tx, requestId);
	}

	/**
	 * 读取本次回收刚写入的流水行的代理请求负载。
	 * @param tx - 调用方事务句柄
	 * @param requestIds - 本次回收的请求 ID
	 * @param terminationReason - 写入 metadata 的终止原因
	 * @returns 需要补做编码的行；没有匹配行时为空数组
	 */
	async findRecoveredSpendLogPayloads(
		tx: SpendLogTransaction,
		requestIds: readonly string[],
		terminationReason: string,
	): Promise<RecoveredSpendLogPayload[]> {
		return await this._spendLogs.findProxyPayloadsForRecovery(tx, requestIds, terminationReason);
	}

	/**
	 * 批量读取块内容；不存在的 id 不会出现在结果里。
	 * @param ids - 引用 id 列表（会自动去重）
	 * @param executor - 数据库或事务句柄；缺省用聚合仓储绑定的连接
	 * @returns 命中的块行
	 */
	async findSpendLogBlockPayloads(ids: readonly string[], executor?: SpendLogBlockExecutor): Promise<SpendLogBlockPayload[]> {
		return await this._spendLogBlocks.findPayloads(ids, executor);
	}

	/**
	 * 查询哪些块 id 已经存在于块表。
	 * @param ids - 待查询的块 id
	 * @param executor - 数据库或事务句柄；缺省用聚合仓储绑定的连接
	 * @returns 已存在的 id 集合
	 */
	async findExistingSpendLogBlockIds(ids: readonly string[], executor?: SpendLogBlockExecutor): Promise<Set<string>> {
		return await this._spendLogBlocks.findExistingIds(ids, executor);
	}

	/**
	 * 分批盲插块；重复 id 按冲突丢弃。
	 * @param blocks - 待写入的块（应为判存确认缺失的部分）
	 * @param executor - 数据库或事务句柄；缺省用聚合仓储绑定的连接
	 */
	async insertSpendLogBlocks(blocks: readonly SpendLogBlockInsert[], executor?: SpendLogBlockExecutor): Promise<void> {
		await this._spendLogBlocks.insertIgnore(blocks, executor);
	}

	/**
	 * 登记一条在途请求（已结算判存、过期租约接管与登记合成一次往返）。
	 * @param executor - 数据库或事务句柄
	 * @param input - 登记事实
	 * @returns 是否成功登记
	 */
	async registerActiveRequest(executor: ActiveRequestExecutor, input: ActiveRequestRegisterInput): Promise<boolean> {
		return await this._activeRequests.register(executor, input);
	}

	/**
	 * 延长仍在执行的活跃请求租约。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param expiresAt - 新的到期时间
	 * @param now - 续租时刻
	 * @returns 是否命中仍在执行的行
	 */
	async renewActiveRequestLease(executor: ActiveRequestExecutor, requestId: string, expiresAt: Date, now: Date): Promise<boolean> {
		return await this._activeRequests.renewLease(executor, requestId, expiresAt, now);
	}

	/**
	 * 合并上游交换补写。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param update - 本次补写内容
	 * @returns 是否发出了 UPDATE
	 */
	async appendActiveRequestUpstreamExchange(
		executor: ActiveRequestExecutor,
		requestId: string,
		update: ActiveRequestUpstreamUpdate,
	): Promise<boolean> {
		return await this._activeRequests.appendUpstreamExchange(executor, requestId, update);
	}

	/**
	 * 记录首个响应 chunk 的时间；重复调用只保留第一次。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param at - 首帧观测时间
	 */
	async markActiveRequestCompletionStart(executor: ActiveRequestExecutor, requestId: string, at: Date): Promise<void> {
		await this._activeRequests.markCompletionStart(executor, requestId, at);
	}

	/**
	 * 更新在途日志的并发子状态（排队中 / 进行中）。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param state - 排队状态
	 * @param now - 状态变化时刻
	 * @returns 是否命中仍在途的行
	 */
	async setActiveRequestConcurrencyState(
		executor: ActiveRequestExecutor,
		requestId: string,
		state: "queued" | "in_progress",
		now: Date,
	): Promise<boolean> {
		return await this._activeRequests.setConcurrencyState(executor, requestId, state, now);
	}

	/**
	 * 写入流式执行 checkpoint，并推进请求耗时。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param checkpoint - 已清理的 checkpoint 载荷
	 * @param key - metadata 顶层键
	 * @param now - 写入时刻
	 * @returns 是否命中仍在执行的行
	 */
	async writeActiveRequestCheckpoint(
		executor: ActiveRequestExecutor,
		requestId: string,
		checkpoint: unknown,
		key: string,
		now: Date,
	): Promise<boolean> {
		return await this._activeRequests.writeCheckpoint(executor, requestId, checkpoint, key, now);
	}

	/**
	 * 删除一条在途行。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 */
	async deleteActiveRequest(executor: ActiveRequestExecutor, requestId: string): Promise<void> {
		await this._activeRequests.deleteById(executor, requestId);
	}

	/**
	 * 删除在途行并返回是否命中。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @returns 是否删除了行
	 */
	async deleteActiveRequestReturning(executor: ActiveRequestExecutor, requestId: string): Promise<boolean> {
		return await this._activeRequests.deleteReturning(executor, requestId);
	}

	/**
	 * 删除一条在途行；执行器没有 delete 方法时静默跳过。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 */
	async deleteActiveRequestIfSupported(executor: ActiveRequestExecutor, requestId: string): Promise<void> {
		await this._activeRequests.deleteIfSupported(executor, requestId);
	}

	/**
	 * 启动恢复：把上个进程遗留的全部 `in_progress` 行转成 aborted SpendLog。
	 * @param executor - 数据库或事务句柄
	 * @param abortedAt - 本次恢复时刻
	 * @param policy - 已解析的结算日志保留策略
	 * @returns 已回收的请求 ID
	 */
	async abortOrphanedActiveRequests(
		executor: ActiveRequestExecutor,
		abortedAt: Date,
		policy: ActiveRequestRecoveryPolicy,
	): Promise<string[]> {
		return await this._activeRequests.abortOrphaned(executor, abortedAt, policy);
	}

	/**
	 * 运行期巡检：回收租约已过期的在途请求。
	 * @param executor - 数据库或事务句柄
	 * @param now - 判定基准时刻
	 * @param policy - 已解析的结算日志保留策略
	 * @returns 已回收的请求 ID
	 */
	async reapExpiredActiveRequests(executor: ActiveRequestExecutor, now: Date, policy: ActiveRequestRecoveryPolicy): Promise<string[]> {
		return await this._activeRequests.reapExpired(executor, now, policy);
	}

	/**
	 * 按请求 ID 读取预留行。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @returns 预留行；不存在时为 undefined
	 */
	async findSpendReservationByRequestId(executor: SpendReservationExecutor, requestId: string): Promise<SpendReservationRow | undefined> {
		return await this._reservations.findByRequestId(executor, requestId);
	}

	/**
	 * 原子延长仍活跃且未过期的预留租约。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param expiresAt - 新的到期时间
	 * @param now - 续租的当前时间
	 * @returns 续租后的行；租约已失效时为 undefined
	 */
	async renewSpendReservationLease(
		executor: SpendReservationExecutor,
		requestId: string,
		expiresAt: Date,
		now: Date,
	): Promise<SpendReservationRow | undefined> {
		return await this._reservations.renewLease(executor, requestId, expiresAt, now);
	}

	/**
	 * 重新获取同 request_id 的过期预留租约。
	 * @param executor - 数据库或事务句柄
	 * @param input - 请求 ID、主体键、预留金额与新租约
	 * @returns 续租后的行；被并发请求抢先时为 undefined
	 */
	async resumeExpiredSpendReservation(
		executor: SpendReservationExecutor,
		input: SpendReservationResume,
	): Promise<SpendReservationRow | undefined> {
		return await this._reservations.resumeExpired(executor, input);
	}

	/**
	 * 写入一条新预留；同一 request_id 已存在时不覆盖。
	 * @param executor - 数据库或事务句柄
	 * @param input - 新预留行字段
	 * @returns 插入的行；并发插入冲突时为 undefined
	 */
	async insertSpendReservation(
		executor: SpendReservationExecutor,
		input: SpendReservationInsert,
	): Promise<SpendReservationRow | undefined> {
		return await this._reservations.insertReserved(executor, input);
	}

	/**
	 * 幂等释放仍处于 reserved 的预留。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param now - 更新时间
	 * @returns 被本次释放的行；已经是终态时为空数组
	 */
	async markSpendReservationReleased(executor: SpendReservationExecutor, requestId: string, now: Date): Promise<SpendReservationRow[]> {
		return await this._reservations.markReleased(executor, requestId, now);
	}

	/**
	 * 幂等结算仍处于 reserved 的预留。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param actual - 实际费用
	 * @param now - 更新时间
	 * @returns 被本次结算的行；已经是终态时为空数组
	 */
	async markSpendReservationSettled(
		executor: SpendReservationExecutor,
		requestId: string,
		actual: number,
		now: Date,
	): Promise<SpendReservationRow[]> {
		return await this._reservations.markSettled(executor, requestId, actual, now);
	}

	/**
	 * 落账事务里的预留终结，并返回被终结行的主体键。
	 * @param executor - 数据库或事务句柄
	 * @param requestId - 请求 ID
	 * @param status - 终结状态（settled 或 released）
	 * @param actual - 实际费用；released 时写 null
	 * @param now - 更新时间
	 * @returns 被终结行的主体键；没有预留时为 undefined
	 */
	async finishSpendReservation(
		executor: SpendReservationExecutor,
		requestId: string,
		status: "settled" | "released",
		actual: number | null,
		now: Date,
	): Promise<readonly string[] | undefined> {
		return await this._reservations.finishReserved(executor, requestId, status, actual, now);
	}

	/**
	 * 校验预留不会击穿任一主体的预算。
	 * @param executor - 数据库或事务句柄
	 * @param scopes - 预算主体
	 * @param amount - 本次要占用的金额
	 * @param excludedRequestId - 需要在有效预留总和中排除的请求 ID
	 */
	async assertSpendReservationFits(
		executor: SpendReservationExecutor,
		scopes: readonly SpendReservationScope[],
		amount: number,
		excludedRequestId?: string,
	): Promise<void> {
		await this._reservations.assertFits(executor, scopes, amount, excludedRequestId);
	}

	/**
	 * 对指定维度的日汇总行做 upsert 增量累加。
	 * @param tx - 结算事务句柄
	 * @param dimension - 维度名（user/team/organization/tag/agent/end_user）
	 * @param keyValue - 该维度的主体值；null/undefined 表示本次请求不属于该维度
	 * @param entry - 请求事实
	 * @param spend - 本次实际费用
	 */
	async incrementDailySpend(
		tx: DailySpendTransaction,
		dimension: string,
		keyValue: string | null | undefined,
		entry: DailySpendEntry,
		spend: number,
	): Promise<void> {
		await this._dailySpend.upsertIncrement(tx, dimension, keyValue, entry, spend);
	}
}
