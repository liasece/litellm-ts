import { sql, type SQL } from "drizzle-orm";

/**
 * 列表投影与会话详情共同使用的健康线索。输入 facts 必须先按调用方范围裁剪，
 * 不能先在全库做窗口比较再过滤：那样会把别人的失败或压缩事件带入本人的健康状态。
 *
 * 仅比较连续且可比的主请求。摘要、工具、断线恢复和已验证的裁剪会改变输入形状，
 * 不能仅凭这些变化认定误合并或重复消耗。计量缺失或样本不足时不给出推断。
 * @returns 逗号分隔的 CTE，末项 signals 为每个可见请求的分类和数值证据
 */
export function sessionHealthCtes(): SQL {
	return sql`
		health_history AS (
			SELECT f.*,
				lag(scope_id) OVER branch_window AS prev_scope,
				lag(session_kind) OVER branch_window AS prev_kind,
				lag(request_depth) OVER branch_window AS prev_depth,
				lag(prompt_tokens) OVER branch_window AS prev_prompt,
				lag(cache_read_input_tokens) OVER branch_window AS prev_cache,
				lag(model) OVER branch_window AS prev_model,
				lag(status) OVER branch_window AS prev_status,
				lag(started) OVER branch_window AS prev_time,
				lag(started,2) OVER branch_window AS earlier_time,
				lag(scope_id,2) OVER branch_window AS earlier_scope,
				lag(status,2) OVER branch_window AS earlier_status,
				lag(model,2) OVER branch_window AS earlier_model,
				lag(session_kind,2) OVER branch_window AS earlier_kind,
				lag(request_depth,2) OVER branch_window AS earlier_depth,
				lag(snapshot_branch_id,2) OVER branch_window AS earlier_snapshot,
				lag(snapshot_branch_id) OVER branch_window AS prev_snapshot
			FROM facts f
			WINDOW branch_window AS (PARTITION BY audience,session_key,branch_id,
				CASE WHEN branch_id IS NULL THEN scope_id END ORDER BY started,request_id)
		),
		health_last_input AS (
			SELECT audience,session_key,scope_id,max(started) AS last_input
			FROM facts WHERE session_kind IN ('main','source','resume','prune','continuation') AND has_valid_input
			GROUP BY audience,session_key,scope_id
		),
		health_continued AS (
			SELECT audience,session_key,scope_id,session_checkpoint,max(started) AS matched_at
			FROM facts WHERE session_checkpoint IS NOT NULL AND session_kind='continuation'
			GROUP BY audience,session_key,scope_id,session_checkpoint
		),
		health_parents AS (
			SELECT DISTINCT audience,session_key,scope_id,branch_id FROM facts WHERE branch_id IS NOT NULL
		),
		health_reasons AS (
			SELECT h.*,
				p.branch_id IS NOT NULL AND first_in_branch AND base_depth>0
					AND (snapshot_branch_id IS NULL OR snapshot_branch_id=h.branch_id) AS visible_fork,
				CASE
					WHEN h.branch_id IS NOT NULL AND h.scope_id<>prev_scope THEN 'scope_change'
					WHEN h.branch_id IS NOT NULL AND session_kind IN ('main','source')
						AND prev_kind IN ('main','source') AND prev_depth>=16
						AND request_depth>0 AND request_depth*2<prev_depth
					THEN 'depth_drop'
				END AS merge_reason,
				CASE WHEN session_kind IN ('main','source') AND prev_kind IN ('main','source')
					AND model=prev_model AND h.scope_id=prev_scope THEN
					CASE
						WHEN earlier_kind IN ('main','source') AND earlier_model=model AND earlier_scope=h.scope_id
							AND status='failure' AND prev_status='failure' AND earlier_status='failure'
							AND started-earlier_time<=interval '5 minutes' THEN 'failed_retries'
						WHEN status='success' AND prev_status='success' AND prompt_tokens>=4096 AND prev_prompt>=4096
							AND prompt_tokens BETWEEN prev_prompt*0.8 AND prev_prompt*1.25
							AND prev_cache>=prev_prompt*0.7 AND cache_read_input_tokens<=prompt_tokens*0.2
						THEN 'cache_drop'
						WHEN earlier_kind IN ('main','source') AND earlier_model=model AND earlier_scope=h.scope_id
							AND snapshot_branch_id=prev_snapshot AND snapshot_branch_id=earlier_snapshot
							AND request_depth=prev_depth AND request_depth=earlier_depth AND request_depth>0
							AND prompt_tokens>=8192 AND started-earlier_time<=interval '5 minutes'
						THEN 'repeated_context'
					END
				END AS consumption_reason,
				COALESCE(session_kind IN ('summary','compact','source') AND status='success'
					AND session_checkpoint IS NOT NULL AND last_input>started
					AND (c.matched_at IS NULL OR c.matched_at<started),FALSE) AS compression
			FROM health_history h
			LEFT JOIN health_last_input USING (audience,session_key,scope_id)
			LEFT JOIN health_continued c USING (audience,session_key,scope_id,session_checkpoint)
			LEFT JOIN health_parents p ON h.first_in_branch AND h.audience=p.audience AND h.session_key=p.session_key
				AND h.scope_id=p.scope_id AND h.parent_branch_id=p.branch_id
		),
		signals AS (
			SELECT r.*,
				COALESCE(visible_fork AND session_kind IN ('main','source')
					AND base_depth>=8 AND request_depth>0 AND base_depth>=request_depth*0.8,FALSE) AS split,
				merge_reason IS NOT NULL AS "merge",
				COALESCE(branch_id IS NULL AND session_declared AND has_valid_input
					AND session_kind NOT IN ('summary','suggestion','internal')
					AND started>=timestamp '2026-12-24 02:52:12',FALSE) AS unlinked,
				consumption_reason IS NOT NULL AS consumption
			FROM health_reasons r
		)`;
}
