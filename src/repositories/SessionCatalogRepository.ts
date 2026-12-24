import { sql, and, type SQL } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import type { parseCatalogFilters } from "../spend/sessionCatalogFilters";
import type { resolveSpendReadScope } from "../spend/spendVisibility";
import { activeSessionKey } from "./SessionFactsRepository";

type CatalogFilter = ReturnType<typeof parseCatalogFilters>;
type Scope = Awaited<ReturnType<typeof resolveSpendReadScope>>;
type CatalogRow = Record<string, unknown> & { session_key: string; last_seen: Date | string; preview: string | null };

function filterClause(f: CatalogFilter) {
	const filters: SQL[] = [];
	if (f.cursor) {
		filters.push(sql`(last_seen,session_key)<(${f.cursor.startTime.toISOString()}::timestamp,${f.cursor.requestId})`);
	}
	if (f.start) {
		filters.push(sql`last_seen>=${f.start.toISOString()}::timestamp`);
	}
	if (f.end) {
		filters.push(sql`last_seen<=${f.end.toISOString()}::timestamp`);
	}
	if (f.q) {
		filters.push(sql`strpos(lower(session_key),lower(${f.q}))>0`);
	}
	if (f.client) {
		filters.push(sql`${f.client}=ANY(clients)`);
	}
	if (f.health) {
		filters.push(sql`cardinality(health)>0`);
		if (f.health !== "any") {
			filters.push(sql`${f.health}=ANY(health)`);
		}
	}
	if (f.model) {
		filters.push(sql`strpos(lower(array_to_string(models,chr(31))),lower(${f.model}))>0`);
	}
	if (f.user) {
		filters.push(sql`strpos(lower(array_to_string(owners,chr(31))),lower(${f.user}))>0`);
	}
	if (f.alias) {
		filters.push(sql`strpos(lower(array_to_string(aliases,chr(31))),lower(${f.alias}))>0`);
	}
	for (const [column, bounds] of [
		[sql`request_count`, f.requests],
		[sql`branch_count`, f.branches],
		[sql`spend`, f.spend],
	] as const) {
		if (bounds.min !== undefined) {
			filters.push(sql`${column}>=${bounds.min}::numeric`);
		}
		if (bounds.max !== undefined) {
			filters.push(sql`${column}<=${bounds.max}::numeric`);
		}
	}
	return and(...filters) ?? sql`true`;
}

// 先定页再取首问。只对本页每行的第一条可见流水查看前几个位置；工具结果、图片、
// 系统提示及整份代理快照不会随会话列表返回，也不将正文复制进汇总表。
function firstQuestion(visibility: SQL) {
	return sql`SELECT left(coalesce(
   CASE WHEN jsonb_typeof(m->'content')='string' THEN m->>'content' END,
   CASE WHEN m#>>'{content,0,type}' IN ('text','input_text') THEN m#>>'{content,0,text}' END,
   m#>>'{parts,0,text}'),320) AS preview
 FROM (SELECT messages FROM "LiteLLM_SpendLogs" WHERE request_id=page.first_request_id
   AND session_group_key=page.session_key AND ${visibility}) origin
 CROSS JOIN generate_series(0,5) pos(i)
 LEFT JOIN "LiteLLM_SpendLogBlocks" x ON x.block_id=origin.messages->'_litellm_ref_messages'->>i
 CROSS JOIN LATERAL (SELECT coalesce(x.payload,
   CASE WHEN jsonb_typeof(origin.messages)='string' AND i=0 THEN jsonb_build_object('role','user','content',origin.messages)
        ELSE origin.messages->i END) m) item
 WHERE m->>'role'='user' AND (jsonb_typeof(m->'content')='string' OR
    m#>>'{content,0,type}' IN ('text','input_text') OR m#>>'{parts,0,text}' IS NOT NULL)
 ORDER BY i LIMIT 1`;
}

/**
 * 已结算和进行中分别取前一页，再合并有界候选。避免把整份历史与在途表做外连接，
 * 同时确保在途用户不能令其他团队的同名会话变成「进行中」。
 * @param db - 日志数据库
 * @param scope - 同一访问决策生成的三种读取条件
 * @param f - 已校验的过滤和分页参数
 */
export async function listSessionCatalog(db: DrizzleDb, scope: Scope, f: CatalogFilter) {
	const filter = filterClause(f);
	const max = f.limit + 1;
	const result = await db.execute<CatalogRow>(sql`
 WITH running AS MATERIALIZED (
   SELECT session_key,min(started) first_seen,max(started) last_seen,count(*) active_count,
     (array_agg(request_id ORDER BY started DESC,request_id DESC))[1] last_request_id,
     array_agg(DISTINCT client) clients,array_remove(array_agg(DISTINCT nullif(model,'')),NULL) models,
     array_remove(array_agg(DISTINCT nullif(owner_user,'')),NULL) owners,
     array_remove(array_agg(DISTINCT nullif(key_alias,'')),NULL) aliases
   FROM (SELECT ${activeSessionKey()} session_key,request_id,"startTime" started,"user" owner_user,
      coalesce(nullif(model_group,''),model) model,metadata->>'user_api_key_alias' AS key_alias,
      litellm_session_client(call_type,proxy_server_request->>'url',metadata->>'session_group_key',
        left(proxy_server_request#>>'{headers,user-agent}',256)) client
    FROM "LiteLLM_ActiveRequests"
    WHERE status='in_progress' AND expires_at>now() AT TIME ZONE 'UTC' AND ${scope.active}) live
   WHERE left(session_key,2) IN ('s:','c:') GROUP BY session_key
 ), historic AS (
 SELECT session_key,first_seen,last_seen,first_request_id,last_request_id,request_count,branch_count,
   compression_count,total_tokens,spend,clients,models,health,legacy,0::bigint active_count
 FROM "LiteLLM_SessionCatalog"
 WHERE audience=${scope.audience} AND ${f.status === "active" ? sql`false` : sql`true`}
 AND session_key<>ALL(ARRAY(SELECT session_key FROM running)) AND ${filter}
 ORDER BY last_seen DESC,session_key DESC LIMIT ${max}
 ), combined AS (
 SELECT a.session_key,least(a.first_seen,c.first_seen) first_seen,greatest(a.last_seen,c.last_seen) last_seen,c.first_request_id,
 CASE WHEN c.last_seen>a.last_seen THEN c.last_request_id ELSE a.last_request_id END last_request_id,
 coalesce(c.request_count,0)+a.active_count request_count,coalesce(c.branch_count,0) branch_count,
 coalesce(c.compression_count,0) compression_count,coalesce(c.total_tokens,0) total_tokens,coalesce(c.spend,0) spend,
 ARRAY(SELECT DISTINCT v FROM unnest(c.clients||a.clients) v ORDER BY v) clients,
 ARRAY(SELECT DISTINCT v FROM unnest(c.models||a.models) v ORDER BY v) models,
 coalesce(c.health,'{}') health,coalesce(c.legacy,false) legacy,a.active_count,c.owners||a.owners owners,c.aliases||a.aliases aliases
 FROM running a LEFT JOIN "LiteLLM_SessionCatalog" c ON c.session_key=a.session_key AND c.audience=${scope.audience}
 ), candidates AS (
 SELECT * FROM historic UNION ALL
 SELECT session_key,first_seen,last_seen,first_request_id,last_request_id,request_count,branch_count,
 compression_count,total_tokens,spend,clients,models,health,legacy,active_count
 FROM combined WHERE ${f.status === "idle" ? sql`false` : sql`true`} AND ${filter}
 ), page AS MATERIALIZED (
 SELECT * FROM candidates ORDER BY last_seen DESC,session_key DESC LIMIT ${max}
 )
 SELECT page.*,question.preview FROM page LEFT JOIN LATERAL (${firstQuestion(scope.settled)}) question ON true
 ORDER BY page.last_seen DESC,page.session_key DESC`);
	const pending = await db.execute<{ pending: boolean }>(
		sql`SELECT EXISTS(SELECT 1 FROM "LiteLLM_SessionRefresh" WHERE NOT live) pending`,
	);
	return { rows: result.rows, indexing: pending.rows[0]?.pending === true };
}
