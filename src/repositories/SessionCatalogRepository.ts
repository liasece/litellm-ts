import { sql, and, or, type SQL } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import type { parseCatalogFilters } from "../spend/sessionCatalogFilters";
import type { resolveSpendReadScope } from "../spend/spendVisibility";
import { activeSessionKey } from "./SessionFactsRepository";

type CatalogFilter = ReturnType<typeof parseCatalogFilters>;
type Scope = Awaited<ReturnType<typeof resolveSpendReadScope>>;
type CatalogRow = Record<string, unknown> & { session_key: string; last_seen: Date | string; preview: string | null; sort_value?: string };
type Options = { models: string[]; aliases: string[]; users: string[] };

const duration = sql`greatest(extract(epoch from last_seen-first_seen),0)`;

function column(f: CatalogFilter) {
	return f.sort === "duration" ? duration : sql.identifier(f.sort);
}

function filterClause(f: CatalogFilter) {
	const filters: SQL[] = [];
	if (f.cursor) {
		const value =
			f.sort === "last_seen"
				? sql`${f.cursor.value}::timestamp`
				: f.sort === "spend"
					? sql`${f.cursor.value}::float8`
					: sql`${f.cursor.value}::numeric`;
		filters.push(sql`(${column(f)},session_key) ${f.order === "asc" ? sql`>` : sql`<`} (${value},${f.cursor.key})`);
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
	if (f.client.length) {
		filters.push(sql`clients && ${sql.param(f.client)}::text[]`);
	}
	if (f.health.length) {
		const matches = f.health.includes("any")
			? sql`cardinality(health)>0`
			: sql`cardinality(health)>0 AND health && ${sql.param(f.health)}::text[]`;
		filters.push(f.health.includes("healthy") ? sql`(cardinality(health)=0 OR (${matches}))` : matches);
	}
	for (const [field, terms, choices] of [
		[sql`models`, f.model, f.modelExact],
		[sql`owners`, f.user, f.userExact],
		[sql`aliases`, f.alias, f.aliasExact],
	] as const) {
		const match = or(
			choices.length ? sql`${field} && ${sql.param(choices)}::text[]` : undefined,
			terms.length
				? sql`EXISTS (SELECT 1 FROM unnest(${field}) value
				WHERE value ILIKE ANY(${sql.param(terms.map((term) => "%" + term.replace(/[\\%_]/g, "\\$&") + "%"))}::text[]))`
				: undefined,
		);
		if (match) {
			filters.push(match);
		}
	}
	for (const [field, bounds] of [
		[sql`request_count`, f.requests],
		[sql`branch_count`, f.branches],
		[sql`compression_count`, f.compactions],
		[sql`total_tokens`, f.tokens],
		[duration, f.duration],
		[sql`spend`, f.spend],
	] as const) {
		if (bounds.min !== undefined) {
			filters.push(sql`${field}>=${bounds.min}::numeric`);
		}
		if (bounds.max !== undefined) {
			filters.push(sql`${field}<=${bounds.max}::numeric`);
		}
	}
	return and(...filters) ?? sql`true`;
}

function activeRows(scope: Scope) {
	return sql`SELECT ${activeSessionKey()} session_key,request_id,"startTime" started,"user" owner_user,
      coalesce(nullif(model_group,''),model) model,metadata->>'user_api_key_alias' AS key_alias,
      litellm_session_client(call_type,proxy_server_request->>'url',metadata->>'session_group_key',
        left(proxy_server_request#>>'{headers,user-agent}',256)) client
    FROM "LiteLLM_ActiveRequests"
    WHERE status='in_progress' AND expires_at>now() AT TIME ZONE 'UTC' AND ${scope.active}`;
}

/**
 * 只读授权投影和有效的在途行。先对高频重复的维度组合去重，再分别展开，避免三个数组相乘。
 * 在历史分支上做 DISTINCT 才能按各列的统计信息估算组合数。直接 UNION 会按所有会话估算，
 * 导致十几万条记录先在磁盘上排序。在途与历史的交集交给最后的逐字段去重。
 * 迁组或删除可令旧候选立即越权，不能跨请求复用过期结果。
 * @param db - 日志数据库
 * @param scope - 已校验的读取权限
 */
export async function sessionCatalogOptions(db: DrizzleDb, scope: Scope) {
	const result = await db.execute<Options>(sql`
 WITH dimensions AS MATERIALIZED (
   SELECT DISTINCT models, aliases, owners FROM "LiteLLM_SessionCatalog" WHERE audience=${scope.audience}
   UNION ALL
   SELECT ARRAY[model], ARRAY[key_alias], ARRAY[owner_user] FROM (${activeRows(scope)}) live
   WHERE left(session_key,2) IN ('s:','c:')
 )
 SELECT ARRAY(SELECT DISTINCT v FROM dimensions,unnest(models) v WHERE v<>'' ORDER BY v) AS models,
   ARRAY(SELECT DISTINCT v FROM dimensions,unnest(aliases) v WHERE v<>'' ORDER BY v) AS aliases,
   ARRAY(SELECT DISTINCT v FROM dimensions,unnest(owners) v WHERE v<>'' ORDER BY v) AS users`);
	return result.rows[0] ?? { models: [], aliases: [], users: [] };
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
	const direction = f.order === "asc" ? sql`ASC` : sql`DESC`;
	const order = sql`${column(f)} ${direction},session_key ${direction}`;
	const status = f.status.length === 1 ? f.status[0] : undefined;
	const max = f.limit + 1;
	const result = await db.execute<CatalogRow>(sql`
 WITH running AS MATERIALIZED (
   SELECT session_key,min(started) first_seen,max(started) last_seen,count(*) active_count,
     (array_agg(request_id ORDER BY started DESC,request_id DESC))[1] last_request_id,
     array_agg(DISTINCT client) clients,array_remove(array_agg(DISTINCT nullif(model,'')),NULL) models,
     array_remove(array_agg(DISTINCT nullif(owner_user,'')),NULL) owners,
     array_remove(array_agg(DISTINCT nullif(key_alias,'')),NULL) aliases
   FROM (${activeRows(scope)}) live
   WHERE left(session_key,2) IN ('s:','c:') GROUP BY session_key
 ), historic AS (
 SELECT session_key,first_seen,last_seen,first_request_id,last_request_id,request_count,branch_count,
   compression_count,total_tokens,spend,clients,models,owners,aliases,health,legacy,0::bigint active_count
 FROM "LiteLLM_SessionCatalog"
 WHERE audience=${scope.audience} AND ${status === "active" ? sql`false` : sql`true`}
 AND session_key<>ALL(ARRAY(SELECT session_key FROM running)) AND ${filter}
 ORDER BY ${order} LIMIT ${max}
 ), combined AS (
 SELECT a.session_key,least(a.first_seen,c.first_seen) first_seen,greatest(a.last_seen,c.last_seen) last_seen,c.first_request_id,
 CASE WHEN c.last_seen>a.last_seen THEN c.last_request_id ELSE a.last_request_id END last_request_id,
 coalesce(c.request_count,0)+a.active_count request_count,coalesce(c.branch_count,0) branch_count,
 coalesce(c.compression_count,0) compression_count,coalesce(c.total_tokens,0) total_tokens,coalesce(c.spend,0) spend,
 ARRAY(SELECT DISTINCT v FROM unnest(c.clients||a.clients) v ORDER BY v) clients,
 ARRAY(SELECT DISTINCT v FROM unnest(c.models||a.models) v ORDER BY v) models,
 ARRAY(SELECT DISTINCT v FROM unnest(c.owners||a.owners) v ORDER BY v) owners,
 ARRAY(SELECT DISTINCT v FROM unnest(c.aliases||a.aliases) v ORDER BY v) aliases,
 coalesce(c.health,'{}') health,coalesce(c.legacy,false) legacy,a.active_count
 FROM running a LEFT JOIN "LiteLLM_SessionCatalog" c ON c.session_key=a.session_key AND c.audience=${scope.audience}
 ), candidates AS (
 SELECT * FROM historic UNION ALL
 SELECT session_key,first_seen,last_seen,first_request_id,last_request_id,request_count,branch_count,
 compression_count,total_tokens,spend,clients,models,owners,aliases,health,legacy,active_count
 FROM combined WHERE ${status === "idle" ? sql`false` : sql`true`} AND ${filter}
 ), page AS MATERIALIZED (
 SELECT * FROM candidates ORDER BY ${order} LIMIT ${max}
 )
 SELECT page.*,${column(f)}::text AS sort_value,question.preview FROM page LEFT JOIN LATERAL (${firstQuestion(scope.settled)}) question ON true
 ORDER BY ${order}`);
	const pending = await db.execute<{ pending: boolean }>(
		sql`SELECT EXISTS(SELECT 1 FROM "LiteLLM_SessionRefresh" WHERE NOT live) pending`,
	);
	return { rows: result.rows, indexing: pending.rows[0]?.pending === true };
}
