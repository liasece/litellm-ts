import { and, sql, type SQL } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import type { SessionPosition } from "../spend/sessionPosition";
import { listVisibleSessionBranches } from "./SessionBranchRepository";
import { sessionFacts } from "./SessionFactsRepository";
import { sessionHealthCtes } from "./SessionHealthQuery";
import { sessionTimelineRepositoryFor } from "./SessionTimelineRepository";
import { spendReportingRepositoryFor } from "./SpendReportingRepository";

/** 同一会话内活跃和已结算流水使用分别构造的鉴权条件。 */
interface SessionDetailScope {
	readonly sessionKey: string;
	readonly visibility: SQL;
	readonly activeVisibility: SQL;
	readonly branchId?: string;
	readonly before: SessionPosition | null;
	readonly limit: number;
}

interface DetailResult extends Record<string, unknown> {
	readonly visible: boolean;
	readonly requests: Record<string, unknown>[];
	readonly usage: Record<string, unknown>[];
	readonly anomalies: Record<string, unknown>[];
}

// 每个点汇总相邻请求，保留最后的请求和模型，事件取并集。窗口划分覆盖整个会话，
// 切换请求页或查看单个分支时不改变横轴和费用分母。
const usageCtes = sql`
	bucketed AS (
		SELECT started,ended,request_id,model,prompt_tokens,completion_tokens,total_tokens,spend,
			cache_read_input_tokens,cache_creation_input_tokens,session_kind,visible_fork,
			prev_status='failure' AND model=prev_model AND scope_id=prev_scope AND started-prev_time<=interval '5 minutes' AS retried,
			model<>prev_model AND scope_id=prev_scope AS switched,
			ntile(160) OVER (ORDER BY started,request_id) AS bucket
		FROM signals
	),
	buckets AS (
		SELECT bucket,min(started) AS "startTime",max(coalesce(ended,started)) AS "endTime",
			count(*)::int AS request_count,coalesce(max(prompt_tokens),0) AS context_tokens,
			coalesce(sum(prompt_tokens),0) AS prompt_tokens,coalesce(sum(completion_tokens),0) AS completion_tokens,
			coalesce(sum(total_tokens),0) AS total_tokens,coalesce(sum(spend),0) AS spend,
			coalesce(sum(cache_read_input_tokens),0) AS cache_read_input_tokens,
			coalesce(sum(cache_creation_input_tokens),0) AS cache_creation_input_tokens,
			array_remove(ARRAY[
				CASE WHEN bool_or(switched) THEN 'model_switch' END,
				CASE WHEN bool_or(session_kind='prune') THEN 'prune' END,
				CASE WHEN bool_or(session_kind IN ('summary','compact','source')) THEN 'compact' END,
				CASE WHEN bool_or(session_kind='continuation') THEN 'continuation' END,
				CASE WHEN bool_or(retried) THEN 'retry' END,
				CASE WHEN bool_or(visible_fork) THEN 'fork' END,
				CASE WHEN bool_or(session_kind='resume') THEN 'resume' END
			],NULL) AS events
		FROM bucketed GROUP BY bucket
	),
	points AS (
		SELECT b.*,last.request_id,last.model FROM buckets b JOIN (
			SELECT DISTINCT ON (bucket) bucket,request_id,model FROM bucketed
			ORDER BY bucket,started DESC,request_id DESC
		) last USING(bucket)
	)`;

// 只带回每类最新一条可核查的证据，归属摘要、检查点和访问凭据留在数据库内。
const evidenceCtes = sql`
	evidence AS (
		SELECT code,reason,request_id,branch_id,started AS "startTime",observed,baseline
		FROM signals
		CROSS JOIN LATERAL (VALUES
			('split',split,'shared_prefix',least(base_depth,request_depth),request_depth),
			('merge',"merge",merge_reason,
				CASE WHEN merge_reason='depth_drop' THEN request_depth END,
				CASE WHEN merge_reason='depth_drop' THEN prev_depth END),
			('unlinked',unlinked,'missing_branch',NULL,NULL),
			('compression',compression,'missing_continuation',NULL,NULL),
			('consumption',consumption,consumption_reason,
				CASE WHEN consumption_reason='cache_drop' THEN 100.0*cache_read_input_tokens/nullif(prompt_tokens,0) ELSE 3 END,
				CASE WHEN consumption_reason='cache_drop' THEN 100.0*prev_cache/nullif(prev_prompt,0) END)
		) signal(code,detected,reason,observed,baseline)
		WHERE detected
	),
	anomalies AS (
		SELECT DISTINCT ON(code) code,reason,request_id,branch_id,"startTime",baseline,
			coalesce(observed,count(*) OVER (PARTITION BY code)) AS value,
			count(*) OVER (PARTITION BY code) AS count
		FROM evidence ORDER BY code,"startTime" DESC,request_id DESC
	)`;

/**
 * 复用列表可见事实计算用量与健康度。外部只得到有界分页、聚合点和证据，
 * 既不读取会话正文也不下发内部权限字段。分支尚未确定的在途行只能出现在整组视图。
 * @param db - 日志数据库
 * @param scope - 权限、目标会话及请求页
 */
export async function loadSessionDetail(db: DrizzleDb, scope: SessionDetailScope) {
	const { sessionKey, visibility, activeVisibility, before, branchId, limit } = scope;
	const where = and(spendReportingRepositoryFor(db).sessionGroupClause(sessionKey), visibility) as SQL;
	const active = sessionTimelineRepositoryFor(db).sessionActiveClause(sessionKey, activeVisibility);
	const cursor = before ? sql`AND (started,request_id)<(${before.startTime.toISOString()}::timestamp,${before.requestId})` : sql``;
	return await db.transaction(
		async (tx) => {
			const result = await tx.execute<DetailResult>(sql`
			WITH facts AS (${sessionFacts(where)}), ${sessionHealthCtes()}, ${usageCtes}, ${evidenceCtes},
			page_source AS (
				SELECT request_id,started,ended,model,call_type,branch_id,session_kind,status,
					prompt_tokens,completion_tokens,total_tokens,cache_read_input_tokens,cache_creation_input_tokens,spend,error_code
				FROM facts
				${
					branchId
						? sql`WHERE branch_id=${branchId}`
						: sql`
					UNION ALL
					SELECT request_id,"startTime",NULL,model,call_type,NULL,'main',
						CASE WHEN metadata->>'status'='queued' THEN 'queued' ELSE 'in_progress' END,
						0,0,0,0,0,0,NULL
					FROM "LiteLLM_ActiveRequests" WHERE ${active}`
				}
			),
			request_page AS (
				SELECT request_id,started AS "startTime",ended AS "endTime",coalesce(model,'') AS model,call_type,branch_id,session_kind,status,
					coalesce(prompt_tokens,0) AS prompt_tokens,coalesce(completion_tokens,0) AS completion_tokens,
					coalesce(total_tokens,0) AS total_tokens,coalesce(cache_read_input_tokens,0) AS cache_read_input_tokens,
					coalesce(cache_creation_input_tokens,0) AS cache_creation_input_tokens,coalesce(spend,0) AS spend,error_code
				FROM page_source WHERE TRUE ${cursor} ORDER BY started DESC, request_id DESC LIMIT ${limit + 1}
			)
			SELECT EXISTS(SELECT 1 FROM page_source) AS visible,
				COALESCE((SELECT json_agg(r ORDER BY "startTime" DESC,request_id DESC) FROM request_page r),'[]') AS requests,
				COALESCE((SELECT jsonb_agg(to_jsonb(p)-'bucket' ORDER BY bucket) FROM points p),'[]') AS usage,
				COALESCE((SELECT json_agg(a ORDER BY code) FROM anomalies a),'[]') AS anomalies`);
			const data = result.rows[0];
			if (!data?.visible) {
				return null;
			}
			const branches = await listVisibleSessionBranches(tx, sessionKey, visibility);
			return { branches: branches, requests: data.requests, usage: data.usage, anomalies: data.anomalies };
		},
		{ isolationLevel: "repeatable read", accessMode: "read only" },
	);
}
