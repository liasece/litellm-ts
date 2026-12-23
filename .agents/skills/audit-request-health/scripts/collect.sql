-- 请求健康巡检采集（只读）。由 collect.sh 调用：
--   psql -v since=<UTC ISO> -v until=<UTC ISO> -f collect.sql
--
-- 窗口口径：endTime ∈ (since, until]。用 endTime 而不是 startTime 作水位，晚结算的请求
-- 不会漏；再用 startTime >= since - 3h 限定索引扫描范围（3 小时覆盖当前最长请求超时
-- 1800s 与结算延迟）。窗口超过 7 天会自动钳制到 7 天并置 window.truncated，避免一次
-- 拉取过多历史；缺口由调用方记录在台账里。
--
-- 输出：stdout 一个 JSON 文档。字段说明见 references/ledger.md。

SET TIME ZONE 'UTC';

WITH params AS (
  SELECT greatest(:'since'::timestamptz, :'until'::timestamptz - interval '7 days') AS since_ts,
         :'until'::timestamptz AS until_ts,
         :'since'::timestamptz AS requested_since_ts
),
win AS (
  SELECT s.request_id, s."startTime" AS started_at, s."endTime" AS ended_at,
         s.status, s.error_code, s.model_group, s.resolved_model_group, s.upstream_model,
         s.metadata, s.response
  FROM "LiteLLM_SpendLogs" s CROSS JOIN params p
  WHERE s."startTime" >= p.since_ts - interval '3 hours'
    AND s."endTime" > p.since_ts
    AND s."endTime" <= p.until_ts
),
totals AS (
  SELECT count(*) AS requests,
         count(*) FILTER (WHERE status = 'success') AS success,
         count(*) FILTER (WHERE status = 'failure') AS failure,
         count(*) FILTER (WHERE status = 'aborted') AS aborted,
         count(*) FILTER (WHERE status NOT IN ('success', 'failure', 'aborted') OR status IS NULL) AS other
  FROM win
),
-- 本窗口出现过的上游错误（可能已被 fallback 吸收）。数字与 UUID 归一化后再分组，
-- 避免带随机 id / 时间的报错被拆成一堆签名。
ue AS (
  SELECT w.request_id, w.status, w.model_group, w.resolved_model_group, w.started_at,
         e->>'type' AS error_type,
         NULLIF(e->>'status_code', '') AS status_code,
         COALESCE(e->>'message', '') AS message,
         e->>'url' AS url
  FROM win w
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(w.metadata->'upstream_errors') = 'array'
         THEN w.metadata->'upstream_errors' ELSE '[]'::jsonb END) e
),
ue_sig AS (
  SELECT model_group, error_type, status_code,
         left(regexp_replace(regexp_replace(regexp_replace(message,
              '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '<uuid>', 'gi'),
              '\y[0-9a-f]{32,}\y', '<hex>', 'gi'),
              '\y[0-9]+\y', '<n>', 'g'), 300) AS message,
         count(*) AS occurrences,
         -- 同一次上游尝试可能被订阅桥与直连各记一条，按 request_id 去重得到受影响请求数。
         count(DISTINCT request_id) AS requests,
         count(*) FILTER (WHERE status = 'success') AS recovered,
         count(*) FILTER (WHERE status = 'failure') AS failed,
         count(*) FILTER (WHERE status = 'aborted') AS aborted,
         to_char(min(started_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_seen,
         to_char(max(started_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen,
         (array_agg(DISTINCT url) FILTER (WHERE url IS NOT NULL))[1:3] AS urls,
         (array_agg(request_id ORDER BY started_at DESC))[1:3] AS sample_request_ids
  FROM ue
  GROUP BY 1, 2, 3, 4
),
-- 最终失败：response.error 是流内失败与直接报错的共同落点；error_code 列可能为空。
failure_sig AS (
  SELECT COALESCE(NULLIF(error_code, ''), response->'error'->>'code', 'unknown') AS error_code,
         left(regexp_replace(regexp_replace(regexp_replace(COALESCE(response->'error'->>'message', ''),
              '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '<uuid>', 'gi'),
              '\y[0-9a-f]{32,}\y', '<hex>', 'gi'),
              '\y[0-9]+\y', '<n>', 'g'), 300) AS message,
         model_group, resolved_model_group,
         count(*) AS occurrences,
         to_char(min(started_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_seen,
         to_char(max(started_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen,
         (array_agg(request_id ORDER BY started_at DESC))[1:3] AS sample_request_ids
  FROM win
  WHERE status = 'failure'
  GROUP BY 1, 2, 3, 4
),
tr AS (
  SELECT w.request_id, w.status, w.model_group, w.started_at,
         t->>'from_model' AS from_model,
         t->>'to_model' AS to_model,
         t->>'routing_type' AS routing_type,
         t->>'reason' AS reason,
         t->>'attempted_deployment' AS attempted_deployment,
         t->'error_information' AS error_information
  FROM win w
  CROSS JOIN LATERAL jsonb_array_elements(
    CASE WHEN jsonb_typeof(w.metadata->'routing_trace') = 'array'
         THEN w.metadata->'routing_trace' ELSE '[]'::jsonb END) t
),
-- routing_trace 里的错误是 fallback 链路自己的错误：无可用部署、网关限流、
-- 连接失败等。它们不一定会进 metadata.upstream_errors（后者只记上游响应），
-- 但同样要进入巡检，否则「回退成功」会把回退过程中的失败全部藏掉。
rt_err AS (
  SELECT request_id, status, model_group, started_at, reason,
         error_information->>'error_type' AS error_type,
         error_information->>'error_code' AS error_code,
         COALESCE(error_information->>'error_message', '') AS message,
         attempted_deployment
  FROM tr
  WHERE error_information IS NOT NULL
),
rt_sig AS (
  SELECT model_group, reason, error_type, error_code,
         count(*) AS occurrences,
         count(DISTINCT request_id) AS requests,
         count(*) FILTER (WHERE status = 'success') AS recovered,
         count(*) FILTER (WHERE status = 'failure') AS failed,
         count(*) FILTER (WHERE status = 'aborted') AS aborted,
         to_char(min(started_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS first_seen,
         to_char(max(started_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen,
         (array_agg(DISTINCT attempted_deployment) FILTER (WHERE attempted_deployment IS NOT NULL))[1:4] AS attempted_deployments,
         -- 回退链错误按 reason/type/code/模型组 聚合，消息只取最近一条样本；
         -- 冷却原因、上游报文等细节会随时间变化，不能当分组键。
         (array_agg(left(regexp_replace(regexp_replace(regexp_replace(message,
              '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', '<uuid>', 'gi'),
              '\y[0-9a-f]{32,}\y', '<hex>', 'gi'),
              '\y[0-9]+\y', '<n>', 'g'), 300)
            ORDER BY started_at DESC) FILTER (WHERE message <> ''))[1] AS sample_message,
         (array_agg(request_id ORDER BY started_at DESC))[1:3] AS sample_request_ids
  FROM rt_err
  GROUP BY 1, 2, 3, 4
),
fb AS (
  SELECT from_model, to_model, routing_type, reason, attempted_deployment,
         count(*) AS occurrences,
         count(DISTINCT request_id) AS requests,
         count(*) FILTER (WHERE status = 'failure') AS failed,
         to_char(max(started_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS last_seen
  FROM tr
  GROUP BY 1, 2, 3, 4, 5
),
grp AS (
  SELECT model_group,
         count(*) AS requests,
         count(*) FILTER (WHERE status = 'success') AS success,
         count(*) FILTER (WHERE status = 'failure') AS failure,
         count(*) FILTER (WHERE status = 'aborted') AS aborted
  FROM win
  GROUP BY 1
),
grp_fb AS (
  SELECT w.model_group, count(DISTINCT w.request_id) AS fallback_requests
  FROM win w
  WHERE EXISTS (SELECT 1 FROM tr WHERE tr.request_id = w.request_id)
  GROUP BY 1
)
SELECT jsonb_pretty(jsonb_build_object(
  'schemaVersion', 1,
  'generatedAt', to_char(now(), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  'window', jsonb_build_object(
    'since', to_char((SELECT since_ts AT TIME ZONE 'UTC' FROM params), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'until', to_char((SELECT until_ts AT TIME ZONE 'UTC' FROM params), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'requestedSince', to_char((SELECT requested_since_ts AT TIME ZONE 'UTC' FROM params), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'truncated', (SELECT requested_since_ts < since_ts FROM params),
    'maxEndTime', (SELECT to_char(max(ended_at), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM win),
    'rows', (SELECT count(*) FROM win)
  ),
  'totals', (SELECT to_jsonb(t) FROM totals t),
  'perGroup', (SELECT coalesce(jsonb_agg(to_jsonb(g) ORDER BY g.requests DESC), '[]'::jsonb)
               FROM (SELECT grp.*, coalesce(gf.fallback_requests, 0) AS fallback_requests
                     FROM grp LEFT JOIN grp_fb gf USING (model_group)) g),
  'upstreamErrors', (SELECT coalesce(jsonb_agg(to_jsonb(s) ORDER BY s.occurrences DESC), '[]'::jsonb)
                     FROM (SELECT * FROM ue_sig ORDER BY occurrences DESC, last_seen DESC LIMIT 60) s),
  'routingErrors', (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY r.requests DESC), '[]'::jsonb)
                    FROM (SELECT * FROM rt_sig ORDER BY requests DESC, last_seen DESC LIMIT 60) r),
  'failures', (SELECT coalesce(jsonb_agg(to_jsonb(f) ORDER BY f.occurrences DESC), '[]'::jsonb)
               FROM (SELECT * FROM failure_sig ORDER BY occurrences DESC, last_seen DESC LIMIT 40) f),
  'fallbacks', jsonb_build_object(
    'requests', (SELECT count(DISTINCT request_id) FROM tr),
    'pairs', (SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY p.occurrences DESC), '[]'::jsonb)
              FROM (SELECT * FROM fb ORDER BY occurrences DESC, last_seen DESC LIMIT 40) p))
));
