/**
 * 会话分支表访问。
 *
 * `LiteLLM_Sessions` / `LiteLLM_SessionBranches` 的读写集中在这里；归并判定本身是纯函数，
 * 留在 `src/spend/sessionBranch.ts`，可脱离数据库单测。
 *
 * 分支只由结算路径写入：head 推进与 SpendLogs 行插入同事务，回滚时不会留下已推进却没有
 * 对应流水的幽灵分支。同会话用事务级 advisory lock 串行化，避免并发首请求各建根分支。
 */
import { randomUUID } from "node:crypto";
import { desc, eq, sql, type SQL } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import { liteLLM_Sessions, liteLLM_SessionBranches } from "../db/schema/sessionBranch";
import { planSessionBranchMerge, toOrderedBlockIds } from "../spend/sessionBranch";

/** 分支读写句柄：普通连接或调用方事务。结算路径传入自己的事务，保证与流水原子提交。 */
export type SessionBranchExecutor = DrizzleDb | Parameters<Parameters<DrizzleDb["transaction"]>[0]>[0];

/** 会话分支的展示行。 */
export interface SessionBranchSummary extends Record<string, unknown> {
	/** 我们定义的分支 ID（`b_<uuid>`）。 */
	readonly branch_id: string;
	/** 父分支 ID；根分支为 null。 */
	readonly parent_branch_id: string | null;
	/** 与父分支的分叉点深度（公共块 ID 个数）。 */
	readonly base_depth: number;
	/** 分支当前消息块数。 */
	readonly head_depth: number;
	/** 该分支首条请求 ID。 */
	readonly first_request_id: string | null;
	/** 该分支最近一条请求 ID。 */
	readonly last_request_id: string | null;
	/** 调用方可见的请求条数，不是全局计数。 */
	readonly request_count: number;
	/** 分支创建时刻。 */
	readonly created_at: Date;
	/** 最近一次推进时刻。 */
	readonly updated_at: Date;
}

/**
 * 列出某会话分组内调用方可见的分支。
 *
 * 分支表本身不带 api_key/team，不能直接套用日志可见性；这里以 SpendLogs 为可见性锚点，
 * 只返回至少有一条可见日志的分支，并把计数限定在可见行内，避免泄露其他团队的请求量。
 * 分支前缀数组只取长度：完整块 ID 列表在长会话里可达数百项，展示分叉点只需要深度。
 * @param db - 日志库
 * @param sessionKey - 规范会话分组键（`s:` / `c:`）
 * @param visibilityClause - 已鉴权的 SpendLogs 可见性条件
 * @returns 按创建时刻升序的分支摘要
 */
export async function listVisibleSessionBranches(
	db: DrizzleDb,
	sessionKey: string,
	visibilityClause: SQL,
): Promise<SessionBranchSummary[]> {
	// SpendLogs 不能起别名：可见性条件由仓储按 "LiteLLM_SpendLogs"."<列>" 生成。
	const result = await db.execute<SessionBranchSummary>(sql`
		SELECT b.branch_id,
			b.parent_branch_id,
			cardinality(b.base_prefix) AS base_depth,
			cardinality(b.head_prefix) AS head_depth,
			b.first_request_id,
			b.last_request_id,
			count("LiteLLM_SpendLogs".request_id)::int AS request_count,
			b.created_at,
			b.updated_at
		FROM "LiteLLM_SessionBranches" b
		JOIN "LiteLLM_SpendLogs"
			ON "LiteLLM_SpendLogs".branch_id = b.branch_id
			AND "LiteLLM_SpendLogs".session_group_key = ${sessionKey}
			AND ${visibilityClause}
		WHERE b.session_key = ${sessionKey}
		GROUP BY b.branch_id
		ORDER BY b.created_at ASC, b.branch_id ASC`);
	return result.rows;
}

/**
 * 读取某会话的全部分支，按最近更新在前；只有归并路径需要。
 * @param executor
 * @param sessionKey
 */
async function listBranchCandidates(executor: SessionBranchExecutor, sessionKey: string) {
	return await executor
		.select({ branchId: liteLLM_SessionBranches.branchId, headPrefix: liteLLM_SessionBranches.headPrefix })
		.from(liteLLM_SessionBranches)
		.where(eq(liteLLM_SessionBranches.sessionKey, sessionKey))
		.orderBy(desc(liteLLM_SessionBranches.updatedAt));
}

/**
 * 归并一次请求到会话分支，返回分支 ID；无会话键或消息不可用时返回 null（不分支）。
 *
 * 必须在调用方事务内执行，见文件头说明。
 * @param executor - 调用方事务句柄
 * @param sessionKey - 规范会话键（`s:` / `c:`），undefined 表示不分支
 * @param messages - 请求消息（数组或 `{messages:[...]}`）
 * @param requestId - 本次请求 ID
 * @returns 分支 ID；不分支时为 null
 */
export async function resolveSessionBranch(
	executor: SessionBranchExecutor,
	sessionKey: string | undefined,
	messages: unknown,
	requestId: string,
): Promise<string | null> {
	if (!sessionKey) {
		return null;
	}
	const ids = toOrderedBlockIds(messages);
	if (ids === null || ids.length === 0) {
		return null;
	}

	await executor.execute(sql`select pg_advisory_xact_lock(hashtext(${sessionKey}))`);
	await executor.insert(liteLLM_Sessions).values({ sessionKey: sessionKey }).onConflictDoNothing();

	const plan = planSessionBranchMerge(await listBranchCandidates(executor, sessionKey), ids);
	if (plan.kind === "advance") {
		await executor
			.update(liteLLM_SessionBranches)
			.set({
				headPrefix: plan.headPrefix,
				lastRequestId: requestId,
				requestCount: sql`${liteLLM_SessionBranches.requestCount} + 1`,
				updatedAt: new Date(),
			})
			.where(eq(liteLLM_SessionBranches.branchId, plan.branchId));
		return plan.branchId;
	}

	const branchId = `b_${randomUUID()}`;
	await executor.insert(liteLLM_SessionBranches).values({
		branchId: branchId,
		sessionKey: sessionKey,
		parentBranchId: plan.kind === "fork" ? plan.parentBranchId : null,
		basePrefix: plan.kind === "fork" ? plan.basePrefix : [],
		headPrefix: plan.headPrefix,
		firstRequestId: requestId,
		lastRequestId: requestId,
		requestCount: 1,
	});
	return branchId;
}
