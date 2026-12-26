import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Pool } from "pg";
import { liteLLM_SpendLogs } from "../db/schema/spendLogs";
import { streamRequestedSql } from "../spend/spendLogProjections";
import type { DrizzleDb } from "../core/db/Database";
import { webUiSupportRepositoryFor } from "./WebUiSupportRepository";
import { spendAggregationRepositoryFor } from "./SpendAggregationRepository";
import { spendReportingRepositoryFor } from "./SpendReportingRepository";

const describeWithPostgres = process.env.TEST_DATABASE_URL ? describe : describe.skip;

describeWithPostgres("Dashboard PostgreSQL 统计与分页", () => {
	const pool = new Pool({
		connectionString: process.env.TEST_DATABASE_URL,
		options: "-c default_transaction_read_only=on",
		connectionTimeoutMillis: 5000,
		statement_timeout: 10000,
	});
	afterAll(() => pool.end());

	// 只在本条语句中用合成行覆盖同名表，执行仓储生成的真实查询，不建表也不读取现有流水。
	function fixture(source: SQL) {
		return {
			execute(query: SQL) {
				const statement = new PgDialect().sqlToQuery(sql`WITH ${source} SELECT * FROM (${query}) result`);
				return pool.query(statement.sql, statement.params);
			},
		} as unknown as DrizzleDb;
	}

	it("日志区分没有正文、未请求流式和已请求流式，保留历史字符串形式", async () => {
		const db = fixture(sql`
			"LiteLLM_SpendLogs"(id,proxy_server_request) AS (VALUES (1,NULL::jsonb),(2,'{"body":null}'),
				(3,'{"body":{}}'),(4,'{"body":{"stream":false}}'),(5,'{"body":{"stream":true}}'),(6,'{"body":{"stream":"true"}}'))`);
		const result = await db.execute(sql`SELECT ${streamRequestedSql(liteLLM_SpendLogs.proxy_server_request)} AS stream
			FROM "LiteLLM_SpendLogs" ORDER BY id`);
		expect(result.rows.map((row) => row.stream)).toEqual([null, null, false, false, true, true]);
	});

	it("同一时刻跨表分页以请求 ID 定序，重复键优先已结算行，越界页仍返回可见总数", async () => {
		const db = fixture(sql`
			"LiteLLM_SpendLogs"(request_id,"startTime",team_id) AS (VALUES
				('a',1,'visible'),('b',1,'visible'),('d',1,'visible'),('z',4,'hidden')),
			"LiteLLM_ActiveRequests"(request_id,"startTime",team_id) AS (VALUES
				('b',1,'visible'),('c',1,'visible'),('x',3,'hidden'))`);
		const repository = spendReportingRepositoryFor(db);
		const visible = sql`team_id=${"visible"}`;
		const page = (offset: number) => repository.selectMixedUiPageRowKeys(visible, visible, "desc", 2, offset);
		expect((await page(0)).keys).toEqual([
			{ request_id: "d", source: "spend" },
			{ request_id: "c", source: "active" },
		]);
		expect((await page(2)).keys).toEqual([
			{ request_id: "b", source: "spend" },
			{ request_id: "a", source: "spend" },
		]);
		expect(await page(4)).toEqual({ completed: 3, active: 2, keys: [] });
	});

	it("夏令时回拨日保留两个重复小时，合并上游账号的密钥版本且排除其他用户和次日请求", async () => {
		const db = fixture(sql`
			"LiteLLM_UpstreamKeyAccount"(key_hash,account_kind,account_id) AS (VALUES
				('a','subscription','shared'),('b','subscription','shared')),
			"LiteLLM_SpendLogs" AS (
				SELECT stamp::timestamp AS "startTime", owner AS "user", version AS upstream_key_hash,
					'caller' AS api_key, 'model' AS upstream_model, '{}'::jsonb AS proxy_server_request, '' AS model,
					'' AS model_group, '' AS resolved_model_group, '' AS custom_llm_provider, '' AS mcp_namespaced_tool_name,
					1 AS prompt_tokens, 2 AS completion_tokens, 0 AS cache_read_input_tokens, 0 AS cache_creation_input_tokens,
					0.25 AS spend, 'success' AS status
				FROM (VALUES ('2026-11-01 05:30','visible','a'), ('2026-11-01 06:30','visible','b'),
					('2026-11-02 04:59','visible','b'), ('2026-11-02 05:00','visible','a'),
					('2026-11-01 10:00','hidden','a')) events(stamp,owner,version)
			)`);
		const result = await webUiSupportRepositoryFor(db).listLocalDailyActivityRows(
			"user_id",
			{
				startDate: "2026-11-01",
				endDate: "2026-11-01",
				endExclusive: false,
				entityIds: [],
				excludeEntityIds: [],
				apiKeys: [],
				authScope: { entityId: "visible" },
			},
			{ timezone: { name: "America/New_York", offsetMinutes: null }, includeEndpoint: false, includeUpstreamAccount: true },
		);
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({ date: "2026-11-01", upstream_account_id: "shared", spend: 0.75 });
		expect(Number(result[0]!.api_requests)).toBe(3);
		expect(result[0]!.upstream_key_hashes).toEqual(expect.arrayContaining(["a", "b"]));
	});

	it("不合格的生成窗口只计调用数，不混入速度、首字延迟和各自分位数", async () => {
		const db = fixture(sql`
			"LiteLLM_SpendLogs" AS (
				SELECT timestamp '2026-11-01 18:00' AS "startTime",
					timestamp '2026-11-01 18:00' + first_token AS "completionStartTime",
					timestamp '2026-11-01 18:00' + duration AS "endTime",
					tokens AS completion_tokens, 'model'::text AS upstream_model,
					'{}'::jsonb AS proxy_server_request, ''::text AS model, ''::text AS model_group, 'vendor'::text AS custom_llm_provider
				FROM (VALUES (100,interval '1s',interval '3s'),(999,interval '9s',interval '9.1s'),(5,interval '4s',interval '8s')) samples(tokens,first_token,duration)
			)`);
		const result = await spendAggregationRepositoryFor(db).aggregateModelSpeed("2026-11-02", "2026-11-03", "day", "Asia/Shanghai");
		expect(result).toHaveLength(1);
		const row = result[0]!;
		expect(row).toMatchObject({ bucket: "2026-11-01T16:00:00.000Z", calls: 3, requests: 1, output_tokens: 100 });
		expect(Number(row.generation_seconds)).toBe(2);
		expect(Number(row.ttft_seconds)).toBe(1);
		expect(row.tps_quantiles).toEqual(Array(13).fill(50));
		expect(row.ttft_quantiles).toEqual(Array(13).fill(1));
	});
});
