import { sql } from "drizzle-orm";
import type { SpendLogTransaction } from "./SpendLogRepository";

/**
 * 网关内部调用记录自己的用量，但沿用父请求的分支，不能用工具输入推进对话。
 *
 * 父子任一方都可能先结算。同一组的流水插入触发器已持有会话行锁，后写入方
 * 能看到先提交的另一方。只更新确实发生变更的关联，重试不再次触发分支计数。
 * 历史流水即使带旧审计标记，也须由维护脚本显式标记为 internal 才能参与。
 * @param tx - 插入流水或修复关联的同一事务
 * @param parentRequestId - 网关在审计时记录的父请求标识
 * @param childRequestIds - 父请求结算时省略；子请求结算或历史修复时只处理指定流水
 * @returns 本次真正关联的内部调用数
 */
export async function attachInternalCalls(
	tx: SpendLogTransaction,
	parentRequestId: string,
	childRequestIds?: readonly string[],
): Promise<number> {
	if (!parentRequestId.trim() || childRequestIds?.length === 0) {
		return 0;
	}
	const selected = childRequestIds ? sql`AND child.request_id = ANY(${sql.param([...childRequestIds])}::text[])` : sql``;
	// 与 buildSessionPath 的归属维度保持一致。会话键经过投影裁剪时不能用回退的
	// 请求级 UUID 推测归属，即使它碰巧与其他会话的标识相同。
	const result = await tx.execute<{ attached: number }>(sql`
		WITH changed AS (
			UPDATE "LiteLLM_SpendLogs" child
			SET branch_id = parent.branch_id
			FROM "LiteLLM_SpendLogs" parent
			JOIN "LiteLLM_SessionBranches" branch
				ON branch.branch_id = parent.branch_id
				AND branch.session_key = parent.session_group_key
				AND branch.scope_id IS NOT NULL
			WHERE parent.request_id = ${parentRequestId}
				AND parent.session_kind <> 'internal'
				AND child.session_kind = 'internal'
				AND child.metadata->>'internal_call_type' = 'builtin_capability'
				AND child.metadata->>'parent_request_id' = parent.request_id
				AND child.session_group_key = parent.session_group_key
				AND child.metadata->>'session_group_key' = child.session_group_key
				AND parent.metadata->>'session_group_key' = parent.session_group_key
				AND child.api_key = parent.api_key
				AND child.organization_id IS NOT DISTINCT FROM parent.organization_id
				AND child.team_id IS NOT DISTINCT FROM parent.team_id
				AND COALESCE(child."user", '') = COALESCE(parent."user", '')
				AND child.end_user IS NOT DISTINCT FROM parent.end_user
				AND child.branch_id IS DISTINCT FROM parent.branch_id
				${selected}
			RETURNING 1
		)
		SELECT count(*)::int AS attached FROM changed
	`);
	return result.rows[0]?.attached ?? 0;
}
