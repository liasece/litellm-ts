import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import type { SessionInput, SessionPath } from "../spend/sessionBranch";
import type { SpendLogTransaction } from "./SpendLogRepository";

/** 分支列表的请求标识、时间和条数均限于当前调用方可见的流水。 */
export interface SessionBranchSummary extends Record<string, unknown> {
	/** 内部对话标识。 */
	readonly branch_id: string;
	/** 不可见的父节点不输出。 */
	readonly parent_branch_id: string | null;
	/** 与可见父分支的公共消息数。 */
	readonly base_depth: number;
	/** 本分支最新深度，部分可见时省略。 */
	readonly head_depth: number;
	/** 可见的最早请求。 */
	readonly first_request_id: string | null;
	/** 可见的最后请求。 */
	readonly last_request_id: string | null;
	/** 可见请求数。 */
	readonly request_count: number;
	/** 可见请求的最早开始时间。 */
	readonly created_at: Date;
	/** 可见请求的最晚结束时间。 */
	readonly updated_at: Date;
}

/**
 * 旧分支可能混合多个权限范围。即使分支部分可见，也不能下发全局首尾请求或不可见的祖先。
 * @param db - 日志库
 * @param sessionKey - 客户端会话键
 * @param visibilityClause - 只适用于 SpendLogs 的可见性条件
 */
export async function listVisibleSessionBranches(
	db: DrizzleDb,
	sessionKey: string,
	visibilityClause: SQL,
): Promise<SessionBranchSummary[]> {
	const result = await db.execute<SessionBranchSummary>(sql`
 WITH visible AS (
 SELECT branch_id,count(*)::int AS request_count,
 (array_agg(request_id ORDER BY "startTime",request_id))[1] AS first_request_id,
 (array_agg(request_id ORDER BY "startTime" DESC,request_id DESC))[1] AS last_request_id,
 min("startTime") AS created_at,max("endTime") AS updated_at
 FROM "LiteLLM_SpendLogs"
 WHERE session_group_key=${sessionKey} AND branch_id IS NOT NULL AND ${visibilityClause}
 GROUP BY branch_id
 )
 SELECT v.*,p.branch_id AS parent_branch_id,
 CASE WHEN p.branch_id IS NULL THEN 0 ELSE b.base_depth END AS base_depth,
 CASE WHEN b.scope_id IS NOT NULL AND v.request_count=b.request_count THEN b.head_depth ELSE 0 END AS head_depth
 FROM visible v JOIN "LiteLLM_SessionBranches" b ON b.branch_id=v.branch_id
 LEFT JOIN visible p ON p.branch_id=b.parent_branch_id AND b.scope_id IS NOT NULL AND b.request_count=v.request_count
 WHERE b.session_key=${sessionKey}
 ORDER BY v.created_at,v.branch_id`);
	return result.rows;
}

/**
 * 仅在本次流水成功插入后调用。前缀归属、分支计数与流水同事务生效。
 * @param tx - 流水事务
 * @param requestId - 已成功写入的请求
 * @param path - 按消息顺序生成的前缀
 */
export async function assignSessionBranch(tx: SpendLogTransaction, requestId: string, path: SessionPath): Promise<string | null> {
	const result = await tx.execute<{ id: string | null }>(sql`
 SELECT litellm_assign_branch(${requestId},${path.groupKey},${path.scopeId},
 string_to_array(${path.prefixes.join(",")},','),${"b_" + randomUUID()}) AS id`);
	return result.rows[0]?.id ?? null;
}

/**
 * 回收读取已写入的归属和请求体，避免依赖重启前的进程内状态。
 * @param tx - 流水事务
 * @param requestIds - 由回收路径实际处理的请求
 */
export async function recoveredSessionInputs(tx: SpendLogTransaction, requestIds: readonly string[]): Promise<SessionInput[]> {
	const result = await tx.execute<SessionInput & Record<string, unknown>>(sql`
 SELECT request_id,call_type,api_key,team_id,organization_id,"user",end_user,
 session_group_key AS "groupKey", messages,jsonb_build_object('body',proxy_server_request->'body') AS proxy_server_request
 FROM "LiteLLM_SpendLogs"
 WHERE request_id=ANY(${sql.param([...requestIds])}::text[]) AND branch_id IS NULL
 AND metadata->>'session_group_key'=session_group_key
 AND metadata->>'termination_reason' IN ('server_restart','lease_expired')
 ORDER BY session_group_key,"startTime",request_id`);
	return result.rows;
}
