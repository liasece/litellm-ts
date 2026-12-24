import { randomUUID } from "node:crypto";
import { sql, type SQL } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import { describeAnthropicContinuity } from "../spend/anthropicContinuity";
import { classifyAnthropicContinuation } from "../spend/anthropicSnapshot";
import { describeSessionMessages } from "../spend/sessionContinuity";
import { hydrateSpendLogRow } from "../spend/SpendLogBlocks";
import { attachInternalCalls } from "./SessionInternalCallRepository";
import { buildSessionPath, isPrunedExtension, type SessionInput, type SessionPath } from "../spend/sessionBranch";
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
	/** 可见范围内的首个分支、共享前缀分叉，或缺少可验证的父级信息。 */
	readonly reason: "root" | "fork" | "unknown";
	/** 当前分支可见流水的实际费用。 */
	readonly spend: number;
	/** 当前分支可见流水的总用量。 */
	readonly total_tokens: number;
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
 WITH members AS (
 SELECT branch_id,request_id,"startTime","endTime",spend,total_tokens,
 min("startTime") OVER branch AS first_seen,max("startTime") OVER branch AS last_seen
 FROM "LiteLLM_SpendLogs"
 WHERE session_group_key=${sessionKey} AND branch_id IS NOT NULL AND ${visibilityClause}
 WINDOW branch AS (PARTITION BY branch_id)
 ), visible AS (
 SELECT branch_id,count(*)::int AS request_count,
 coalesce(sum(spend),0)::float8 AS spend,coalesce(sum(total_tokens),0)::float8 AS total_tokens,
 min(request_id) FILTER (WHERE "startTime"=first_seen) AS first_request_id,
 max(request_id) FILTER (WHERE "startTime"=last_seen) AS last_request_id,
 min("startTime") AS created_at,max("endTime") AS updated_at
 FROM members
 GROUP BY branch_id
 )
 SELECT v.*,p.branch_id AS parent_branch_id,
 CASE WHEN p.branch_id IS NOT NULL THEN 'fork'
 WHEN b.parent_branch_id IS NULL AND b.scope_id IS NOT NULL AND v.request_count=b.request_count THEN 'root'
 ELSE 'unknown' END AS reason,
 CASE WHEN p.branch_id IS NULL THEN 0 ELSE b.base_depth END AS base_depth,
 CASE WHEN b.scope_id IS NOT NULL AND v.request_count=b.request_count THEN b.head_depth ELSE 0 END AS head_depth
 FROM visible v JOIN "LiteLLM_SessionBranches" b ON b.branch_id=v.branch_id
 LEFT JOIN "LiteLLM_SessionBranches" origin ON b.parent_branch_id=origin.branch_id AND origin.scope_id=b.scope_id
 LEFT JOIN visible p ON p.branch_id=COALESCE(origin.logical_branch_id,origin.branch_id)
 AND p.branch_id<>v.branch_id AND p.created_at<=v.created_at AND b.request_count=v.request_count
 WHERE b.session_key=${sessionKey}
 ORDER BY v.created_at,v.branch_id`);
	return result.rows;
}

/**
 * 回放和实时裁剪验证共用同一个解码器。只读下游首要字段，避免取出上游响应和工具定义。
 * @param tx - 流水事务
 * @param requestId - 已写入的请求
 * @param withResponse - 历史摘要匹配时读取响应
 */
export async function readSessionSnapshot(tx: SpendLogTransaction, requestId: string, withResponse = false): Promise<SessionPath | null> {
	const row = (
		await tx.execute<SessionInput & Record<string, unknown>>(sql`
 SELECT request_id,status,call_type,api_key,team_id,organization_id,"user",end_user,session_group_key AS "groupKey",messages,
 ${withResponse ? sql`response` : sql`NULL`} AS response,
 CASE WHEN status='aborted' THEN metadata->>'termination_reason' END AS "abortedBy",
 jsonb_build_object('url',proxy_server_request->>'url','headers',jsonb_build_object('user-agent',proxy_server_request#>>'{headers,user-agent}'),
 'body', CASE WHEN jsonb_typeof(proxy_server_request->'body')='object'
 THEN (proxy_server_request->'body')-'tools'-'_litellm_ref_tools' END) AS proxy_server_request
 FROM "LiteLLM_SpendLogs" WHERE request_id=${requestId} AND metadata->>'session_group_key'=session_group_key`)
	).rows[0];
	if (!row) {
		return null;
	}
	const snapshot = await hydrateSpendLogRow(tx, row);
	const path = buildSessionPath(snapshot, row.messages);
	if (!path || !withResponse) {
		return path;
	}
	return {
		...path,
		response: row.status === "success" ? snapshot.response : undefined,
		clientDisconnected: row.abortedBy === "client_disconnected",
		serverRestart: row.abortedBy === "server_restart",
	};
}

/**
 * 只有作用域和会话键同时相等，辅助请求才允许使用主对话的归属。
 * @param tx - 流水事务
 * @param requestId - 已写入的请求
 * @param path - 当前输入的有序前缀
 */
async function precedingMain(tx: SpendLogTransaction, requestId: string, path: SessionPath) {
	return (
		await tx.execute<{ request_id: string; branch_id: string }>(sql`
 SELECT l.request_id,l.branch_id FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" b USING(branch_id)
 WHERE l.session_group_key=${path.groupKey} AND b.scope_id=${path.scopeId}
 AND l.session_kind NOT IN ('internal','summary','suggestion','compact')
 AND (l."startTime",l.request_id)<(SELECT "startTime",request_id FROM "LiteLLM_SpendLogs" WHERE request_id=${requestId})
 ORDER BY l."startTime" DESC,l.request_id DESC LIMIT 1`)
	).rows[0];
}

/**
 * 物理分支只表示快照变化。逻辑分支可跨越已验证的裁剪和摘要。
 * 请求正文与时间均保留，之后的普通追加直接从物理分支取得逻辑归属。
 * @param tx - 流水事务
 * @param requestId - 已写入的请求
 * @param snapshotId - 新快照分支
 * @param target - 已核实的逻辑分支
 * @param kind - 快照切换原因
 * @param checkpoint - 已核实的压缩摘要标识
 */
async function linkSegment(
	tx: SpendLogTransaction,
	requestId: string,
	snapshotId: string,
	target: string,
	kind: "prune" | "continuation" | "resume",
	checkpoint?: string,
) {
	const result = await tx.execute<{ branch_id: string }>(sql`
 WITH linked AS (
 UPDATE "LiteLLM_SessionBranches" s SET logical_branch_id=b.branch_id
 FROM "LiteLLM_SessionBranches" b
 WHERE s.branch_id=${snapshotId} AND b.branch_id=${target} AND s.scope_id=b.scope_id
 AND s.session_key=b.session_key AND s.branch_id<>b.branch_id AND b.logical_branch_id IS NULL
 RETURNING s.branch_id)
 UPDATE "LiteLLM_SpendLogs" l SET branch_id=${target},
 session_kind=CASE WHEN request_id=${requestId} THEN ${kind} ELSE session_kind END,
 session_checkpoint=CASE WHEN request_id=${requestId} THEN ${checkpoint ?? null} ELSE session_checkpoint END
 FROM linked WHERE l.branch_id=linked.branch_id AND l.session_group_key=(SELECT session_key FROM "LiteLLM_SessionBranches" WHERE branch_id=${snapshotId})
 RETURNING l.branch_id`);
	return result.rows[0]?.branch_id ?? snapshotId;
}

/**
 * 并行上下文中，摘要的输入比时间相邻更可靠。指令前的完整前缀必须由更早的真实请求持有，
 * 且新旧权限范围一致。只有通用系统开头时不从中推断父节点。
 * @param tx - 流水事务
 * @param requestId - 已写入的请求
 * @param path - 当前输入的有序前缀
 */
export async function summaryOrigin(tx: SpendLogTransaction, requestId: string, path: SessionPath): Promise<string | undefined> {
	if ((path.kind !== "summary" && path.kind !== "suggestion") || path.prefixes.length < 3) {
		return undefined;
	}
	const row = (
		await tx.execute<{ id: string }>(sql`
 SELECT coalesce(b.logical_branch_id,b.branch_id) AS id FROM "LiteLLM_SessionPrefixes" p
 JOIN "LiteLLM_SessionBranches" b USING(branch_id)
 WHERE p.prefix_id IN (${path.prefixes.at(-2)},${path.kind === "suggestion" && path.prefixes.length >= 4 ? path.prefixes.at(-3) : null}) AND b.session_key=${path.groupKey} AND b.scope_id=${path.scopeId}
 AND EXISTS(SELECT 1 FROM "LiteLLM_SpendLogs" l WHERE l.session_group_key=b.session_key
 AND l.branch_id=coalesce(b.logical_branch_id,b.branch_id) AND l.session_kind NOT IN ('internal','summary','suggestion','compact')
 AND l."startTime"<(SELECT "startTime" FROM "LiteLLM_SpendLogs" WHERE request_id=${requestId})) ORDER BY (p.prefix_id=${path.prefixes.at(-2)}) DESC LIMIT 1`)
	).rows[0];
	return row?.id;
}

async function attachAuxiliary(tx: SpendLogTransaction, requestId: string, path: SessionPath) {
	const target = (await summaryOrigin(tx, requestId, path)) ?? (await precedingMain(tx, requestId, path))?.branch_id ?? null;
	await saveCheckpoint(tx, requestId, path, target);
	return target;
}

// 客户端收到压缩结果即可开始下一轮，网关两个结算任务的提交顺序不一定等同于请求顺序。
// 只有同一主体、同一会话的确切检查点可以补连，不能按最后一条主请求猜测 Codex 的分支。
async function saveCheckpoint(tx: SpendLogTransaction, requestId: string, path: SessionPath, target: string | null) {
	const kind = path.kind === "main" ? "source" : path.kind;
	const attachToBranch = !path.anthropic && (path.kind === "summary" || path.kind === "suggestion");
	await tx.execute(sql`UPDATE "LiteLLM_SpendLogs" SET session_kind=${kind},session_checkpoint=${path.outputCheckpoint ?? null}
 ${attachToBranch ? sql`,branch_id=${target}` : sql``}
 WHERE request_id=${requestId} AND ${attachToBranch ? sql`branch_id IS NULL` : sql`branch_id=${target}`}`);
	if (!target || !path.outputCheckpoint) {
		return;
	}
	const later = (
		await tx.execute<{ request_id: string; branch_id: string }>(sql`
 SELECT l.request_id,l.branch_id FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" b USING(branch_id)
 WHERE l.session_group_key=${path.groupKey} AND b.scope_id=${path.scopeId}
 AND l.session_checkpoint=${path.outputCheckpoint} AND l.session_kind='main' AND l.snapshot_branch_id=l.branch_id
 AND l."startTime">=(SELECT "startTime" FROM "LiteLLM_SpendLogs" WHERE request_id=${requestId})
 ORDER BY l."startTime",l.request_id LIMIT 1`)
	).rows[0];
	if (later) {
		await linkSegment(tx, later.request_id, later.branch_id, target, "continuation", path.outputCheckpoint);
	}
}

async function inspectNewSegment(tx: SpendLogTransaction, requestId: string, path: SessionPath, snapshotId: string) {
	// 只在首次出现的物理快照上读取摘要头。普通追加走前缀索引，不反复解析或散列长摘要。
	const description = path.anthropic ? undefined : describeSessionMessages(path.messages, path.dsh);
	const checkpoint = path.anthropic ? describeAnthropicContinuity(path.messages).checkpoint : description?.checkpoint;
	if (checkpoint) {
		const previous = (
			await tx.execute<{ branch_id: string; session_kind: string }>(sql`
 SELECT l.branch_id,l.session_kind FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" b USING(branch_id)
 WHERE l.session_group_key=${path.groupKey} AND l.session_checkpoint=${checkpoint}
 AND b.scope_id=${path.scopeId} AND l.request_id<>${requestId}
 AND l."startTime"<=(SELECT "startTime" FROM "LiteLLM_SpendLogs" WHERE request_id=${requestId})
 ORDER BY l."startTime" DESC,l.request_id DESC LIMIT 1`)
		).rows[0];
		const matches =
			path.anthropic || description?.checkpointKind === "dsh"
				? previous?.session_kind === "summary"
				: previous?.session_kind === "compact" || previous?.session_kind === "source";
		if (previous && matches) {
			return linkSegment(tx, requestId, snapshotId, previous.branch_id, "continuation", checkpoint);
		}
		if (!previous) {
			await tx.execute(sql`UPDATE "LiteLLM_SpendLogs" SET session_checkpoint=${checkpoint} WHERE request_id=${requestId}`);
		}
	}
	if (description?.hasPrunedToolResult || (path.anthropic && path.messages.length >= 3)) {
		const prior = await precedingMain(tx, requestId, path);
		if (prior) {
			const old = await readSessionSnapshot(tx, prior.request_id, path.anthropic);
			if (old && path.anthropic && old.anthropic) {
				const proof = classifyAnthropicContinuation(old, path, old.response);
				if (proof) {
					return linkSegment(tx, requestId, snapshotId, prior.branch_id, proof === "client-resume" ? "resume" : "prune");
				}
			} else if (old && isPrunedExtension(old, path)) {
				return linkSegment(tx, requestId, snapshotId, prior.branch_id, "prune");
			}
		}
	}
	return snapshotId;
}

/**
 * 已写入的流水才可改变前缀归属。普通线性追加只传前一处锚点和新增标识；
 * 过期、并发、回滚产生的缓存提示由数据库拒绝，随后走完整前缀查找。
 * @param tx - 流水事务
 * @param requestId - 已成功写入的请求
 * @param path - 按消息顺序生成的前缀
 */
export async function assignSessionBranch(tx: SpendLogTransaction, requestId: string, path: SessionPath): Promise<string | null> {
	// /compact 没有附加的摘要指令，它提交的是完整输入。按实际前缀归属，也支持首轮就是压缩。
	// Messages 摘要共用源输入的真实路径，不能靠最近请求猜测。同一源的重试仍各自记账。
	if (!path.anthropic && (path.kind === "summary" || path.kind === "suggestion")) {
		return attachAuxiliary(tx, requestId, path);
	}
	const proposed = "b_" + randomUUID();
	const assign = async (depth: number) =>
		(
			await tx.execute<{ id: string | null; children: boolean }>(sql`
 SELECT litellm_assign_snapshot(${requestId},${path.groupKey},${path.scopeId},
 string_to_array(${path.prefixes.slice(depth).join(",")},','),${proposed},${depth},${path.prefixes[depth - 1] ?? null}) AS id,
 EXISTS(SELECT 1 FROM "LiteLLM_SpendLogs" WHERE session_kind='internal' AND metadata->>'parent_request_id'=${requestId}) AS children`)
		).rows[0];
	let result = await assign(path.anchorDepth);
	if (!result?.id && path.anchorDepth) {
		result = await assign(0);
	}
	if (!result?.id) {
		return null;
	}
	let target = result.id;
	if (target === proposed) {
		target = await inspectNewSegment(tx, requestId, path, proposed);
	}
	if (path.kind === "summary" || path.kind === "compact" || path.outputCheckpoint) {
		await saveCheckpoint(tx, requestId, path, target);
	}
	if (result.children) {
		await attachInternalCalls(tx, requestId);
	}
	return target;
}

/**
 * 回收读取已写入的归属和请求体，避免依赖重启前的进程内状态。
 * @param tx - 流水事务
 * @param requestIds - 由回收路径实际处理的请求
 */
export async function recoveredSessionInputs(tx: SpendLogTransaction, requestIds: readonly string[]): Promise<SessionInput[]> {
	const result = await tx.execute<SessionInput & Record<string, unknown>>(sql`
 SELECT request_id,status,call_type,api_key,team_id,organization_id,"user",end_user,
 session_group_key AS "groupKey", messages,response,jsonb_build_object('url',proxy_server_request->>'url','headers',jsonb_build_object('user-agent',proxy_server_request#>>'{headers,user-agent}'),'body',proxy_server_request->'body') AS proxy_server_request
 FROM "LiteLLM_SpendLogs"
 WHERE request_id=ANY(${sql.param([...requestIds])}::text[]) AND branch_id IS NULL
 AND metadata->>'session_group_key'=session_group_key
 AND metadata->>'termination_reason' IN ('server_restart','lease_expired')
 ORDER BY session_group_key,"startTime",request_id`);
	return result.rows;
}
