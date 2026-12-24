import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import { sessionFacts } from "./SessionFactsRepository";
import { sessionHealthCtes } from "./SessionHealthQuery";

type Pending = { session_key: string; revision: string; live: boolean; weight: string };

/**
 * 增量刷新变更过的会话。相同会话的注册、结算、分支改挂在队列中合并。
 * 读取期间不锁队列；发布时只消费版本未变的键，避免旧结果覆盖新的可见性或费用。
 * @param db - 日志库
 * @param limit - 每批最多处理的会话数
 */
export async function refreshSessionCatalog(db: DrizzleDb, limit = 256) {
	const entries = (
		await db.execute<Pending>(sql`
 SELECT q.session_key,q.revision::text,q.live,coalesce(s.request_count,0)::text AS weight
 FROM (SELECT session_key,revision,live,queued_at FROM "LiteLLM_SessionRefresh"
 ORDER BY live DESC,queued_at,session_key LIMIT ${limit}) q
 LEFT JOIN "LiteLLM_Sessions" s ON s.session_key=q.session_key
 ORDER BY q.live DESC,q.queued_at,q.session_key`)
	).rows;
	if (!entries.length) {
		return { completed: 0, live: false, more: false };
	}
	let rows = 0;
	const batch: Pending[] = [];
	for (const entry of entries) {
		const weight = Number(entry.weight);
		if (batch.length && rows + weight > 2500) {
			break;
		}
		rows += weight;
		batch.push(entry);
	}
	const keys = batch.map((e) => e.session_key);
	const versions = batch.map((e) => e.revision);
	const source = sessionFacts(sql`session_group_key=ANY(${sql.param(keys)}::text[])`);
	// 同一会话若全部属于同一用户或团队，直接共享本次聚合结果。混合归属才重复计算窗口。
	const out = await db.transaction(async (tx) => {
		// 各键请求量差异大，批量 ANY 的估算容易触发比本次聚合更慢的即时编译。只约束这个后台事务。
		await tx.execute(sql`SET LOCAL jit=off`);
		return tx.execute<{ completed: number }>(sql`
 WITH raw AS MATERIALIZED (${source}),
 ownership AS MATERIALIZED (
 SELECT session_key,
 CASE WHEN count(owner_user)=count(*) AND min(owner_user)=max(owner_user) THEN nullif(min(owner_user),'') END one_user,
 CASE WHEN count(team_id)=count(*) AND min(team_id)=max(team_id) THEN nullif(min(team_id),'') END one_team
 FROM raw GROUP BY session_key
 ),
 facts AS MATERIALIZED (
 SELECT f.session_key,v.audience,f.request_id,f.started,f.ended,f.model,f.client,f.call_type,f.scope_id,
 f.branch_id,f.snapshot_branch_id,f.session_kind,f.session_checkpoint,f.status,f.prompt_tokens,f.completion_tokens,
 f.cache_read_input_tokens,f.cache_creation_input_tokens,f.total_tokens,f.spend,f.base_depth,f.parent_branch_id,
 f.first_in_branch,f.has_valid_input,f.session_declared,f.request_depth,f.error_code,f.owner_user,f.team_id,f.key_alias
 FROM raw f JOIN ownership o USING(session_key)
 CROSS JOIN LATERAL (VALUES ('all'),
 (CASE WHEN o.one_team IS NULL THEN 't:'||nullif(f.team_id,'') END),
 (CASE WHEN o.one_user IS NULL THEN 'u:'||nullif(f.owner_user,'') END)) v(audience)
 WHERE v.audience IS NOT NULL
 ),${sessionHealthCtes()},
 grouped AS MATERIALIZED (
 SELECT session_key,audience,min(started) first_seen,max(ended) last_seen,
 (array_agg(request_id ORDER BY started,request_id))[1] first_id,
 (array_agg(request_id ORDER BY ended DESC,request_id DESC))[1] last_id,
 count(*) AS n, count(DISTINCT branch_id)::int branches,
 count(*) FILTER(WHERE session_kind IN ('summary','compact','source') AND status='success')::int compressions,
 sum(total_tokens)::bigint tokens, sum(spend) cost,
 array_agg(DISTINCT client ORDER BY client) AS clients,
 array_remove(array_agg(DISTINCT nullif(model,'') ORDER BY nullif(model,'')),NULL) AS models,
 array_remove(array_agg(DISTINCT nullif(owner_user,'')),NULL) AS owners,
 array_remove(array_agg(DISTINCT nullif(key_alias,'')),NULL) AS aliases,
 array_remove(ARRAY[CASE WHEN bool_or(split) THEN 'split' END,CASE WHEN bool_or("merge") THEN 'merge' END,
  CASE WHEN bool_or(unlinked) THEN 'unlinked' END,CASE WHEN bool_or(compression) THEN 'compression' END,
  CASE WHEN bool_or(consumption) THEN 'consumption' END],NULL) AS health,
 bool_or(started<timestamp '2026-12-24 02:52:12' AND branch_id IS NULL) AS legacy
 FROM signals GROUP BY session_key,audience
 ), consumed AS (
 DELETE FROM "LiteLLM_SessionRefresh" q USING unnest(${sql.param(keys)}::text[],${sql.param(versions)}::bigint[]) AS wanted(k,version)
 WHERE q.session_key=wanted.k AND q.revision=wanted.version AND (SELECT count(*) FROM grouped)>=0
 RETURNING q.session_key
 ), published AS (
 INSERT INTO "LiteLLM_SessionCatalog" (session_key,audience,first_seen,last_seen,first_request_id,last_request_id,
 request_count,branch_count,compression_count,total_tokens,spend,clients,models,owners,aliases,health,legacy)
 SELECT g.session_key,v.audience,g.first_seen,g.last_seen,g.first_id,g.last_id,g.n,g.branches,g.compressions,g.tokens,
 g.cost,g.clients,g.models,g.owners,g.aliases,g.health,g.legacy
 FROM grouped g JOIN consumed USING(session_key) JOIN ownership o USING(session_key)
 CROSS JOIN LATERAL (VALUES(g.audience),(CASE WHEN g.audience='all' THEN 'u:'||o.one_user END),
  (CASE WHEN g.audience='all' THEN 't:'||o.one_team END)) v(audience)
 WHERE v.audience IS NOT NULL
 ON CONFLICT(session_key,audience) DO UPDATE SET
 first_seen=excluded.first_seen,last_seen=excluded.last_seen,first_request_id=excluded.first_request_id,
 last_request_id=excluded.last_request_id,request_count=excluded.request_count,branch_count=excluded.branch_count,
 compression_count=excluded.compression_count,total_tokens=excluded.total_tokens,spend=excluded.spend,
 clients=excluded.clients,models=excluded.models,owners=excluded.owners,aliases=excluded.aliases,
 health=excluded.health,legacy=excluded.legacy
 )
 SELECT count(*)::int AS completed FROM consumed`);
	});
	return {
		completed: Number(out.rows[0]?.completed ?? 0),
		live: batch.some((e) => e.live),
		more: entries.length === limit || batch.length < entries.length,
	};
}
