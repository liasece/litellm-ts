/**
 * 在途请求（ActiveRequests）的登记、续租、检查点与删除。
 *
 * 单独拆出来的理由：它服务 Dashboard 的「进行中」列表与崩溃恢复，生命周期短、可丢弃，
 * 与最终账本（SpendSettlementWriter 的事务）是两种责任：这里失败只影响实时展示，绝不能
 * 拖慢或阻断上游请求。拆成独立模块后，「展示用写入」与「账务写入」的边界在文件层面可见。
 *
 * 日志器名沿用 `SpendTracker`：线上按模块名检索的既有查询与告警要继续命中这些日志。
 */

import { redactLogUrl } from "../../core/http/LogUrl";
import type { Request } from "express";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { ApiError } from "../../core/api/ApiError";
import { createModuleLogger } from "../../core/utils/logger";
import type * as schema from "../../db/schema";
import { spendRepositoryFor } from "../../repositories/SpendRepository";
import type { CallType } from "../../types/spend";
import {
	ACTIVE_REQUEST_BLOCK_BUDGET_BYTES,
	encodeActiveRequestPayload,
	rememberSpendLogBlocks,
	selectMissingSpendLogBlocks,
	stripUntrustedBlockRefs,
	shouldDeduplicateSpendLogBlocks,
	spendLogBlockBytes,
	writeSpendLogBlocks,
	type SpendLogBlockRecord,
} from "../SpendLogBlocks";
import { markSpendLogChanged } from "../spendLogChangeFeed";
import { checkpointProgress } from "../StreamingCheckpointScheduler";
import { getCanonicalSessionGroupKey, getOrCreateSpendSessionId } from "../log/SpendLogBuilder";
import { getRequesterIpAddress, protectApiKeyForDb, sanitizeActiveRequestPayload, sanitizeSpendLogHeaders } from "../log/SpendLogPrivacy";
import type { SpendReservationHeartbeat } from "./SpendReservationLedger";

const logger = createModuleLogger("SpendTracker");

const ACTIVE_REQUEST_LEASE_MS = 15 * 60 * 1_000;

/** 创建活跃请求列表行所需的轻量上下文。 */
export interface ActiveRequestInput {
	/** 当前 Express 请求。 */
	readonly req: Request;
	/** 与最终 SpendLog 共用的请求 ID。 */
	readonly requestId: string;
	/** 客户端请求的逻辑模型名。 */
	readonly model: string;
	/** LiteLLM 调用类型。 */
	readonly callType: CallType;
	/** 请求开始时间；缺省为登记时间。 */
	readonly startTime?: Date;
	/** 已解析的请求体；缺省回退到 req.body。 */
	readonly requestBody?: Record<string, unknown>;
	/**
	 * 是否把请求正文推迟到登记成功之后补写。
	 *
	 * 登记行本身只有几百字节，正文要按内容寻址先判存再插入（真实请求 150 个块、一次十几毫秒的
	 * 查询加一次大插入）。客户端自带 request_id 时，登记是重复请求的唯一拦截点，必须等它落库
	 * 才能放行上游，此时正文没必要跟着一起等：先把行插进去，正文随后补写即可。
	 */
	readonly deferBody?: boolean;
}

/** 登记结果：正文没随行落库时返回待补写的内容。 */
export interface ActiveRequestRegistration {
	/** 待补写的 `proxy_server_request.body`（已脱敏）；缺省表示正文已随行落库。 */
	readonly pendingBody?: Record<string, unknown>;
}

/**
 * 构造活跃请求行的 proxy_server_request（对齐 buildProxyServerRequest 的基础结构，
 * 不含 upstream 信息；在途请求为短生命周期行，body 不随存储开关门控）。
 * @param input
 */
function buildActiveRequestProxyServerRequest(input: ActiveRequestInput): Record<string, unknown> {
	const requestBody = input.requestBody ?? input.req.body ?? {};
	return {
		...buildActiveRequestBaseRequest(input),
		body: stripUntrustedBlockRefs(sanitizeActiveRequestPayload(requestBody)),
	};
}

/**
 * 在途行里与正文无关的那部分字段。
 *
 * 正文推迟补写时，行先带着这部分落库：详情页在正文补上之前就能看到 URL、方法与到达时间，
 * 而不是显示一条空记录。
 * @param input
 */
function buildActiveRequestBaseRequest(input: ActiveRequestInput): Record<string, unknown> {
	return {
		url: redactLogUrl(input.req.originalUrl ?? input.req.url),
		method: input.req.method,
		headers: sanitizeSpendLogHeaders(input.req.headers as Record<string, unknown>),
		arrival_time: (input.startTime ?? new Date()).toISOString(),
	};
}

/**
 * 在途行的初始 metadata：注册那一刻就已经确定、后续不会再变的归属信息。
 *
 * 这些键与最终 SpendLog 的 metadata 同名同形，因此进行中的行在详情页里能直接显示
 * key/team 归属与会话分组；`session_group_key` 让进行中的请求落到与结束后一致的会话。
 * @param req - 当前请求
 */
function buildActiveRequestMetadata(req: Request): Record<string, unknown> {
	const auth = req.auth;
	const metadata: Record<string, unknown> = {
		status: "in_progress",
		user_api_key_alias: auth?.key_alias ?? null,
		user_api_key_team_alias: auth?.team_alias ?? null,
		user_api_key_org_id: auth?.organization_id ?? null,
		user_api_key_project_id: auth?.project_id ?? null,
	};
	const sessionGroupKey = getCanonicalSessionGroupKey(req);
	if (sessionGroupKey !== undefined) {
		metadata["session_group_key"] = sessionGroupKey;
	}
	return metadata;
}

/**
 * 在调用 Provider 前登记活跃请求。request_id 同时与最终 SpendLogs 保持全局幂等。
 * @param db
 * @param input
 */
export async function registerActiveRequest(
	db: NodePgDatabase<typeof schema>,
	input: ActiveRequestInput,
): Promise<ActiveRequestRegistration> {
	const auth = input.req.auth;
	if (!auth) {
		return {};
	}
	const now = new Date();
	const apiKey = auth.token ?? protectApiKeyForDb(auth.api_key || "");
	const expiresAt = new Date(now.getTime() + ACTIVE_REQUEST_LEASE_MS);
	const rawProxyServerRequest = buildActiveRequestProxyServerRequest(input);
	const deduplicateBlocks = await shouldDeduplicateSpendLogBlocks();
	// 正文推迟补写的前提是它最终会走内容寻址；关闭去重时正文本来就是内联的整包，
	// 先插行再补写等于把同一份大正文写两遍，所以那种配置下保持原样。
	const deferBody = input.deferBody === true && deduplicateBlocks;
	let proxyServerRequest: unknown = deferBody ? buildActiveRequestBaseRequest(input) : rawProxyServerRequest;
	let pendingBody: Record<string, unknown> | undefined;
	let blocksToInsert: readonly SpendLogBlockRecord[] = [];
	try {
		// 在途行正文走内容寻址：注册时落块，行里只留 22 字符的引用。
		// 否则整包请求体（实测最大 45 MB）会留在行里，后续每次上游补写都要重写整列。
		if (deduplicateBlocks && deferBody) {
			// 正文留给调用方在上游放行之后补写：这里只把行插进去，重复拦截不受影响。
			pendingBody = { body: rawProxyServerRequest.body };
		} else if (deduplicateBlocks) {
			const encoding = encodeActiveRequestPayload(rawProxyServerRequest);
			// 极端体量（超过预算的请求体）保留内联：不把一次上游调用前的写入拖成多段大插入。
			if (spendLogBlockBytes(encoding.blocks) > ACTIVE_REQUEST_BLOCK_BUDGET_BYTES) {
				logger.warn("在途请求正文超过引用化预算，保留内联", {
					requestId: input.requestId,
					bytes: spendLogBlockBytes(encoding.blocks),
				});
			} else {
				proxyServerRequest = encoding.proxyServerRequest;
				blocksToInsert = await selectMissingSpendLogBlocks(db, encoding.blocks);
			}
		}
		/**
		 * 写入块与登记行。
		 * @param executor - 事务句柄；没有块可写时直接传 db
		 */
		const writeActiveRequest = async (executor: Parameters<typeof writeSpendLogBlocks>[0]): Promise<void> => {
			// 块与行同事务：回滚时不留下无主的块，提交后进行中的详情页即可组装正文。
			await writeSpendLogBlocks(executor, blocksToInsert);
			// 一次往返完成「已结算判存 + 过期行接管 + 登记」：
			// - 已结算的 request_id 不再登记（历史 SpendLog 已代表这次 attempt 的归属）；
			// - 同 id 的在途行只有租约过期才允许被本次请求接管，未过期说明并发重复；
			// - 判存失败与冲突都返回 false，调用方统一按重复 request_id 拒绝。
			const registered = await spendRepositoryFor(db).registerActiveRequest(executor, {
				requestId: input.requestId,
				callType: input.callType,
				apiKey: apiKey,
				model: input.model,
				startTime: input.startTime,
				userId: auth.user_id,
				teamId: auth.team_id,
				organizationId: auth.organization_id,
				endUserId: auth.end_user_id,
				requesterIpAddress: getRequesterIpAddress(input.req),
				sessionId: getOrCreateSpendSessionId(input.req),
				metadata: buildActiveRequestMetadata(input.req),
				proxyServerRequest: (proxyServerRequest ?? {}) as Record<string, unknown>,
				expiresAt: expiresAt,
				now: now,
			});
			if (!registered) {
				throw ApiError.conflict(`重复的 request_id: ${input.requestId}`);
			}
		};
		if (blocksToInsert.length === 0) {
			// 没有块要写时不必开事务：单条语句本身原子，省掉 BEGIN/COMMIT 两次往返。
			await writeActiveRequest(db);
		} else {
			await db.transaction(async (tx) => await writeActiveRequest(tx));
		}
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("活跃请求记录数据库暂不可用");
	}
	rememberSpendLogBlocks(blocksToInsert);
	markSpendLogChanged();
	return pendingBody === undefined ? {} : { pendingBody: pendingBody };
}

/**
 * 延长仍在执行的活跃请求租约。
 * @param db
 * @param requestId
 */
export async function renewActiveRequest(db: NodePgDatabase<typeof schema>, requestId: string): Promise<boolean> {
	const now = new Date();
	return await spendRepositoryFor(db).renewActiveRequestLease(db, requestId, new Date(now.getTime() + ACTIVE_REQUEST_LEASE_MS), now);
}

/** checkpoint metadata 的顶层 key 枚举。 */
export type ActiveRequestCheckpointKey = "responses_execution" | "streaming_execution";

/**
 * Persist a bounded execution checkpoint without making observability writes
 * part of the provider success path. The final SpendLog transaction still owns
 * accounting; this journal only preserves already observed request state for
 * diagnostics and restart recovery.
 *
 * 流式过程中详情页读的是进程内存里的实时快照（LiveResponseRegistry），不再每 400ms
 * 整体重写 jsonb；这里只在流结束时写一次，用于崩溃恢复与「刚结束、还没结算」的短暂窗口。
 * @param db
 * @param requestId
 * @param checkpoint
 * @param key - metadata 顶层 key；CLIProxy 用 responses_execution，普通流式用 streaming_execution
 */
export async function checkpointActiveRequest(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
	checkpoint: unknown,
	key: ActiveRequestCheckpointKey = "responses_execution",
): Promise<boolean> {
	const now = new Date();
	const sanitizedCheckpoint = sanitizeActiveRequestPayload(key === "streaming_execution" ? checkpointProgress(checkpoint) : checkpoint);
	// 列表只展示注册时确定的行字段；流式 checkpoint 只属于详情页，不触发列表刷新，
	// 否则持续流式期间会退化成每 500ms 全量拉取一次列表。
	return await spendRepositoryFor(db).writeActiveRequestCheckpoint(db, requestId, sanitizedCheckpoint, key, now);
}

/**
 * 删除不再执行的活跃请求行。
 * @param db
 * @param requestId
 */
export async function removeActiveRequest(db: NodePgDatabase<typeof schema>, requestId: string): Promise<void> {
	await spendRepositoryFor(db).deleteActiveRequest(db, requestId);
	markSpendLogChanged();
}

/**
 * 活跃请求租约心跳；失败只影响实时展示，不阻断 Provider 请求。
 * @param db
 * @param requestId
 * @param options
 */
export function startActiveRequestHeartbeat(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
	options: { intervalMs?: number } = {},
): SpendReservationHeartbeat {
	const intervalMs = options.intervalMs ?? Math.floor(ACTIVE_REQUEST_LEASE_MS / 3);
	let stopped = false;
	const renew = async (): Promise<boolean> => {
		if (stopped) {
			return false;
		}
		try {
			return await renewActiveRequest(db, requestId);
		} catch (error) {
			logger.warn("活跃请求续租失败", { error: error, requestId: requestId });
			return false;
		}
	};
	const timer = setInterval(() => void renew(), intervalMs);
	timer.unref?.();
	return {
		markProviderStarted: (): void => undefined,
		renewNow: renew,
		stop: (): void => {
			if (stopped) {
				return;
			}
			stopped = true;
			clearInterval(timer);
		},
	};
}
