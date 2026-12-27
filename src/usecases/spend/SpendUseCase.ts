/**
 * 请求级记账用例。
 *
 * 端点只描述「这次请求做了什么」：什么时候开始、流到了哪一步、最后成功还是失败、
 * 用了多少 token、最终模型是谁。预留、在途登记、计费、写账、释放这些编排全部在
 * 这里完成，端点不再直接组合记账各模块的十几个函数。
 *
 * 一次请求对应一个 {@link SpendSession}。会话是幂等的：成功、失败、断连可能同时
 * 发生，只有第一次终结动作会真正执行（由 EndpointSpendLifecycle 保证）。
 */

import type { Request } from "express";
import { requestArrivalTime } from "../../core/api/RequestArrival";
import type { CustomCostPerToken } from "../../types/pricing";
import type { DrizzleDb } from "../../core/db/Database";
import { createModuleLogger } from "../../core/utils/logger";
import { queueSpendLog } from "../../spend/SpendSettlementQueue";
import { setRequestConcurrencyReporter } from "../../router/RequestRoutingContext";
import {
	createEndpointSpendLifecycle,
	reserveEndpointSpend,
	type EndpointSpendLifecycle,
	type SpendReservationRouterView,
} from "../../spend/SpendReservation";
import { calculateAndSetCost } from "../../spend/log/SpendCost";
import { buildSpendLogFromRequest } from "../../spend/log/SpendLogBuilder";
import { getOrCreateSpendRequestId } from "../../spend/log/SpendRequestId";
import { checkpointActiveRequest } from "../../spend/ledger/ActiveRequestStore";
import { releaseSpend } from "../../spend/ledger/SpendReservationLedger";
import { SpendLogStatus, type CallType, type SpendLog, type SpendLogBuildContext } from "../../types/spend";
import type { ModelResponse } from "../../types/openai";

const logger = createModuleLogger("SpendUseCase");

/** 创建会话时的请求级参数。 */
export interface BeginSpendOptions {
	/** LiteLLM 调用类型，决定账本里的 call_type。 */
	readonly callType: CallType;
	/** 原始请求体；用于估算与在途展示。 */
	readonly requestBody: Record<string, unknown>;
	/** 预算估算可能使用恢复过图片的消息，登记和中断回收始终以客户端原始输入为准。 */
	readonly logRequestBody?: Record<string, unknown>;
	/** 计费模式；图片与音频端点按件计价。 */
	readonly costMode?: "token" | "image" | "audio";
	/** 请求到达时刻；缺省取请求上记录的到达时间。 */
	readonly startTime?: Date;
}

/**
 * 结算细节：会话已经持有请求上下文，端点只需描述业务结果。
 *
 * 其余字段与 SpendLogBuildContext 相同；endTime 缺省取结算时刻。
 */
export interface SettleDetails extends Omit<SpendLogBuildContext, "req" | "auth" | "requestId" | "callType" | "startTime" | "endTime"> {
	/** 请求完成或失败时刻；缺省取当前时间。 */
	readonly endTime?: Date;
	/** 计费对象；传入时先按它计算费用并写回 _hidden_params。 */
	readonly result?: ModelResponse;
	/** 部署自定义单价；缺省按模型价格表。 */
	readonly customCostPerToken?: CustomCostPerToken;
}

/** 一次请求的记账会话。 */
export class SpendSession {
	private readonly _db: DrizzleDb;
	private readonly _req: Request;
	private readonly _requestId: string;
	private readonly _callType: CallType;
	private readonly _startTime: Date;
	private readonly _lifecycle: EndpointSpendLifecycle;
	/** 请求级 alias 并发名额的释放函数；无限或未配置时为无操作。 */
	private _releaseConcurrency: () => void = () => undefined;
	private _concurrencyReleased = false;

	/**
	 * @param db - 数据库实例
	 * @param req - 请求对象；日志构建需要它的 header、body 与首帧时间
	 * @param requestId - 本次请求的 request_id
	 * @param callType - 调用类型
	 * @param startTime - 请求到达时刻
	 * @param lifecycle - 幂等终结器
	 */
	constructor(db: DrizzleDb, req: Request, requestId: string, callType: CallType, startTime: Date, lifecycle: EndpointSpendLifecycle) {
		this._db = db;
		this._req = req;
		this._requestId = requestId;
		this._callType = callType;
		this._startTime = startTime;
		this._lifecycle = lifecycle;
	}

	/**
	 * 绑定请求结束时归还的 alias 并发名额；由记账用例在会话创建后立即调用。
	 * @param release - 幂等释放函数
	 */
	attachConcurrencyRelease(release: () => void): void {
		this._releaseConcurrency = release;
	}

	/** 归还请求级并发名额；成功、失败、断连多条路径共享一次。 */
	private _releaseConcurrencyOnce(): void {
		if (this._concurrencyReleased) {
			return;
		}
		this._concurrencyReleased = true;
		this._releaseConcurrency();
	}

	/** 本次请求的 request_id。 */
	get requestId(): string {
		return this._requestId;
	}

	/** 账务终结即使失败也不能触发新的上游尝试，端点读取同一份终结状态。 */
	get settlementStarted(): boolean {
		return this._lifecycle.isFinalized();
	}

	/** 标记即将调用上游，让此前的心跳失败同步暴露。 */
	markProviderStarted(): void {
		this._lifecycle.markProviderStarted();
	}

	/**
	 * 取得在途行 checkpoint 的写入回调。
	 *
	 * 流式端点把它交给 StreamingCheckpointScheduler，由调度器决定写频率；
	 * 用例只负责把 checkpoint 落到本次请求的行上。
	 * @param key - metadata 顶层 key
	 */
	checkpointSink(key: "streaming_execution" | "responses_execution" = "streaming_execution"): (checkpoint: unknown) => Promise<boolean> {
		return (checkpoint: unknown) => checkpointActiveRequest(this._db, this._requestId, checkpoint, key);
	}

	/**
	 * 写入一条账本记录并结束会话。
	 *
	 * 失败与取消也走这里：调用方用 status 表达结果，错误正文由 error 字段携带。
	 * @param details - 业务结果
	 */
	async settle(details: SettleDetails): Promise<SpendLog> {
		const { result, endTime, ...context } = details;
		if (result !== undefined) {
			calculateAndSetCost(result, context.model, details.customCostPerToken);
		}
		// customCostPerToken 必须留在 context 里：它既参与本次计费，也是账本冻结单价与
		// 价格快照的唯一来源，抽出来会让落库行退回内置价格表。
		const log = await buildSpendLogFromRequest({
			...context,
			req: this._req,
			auth: this._req.auth,
			requestId: this._requestId,
			callType: this._callType,
			startTime: this._startTime,
			endTime: endTime ?? new Date(),
		});
		try {
			await this._lifecycle.finalize(async () => {
				await queueSpendLog(this._db, log);
			});
		} finally {
			this._releaseConcurrencyOnce();
		}
		return log;
	}

	/**
	 * 记录一次失败并释放预留。
	 *
	 * 账务写入失败只记日志，不能掩盖调用方正在处理的原始错误；预留无论如何都要释放，
	 * 否则预算槽位会一直占到租约过期。
	 * @param details - 失败结果；status 缺省为 Failure
	 */
	async fail(details: SettleDetails): Promise<SpendLog | undefined> {
		let log: SpendLog | undefined;
		try {
			log = await this.settle({ ...details, status: details.status ?? SpendLogStatus.Failure });
		} catch (accountingError: unknown) {
			logger.error("请求失败后的账务提交失败", { error: accountingError, requestId: this._requestId });
		}
		await this.release();
		return log;
	}

	/** 释放预留并停止心跳；可重复调用。 */
	async release(): Promise<void> {
		try {
			await releaseSpend(this._db, this._requestId);
		} catch (releaseError: unknown) {
			logger.error("释放费用预留失败", { error: releaseError, requestId: this._requestId });
		}
		this._lifecycle.stop();
		this._releaseConcurrencyOnce();
	}

	/** 只停止心跳，不释放预留；用于会话被移交给后续流程的场景。 */
	stop(): void {
		this._lifecycle.stop();
	}
}

/** 记账用例入口；每个进程一个，端点按请求调用 begin。 */
export class SpendUseCase {
	private readonly _db: DrizzleDb | undefined;
	private readonly _router: SpendReservationRouterView | undefined;

	/**
	 * @param db - 数据库实例；缺省时 begin 返回 undefined，端点不写账
	 * @param router - 只读路由视图，用于估算可达部署；只调用 record 的内部记账可以省略
	 */
	constructor(db: DrizzleDb | undefined, router?: SpendReservationRouterView) {
		this._db = db;
		this._router = router;
	}

	/**
	 * 记录一条不经过费用预留的账：内置能力审计、WebSocket 直连等内部调用。
	 *
	 * 这些调用没有预算主体，也不需要租约，但它们仍然应该由同一个用例写账，
	 * 否则账本会重新出现第二种写入路径。
	 * @param req - 请求对象
	 * @param details - 完整日志上下文（request_id 与 startTime 缺省从请求上取）
	 */
	async record(
		req: Request,
		details: Omit<SpendLogBuildContext, "req" | "auth" | "requestId" | "startTime" | "endTime"> & {
			readonly requestId?: string;
			readonly startTime?: Date;
			readonly endTime?: Date;
		},
	): Promise<SpendLog> {
		const db = this._db;
		if (db === undefined) {
			throw new Error("记账用例未配置数据库");
		}
		const log = await buildSpendLogFromRequest({
			...details,
			req: req,
			auth: req.auth,
			requestId: details.requestId ?? getOrCreateSpendRequestId(req),
			startTime: details.startTime ?? requestArrivalTime(req),
			endTime: details.endTime ?? new Date(),
		});
		await queueSpendLog(db, log);
		return log;
	}

	/**
	 * 开始一次请求的记账：生成 request_id、估算并预留预算、登记在途行。
	 * @param req - 请求对象
	 * @param model - 客户端请求的模型名
	 * @param options - 调用类型与请求体
	 */
	async begin(req: Request, model: string, options: BeginSpendOptions): Promise<SpendSession | undefined> {
		const db = this._db;
		const router = this._router;
		if (db === undefined) {
			return undefined;
		}
		// 端点必须传入路由视图才能估算预留；缺失是接线错误，不能静默跳过记账。
		if (router === undefined) {
			throw new Error("SpendUseCase.begin 需要路由视图");
		}
		const reservation = await reserveEndpointSpend(db, router, req, model, options.requestBody, {
			costMode: options.costMode,
			logRequestBody: options.logRequestBody,
			callType: options.callType,
			startTime: options.startTime,
		});
		if (reservation === undefined) {
			return undefined;
		}
		const lifecycle = createEndpointSpendLifecycle(reservation);
		// 在途行登记后才会有 journal；把并发队列状态写进同一行的 metadata.status，
		// 列表据此显示「排队中」。登记可能被延迟执行，通知前先等它落地。
		const journal = req.activeRequestJournal;
		if (journal !== undefined) {
			setRequestConcurrencyReporter(async (state) => {
				await reservation.registration?.catch(() => undefined);
				await journal.setConcurrencyState(state);
			});
		}
		// alias 名额覆盖整个请求生命周期；普通模型请求直接返回空释放函数。
		const releaseAlias = (await router.acquireAliasConcurrency?.(model)) ?? (() => undefined);
		let aliasReleased = false;
		const releaseOnce = (): void => {
			if (aliasReleased) {
				return;
			}
			aliasReleased = true;
			releaseAlias();
			setRequestConcurrencyReporter(undefined);
		};
		const session = new SpendSession(
			db,
			req,
			reservation.requestId,
			options.callType,
			options.startTime ?? requestArrivalTime(req),
			lifecycle,
		);
		session.attachConcurrencyRelease(releaseOnce);
		// 某些失败/断连路径可能不会走到 settle/fail；响应真正结束或连接关闭时兜底归还，
		// 否则一个已结束的请求会永久占着 alias 名额。
		req.res?.once("finish", releaseOnce);
		req.res?.once("close", releaseOnce);
		return session;
	}
}
