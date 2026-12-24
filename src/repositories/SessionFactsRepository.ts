import { spendLogStatusSql } from "../spend/spendLogStatus";
import { sql, type SQL } from "drizzle-orm";
import { liteLLM_ActiveRequests } from "../db/schema/activeRequests";

/** 与旧日志的规范分组规则一致。在途登记已生成 session_id，只有客户端显式分组才覆盖它。 */
export function activeSessionKey(): SQL {
	return sql`coalesce(nullif(${liteLLM_ActiveRequests.metadata}->>'session_group_key',''),
 's:'||lower(nullif(btrim(${liteLLM_ActiveRequests.session_id}),'')))`;
}

/**
 * 列表与详情共同的窄列输入。权限条件作用于原始流水，调用方再按可见范围聚合。
 * 分支上线前没有快照索引，不解压旧消息猜测深度，也不据此生成漏挂警报。
 * @param where - SpendLogs 的会话键和可见性条件
 */
export function sessionFacts(where: SQL): SQL {
	return sql`SELECT f.*,
   f.request_depth>0 AND f.client NOT IN ('Other') AND f.call_type IN ('amessages','aresponses','acompletion','completion')
   AND (f.call_type IN ('amessages','aresponses') OR f.endpoint ~* '/(chat/completions|responses(/compact)?)/?$|:(stream)?generateContent') AS has_valid_input
 FROM (
   SELECT l.session_group_key AS session_key,'all'::text AS audience,l.request_id,
     l."startTime" AS started,l."endTime" AS ended,coalesce(nullif(l.model_group,''),l.model,'') AS model,
     l.call_type,l.endpoint,l.team_id,l."user" AS owner_user,l.key_alias,
     md5(jsonb_build_array(l.organization_id,l.team_id,l.api_key,coalesce(l."user",''),l.end_user)::text) AS scope_id,
     l.branch_id,l.snapshot_branch_id,l.session_kind,l.session_checkpoint,coalesce(${spendLogStatusSql(sql`l.status`, sql`l.metadata`)},'success') AS status,l.error_code,
     l.prompt_tokens,l.completion_tokens,l.cache_read_input_tokens,l.cache_creation_input_tokens,l.total_tokens,l.spend,
     coalesce(origin.base_depth,0) AS base_depth, coalesce(origin.scope_id IS NOT NULL AND origin.first_request_id=l.request_id,false) AS first_in_branch,
     coalesce(parent.logical_branch_id,parent.branch_id) AS parent_branch_id,
     coalesce(l.session_client, litellm_session_client(l.call_type,l.endpoint,l.session_group_key,
       CASE WHEN l."endTime">=timestamp '2026-12-24 02:52:12'
         THEN left(l.proxy_server_request#>>'{headers,user-agent}',256) END)) AS client,
     coalesce(l.session_declared,CASE WHEN l."endTime">=timestamp '2026-12-24 02:52:12'
       THEN coalesce(l.metadata->>'session_group_key'=l.session_group_key,false) ELSE false END) AS session_declared,
     coalesce(l.session_depth,CASE WHEN l."endTime">=timestamp '2026-12-24 02:52:12'
       THEN litellm_session_depth(l.messages,l.proxy_server_request) END) AS request_depth
   FROM (SELECT * FROM "LiteLLM_SpendLogs" WHERE ${where}) l
   LEFT JOIN "LiteLLM_SessionBranches" origin ON origin.branch_id=coalesce(l.snapshot_branch_id,l.branch_id)
      AND origin.session_key=l.session_group_key
   LEFT JOIN "LiteLLM_SessionBranches" parent ON parent.branch_id=origin.parent_branch_id AND parent.scope_id=origin.scope_id
     AND parent.session_key=l.session_group_key
 ) f`;
}
