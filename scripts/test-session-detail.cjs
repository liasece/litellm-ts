/**
 * 本地只运行在全新的 PGlite 上。安装方式见 test-session-prefixes.cjs。
 * NODE_PATH=<临时目录>/node_modules node scripts/test-session-detail.cjs
 */
require("ts-node/register/transpile-only");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const assert = require("node:assert/strict");
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const {
  listSessionCatalog,
  sessionCatalogOptions,
} = require("../src/repositories/SessionCatalogRepository");
const {
  parseCatalogFilters,
  encodeCatalogCursor,
} = require("../src/spend/sessionCatalogFilters");
const { resolveSpendReadScope } = require("../src/spend/spendVisibility");
const { encodeSessionPosition } = require("../src/spend/sessionPosition");
const { sql } = require("drizzle-orm");
const {
  loadSessionDetail,
} = require("../src/repositories/SessionDetailRepository");
const {
  refreshSessionCatalog,
} = require("../src/repositories/SessionRollupRepository");
const { sessionFacts } = require("../src/repositories/SessionFactsRepository");
const { sessionHealthCtes } = require("../src/repositories/SessionHealthQuery");
const { sessionHealth } = require("../src/spend/sessionHealth");
const {
  resolveSpendVisibilityClause,
  resolveActiveRequestVisibilityClause,
} = require("../src/spend/spendVisibility");

async function run(pg) {
  const db = drizzle(pg);
  await pg.exec(`SET TIME ZONE 'UTC';
  CREATE TABLE "LiteLLM_SpendLogs"(
	request_id text PRIMARY KEY,session_id text,session_group_key text GENERATED ALWAYS AS ('s:'||session_id) STORED,
	"startTime" timestamp NOT NULL,"endTime" timestamp NOT NULL,
	metadata jsonb, messages jsonb, proxy_server_request jsonb DEFAULT '{}',call_type text DEFAULT 'amessages',
	model text DEFAULT 'test',model_group text DEFAULT '',endpoint text DEFAULT '/v1/messages',
	"user" text, team_id text, organization_id text, end_user text, api_key text DEFAULT 'hidden-key', key_alias text,
	prompt_tokens integer, completion_tokens integer DEFAULT 2,total_tokens integer,spend double precision DEFAULT 0.25,
	cache_read_input_tokens bigint, cache_creation_input_tokens bigint DEFAULT 10,error_code text,status text,
	session_kind text,session_checkpoint text,branch_id text,snapshot_branch_id text
	);
	CREATE TABLE "LiteLLM_ActiveRequests"(request_id text PRIMARY KEY,session_id text,metadata jsonb,"startTime" timestamp,
		status text DEFAULT 'in_progress',expires_at timestamp DEFAULT now()+interval '5 minutes',model text DEFAULT 'test',
		proxy_server_request jsonb DEFAULT '{}',model_group text,call_type text DEFAULT 'amessages',team_id text,"user" text);
	CREATE TABLE "LiteLLM_SessionBranches"(branch_id text PRIMARY KEY,session_key text,scope_id text,base_depth integer,
		head_depth integer,parent_branch_id text, logical_branch_id text,first_request_id text,request_count integer);
	CREATE TABLE "LiteLLM_SpendLogBlocks"(block_id text PRIMARY KEY,payload jsonb);
 CREATE TABLE "LiteLLM_Sessions"(session_key text PRIMARY KEY,created_at timestamptz,request_count bigint DEFAULT 1);
	`);
  await pg.exec(`INSERT INTO "LiteLLM_Sessions" VALUES ('s:legacy',now(),1);
 INSERT INTO "LiteLLM_SpendLogBlocks" VALUES ('block','{"role":"user","content":"early message"}');
 INSERT INTO "LiteLLM_SpendLogs"(request_id,session_id,"startTime","endTime",metadata,"user",messages,total_tokens,key_alias)
 VALUES ('early','legacy','2026-01-01','2026-01-02','{}','alice','{"_litellm_ref_messages":["block"]}',120,'old')`);
  await pg.transaction((tx) =>
    tx.exec(
      readFileSync(
        join(__dirname, "..", "drizzle", "0035_session_catalog.sql"),
        "utf8",
      ),
    ),
  );
  const insert = async (id, time, options = {}) => {
    const {
      branch = "parent",
      kind = "main",
      group = "demo",
      user = "alice",
      model = "test",
      checkpoint = null,
      depth = 20,
      cache = 0,
      prompt = 5000,
      status = "success",
      declared = true,
    } = options;
    await pg.query(
      `INSERT INTO "LiteLLM_SpendLogs"(request_id,session_id,"startTime","endTime",metadata,"user",team_id,
				branch_id,snapshot_branch_id,session_kind,session_checkpoint,model,messages,prompt_tokens,total_tokens,cache_read_input_tokens,status)
		VALUES ($1,$2,timestamp '2026-12-24 03:00:00'+$3*interval '1 second',timestamp '2026-12-24 03:00:01'+$3*interval '1 second',
		    $4::jsonb,$5,$5,$6,$6,$7,$8,$9,$10::jsonb,$11,$11+2,$12,$13)`,
      [
        id,
        group,
        time,
        JSON.stringify(declared ? { session_group_key: "s:" + group } : {}),
        user,
        branch,
        kind,
        checkpoint,
        model,
        JSON.stringify(
          Array(depth).fill({
            role: "user",
            content: "non-public fixture text",
          }),
        ),
        prompt,
        cache,
        status,
      ],
    );
  };
  await pg.exec(`INSERT INTO "LiteLLM_SessionBranches" VALUES
	('parent','s:demo','private',0,20,null,null,'first',3),
	('child','s:demo','private',9,10,'parent',null,'fork',1),
	('hidden','s:demo','other',0,10,null,null,'secret',1);`);
  await insert("first", 1, { cache: 4500 });
  await insert("drop", 2, { cache: 10 });
  await insert("short", 3, { depth: 3 });
  await insert("fork", 4, { branch: "child", depth: 10 });
  await insert("unassigned", 5, { branch: null });
  await insert("secret", 6, { user: "bob", branch: "hidden", prompt: 1000000 });
  await pg.exec(`INSERT INTO "LiteLLM_ActiveRequests"(request_id,session_id,"startTime","user",team_id,metadata) VALUES
	('active','demo','2026-12-24 03:01:00','alice','alice','{"status":"queued"}'),
	('private','demo','2026-12-24 03:01:00','bob','bob','{}');`);
  const user = { user_role: "internal_user", user_id: "alice" };
  const fetch = async (group, options = {}, auth = user, team = undefined) =>
    loadSessionDetail(db, {
      sessionKey: "s:" + group,
      visibility: await resolveSpendVisibilityClause(db, auth, team),
      activeVisibility: resolveActiveRequestVisibilityClause(auth, team),
      before: null,
      limit: 50,
      ...options,
    });
  const list = async (query = {}, auth = user, team) =>
    listSessionCatalog(
      db,
      await resolveSpendReadScope(db, auth, team),
      parseCatalogFilters(query),
    );
  assert.equal((await list()).indexing, true);
  const visible = await fetch("demo");
  assert.deepEqual(
    visible.requests.map((r) => r.request_id),
    ["active", "unassigned", "fork", "short", "drop", "first"],
  );
  assert.equal(visible.requests[0].status, "queued");
  assert.equal(visible.usage.length, 5);
  assert.deepEqual(
    visible.branches.map((b) => [
      b.branch_id,
      b.reason,
      b.spend,
      b.total_tokens,
    ]),
    [
      ["parent", "root", 0.75, 15006],
      ["child", "fork", 0.25, 5002],
    ],
  );
  assert.deepEqual(visible.anomalies.map((e) => e.reason).sort(), [
    "cache_drop",
    "depth_drop",
    "missing_branch",
    "shared_prefix",
  ]);
  assert.ok(visible.usage.some((p) => p.events.includes("fork")));
  assert.ok(
    !/secret|hidden-key|non-public|private|scope_id|session_checkpoint/.test(
      JSON.stringify(visible),
    ),
  );
  const admin = { user_role: "proxy_admin" };
  assert.deepEqual(await fetch("demo", {}, admin, "alice"), visible);
  assert.equal(await fetch("demo", { branchId: "hidden" }), null);
  assert.equal(await fetch("missing"), null);
  const filtered = await fetch("demo", { branchId: "child" });
  assert.deepEqual(
    filtered.requests.map((r) => r.request_id),
    ["fork"],
  );
  assert.deepEqual(filtered.usage, visible.usage);
  assert.deepEqual(filtered.branches, visible.branches);
  assert.deepEqual((await fetch("demo", {}, admin)).requests.length, 8);

  await insert("source", 10, {
    group: "compress",
    kind: "summary",
    checkpoint: "A",
  });
  const issues = async (group) =>
    (await fetch(group)).anomalies.map((r) => r.reason);
  assert.deepEqual(await issues("compress"), []);
  await insert("unrelated", 11, { group: "compress", user: "bob" });
  assert.deepEqual(await issues("compress"), []);
  await insert("next", 12, { group: "compress" });
  assert.deepEqual(await issues("compress"), ["missing_continuation"]);
  await insert("match", 13, {
    group: "compress",
    kind: "continuation",
    checkpoint: "A",
    depth: 1,
  });
  assert.deepEqual(await issues("compress"), []);
  await insert("empty", 14, { group: "compress", branch: null, depth: 0 });
  await insert("old", -6000, { group: "compress", branch: null });
  await insert("implicit", 15, {
    group: "compress",
    branch: null,
    declared: false,
  });
  assert.deepEqual(await issues("compress"), []);
  for (let i = 0; i < 3; i++) {
    await insert("retry-" + i, i, { group: "retry", status: "failure" });
    await insert("repeat-" + i, i, { group: "repeat", prompt: 9000 });
  }
  assert.deepEqual(await issues("retry"), ["failed_retries"]);
  assert.deepEqual(await issues("repeat"), ["repeated_context"]);
  await insert("alice", 0, { group: "mix" });
  await insert("bob", 1, { group: "mix", user: "bob" });
  assert.deepEqual(await issues("mix"), []);
  assert.deepEqual(
    (await fetch("mix", {}, admin)).anomalies.map((r) => r.reason),
    ["scope_change"],
  );

  // 同一批流水同时进入管理员与普通用户投影，验证窗口分区不能跨 audience 或 session_key。
  await refreshSessionCatalog(db);
  const catalog = await pg.query(
    `SELECT session_key,audience,health FROM "LiteLLM_SessionCatalog"`,
  );
  const health = (group, audience) =>
    catalog.rows.find(
      (r) => r.session_key === "s:" + group && r.audience === audience,
    ).health;
  assert.deepEqual(health("mix", "all"), ["merge"]);
  assert.deepEqual(health("mix", "u:alice"), []);
  assert.deepEqual(health("mix", "t:bob"), []);
  assert.deepEqual(
    health("demo", "u:alice").slice().sort(),
    visible.anomalies.map((a) => a.code).sort(),
  );
  assert.deepEqual(health("demo", "u:bob"), []);
  const initial = await list();
  assert.equal(initial.indexing, false);
  const legacy = initial.rows.at(-1);
  assert.equal(legacy.legacy, true);
  assert.deepEqual(legacy.health, []);
  assert.equal(legacy.preview, "early message");
  assert.equal(
    (
      await list({
        key_alias: "old",
        client: "Messages",
        min_spend: "0.25",
        max_requests: "1",
      })
    ).rows.length,
    1,
  );
  assert.equal(
    (await list({ health: "split", min_branches: "2", user: "bob" })).rows
      .length,
    0,
  );
  assert.equal(
    (
      await list({
        health: "split",
        min_branches: "2",
        user: "alice",
        model: "tes",
      })
    ).rows.length,
    1,
  );
  const demo = (await list({ status: "active" })).rows;
  assert.equal(demo.length, 1);
  assert.equal(Number(demo[0].request_count), 6);
  assert.equal(Number(demo[0].spend), 1.25);
  assert.deepEqual(
    (await list({ status: "active" }, admin, "alice")).rows,
    demo,
  );
  assert.equal(
    Number((await list({ status: "active" }, admin)).rows[0].request_count),
    8,
  );
  assert.equal((await list({ status: "idle", q: "demo" })).rows.length, 0);
  const pageKeys = [];
  let cursor;
  do {
    const { rows } = await list({ cursor, limit: "2" });
    for (const r of rows.slice(0, 2)) pageKeys.push(r.session_key);
    cursor =
      rows.length > 2
        ? encodeSessionPosition({
            startTime: new Date(
              require("../src/spend/spendManagementFormatters").toIsoTimestamp(
                rows[1].last_seen,
              ),
            ),
            requestId: rows[1].session_key,
          })
        : null;
  } while (cursor);
  assert.deepEqual(
    pageKeys,
    initial.rows.map((r) => r.session_key),
  );
  // 同一会话中混有别人的历史和在途请求。列表、筛选和候选必须按相同权限裁剪。
  await pg.exec(`UPDATE "LiteLLM_SpendLogs" SET key_alias='settled' WHERE request_id='first';
    UPDATE "LiteLLM_SpendLogs" SET key_alias='other', model='other-model' WHERE request_id='secret';
    UPDATE "LiteLLM_ActiveRequests" SET metadata='{"user_api_key_alias":"live"}',model_group='demo_%' WHERE request_id='active';
    UPDATE "LiteLLM_ActiveRequests" SET metadata='{"user_api_key_alias":"private"}',model='private-model' WHERE request_id='private';
    INSERT INTO "LiteLLM_ActiveRequests"(request_id,session_id,"startTime","user",model,metadata,expires_at)
    VALUES ('expired','demo',now(),'alice','expired-model','{}',now()-interval '5 minutes'),
    ('orphan',NULL,now(),'alice','unlinked-model','{}',now()+interval '5 minutes');`);
  await refreshSessionCatalog(db);
  const options = async (auth = user, team) =>
    sessionCatalogOptions(db, await resolveSpendReadScope(db, auth, team));
  assert.deepEqual(await options(), {
    models: ["demo_%", "test"],
    aliases: ["live", "old", "settled"],
    users: ["alice"],
  });
  assert.deepEqual(await options(admin, "alice"), {
    models: ["demo_%", "test"],
    aliases: ["live", "settled"],
    users: ["alice"],
  });
  assert.deepEqual(await options(admin), {
    models: ["demo_%", "other-model", "private-model", "test"],
    aliases: ["live", "old", "other", "private", "settled"],
    users: ["alice", "bob"],
  });
  assert.deepEqual(await options({}), { models: [], aliases: [], users: [] });
  const multi = await list({
    client: ["Chat", "Messages"],
    status: ["idle", "active"],
    health: ["merge", "split"],
    user_exact: ["alice", "other"],
    model_exact: ["demo_%", "unmatched"],
    key_alias_exact: ["unmatched", "settled"],
    min_duration: "58.9",
    max_duration: "59",
    max_compactions: "0",
    min_tokens: "25010",
    max_tokens: "25010",
  });
  assert.equal(multi.rows.length, 1);
  assert.deepEqual(multi.rows[0].aliases, ["live", "settled"]);
  assert.deepEqual(multi.rows[0].owners, ["alice"]);
  assert.deepEqual(multi.rows[0].models, ["demo_%", "test"]);
  const keys = async (query) =>
    (await list(query)).rows.map((r) => r.session_key).sort();
  assert.deepEqual(
    await keys({ user_exact: "bob", key_alias_exact: "live" }),
    [],
  );
  for (const query of [
    { model_exact: "tes" },
    { user_exact: "ali" },
    { key_alias_exact: "sett" },
  ])
    assert.deepEqual(await keys(query), []);
  assert.deepEqual(
    await keys({
      model: ["%", "_"],
      key_alias: ["unknown", "LI"],
      user: ["unknown", "ALI"],
    }),
    ["s:demo"],
  );
  assert.deepEqual(await keys({ model: ["%", "_"] }), ["s:demo"]);
  assert.deepEqual(await keys({ key_alias_exact: "old", key_alias: "LIVE" }), [
    "s:demo",
    "s:legacy",
  ]);
  assert.deepEqual(await keys({ health: "healthy" }), [
    "s:compress",
    "s:legacy",
    "s:mix",
  ]);
  assert.deepEqual(await keys({ health: ["healthy", "split"] }), [
    "s:compress",
    "s:demo",
    "s:legacy",
    "s:mix",
  ]);
  assert.deepEqual(
    await keys({ health: ["healthy", "any"] }),
    [...pageKeys].sort(),
  );
  assert.deepEqual(await keys({ min_compactions: "1", max_compactions: "1" }), [
    "s:compress",
  ]);
  assert.deepEqual(await keys({ min_duration: "59.1", q: "demo" }), []);
  assert.deepEqual(await keys({ min_tokens: "25011", q: "demo" }), []);
  // 非时间排序也要在合并前后应用相同顺序；并列值跨页时不能重行或漏行。
  for (const sort of [
    "last_seen",
    "request_count",
    "branch_count",
    "compression_count",
    "total_tokens",
    "spend",
    "duration",
  ]) {
    const value = (r) => {
      if (sort === "last_seen") return new Date(r.last_seen).getTime();
      if (sort === "duration")
        return new Date(r.last_seen) - new Date(r.first_seen);
      return Number(r[sort]);
    };
    for (const order of ["asc", "desc"]) {
      const query = { sort, order, limit: "2" };
      const expected = [...initial.rows].sort(
        (a, b) =>
          (order === "asc" ? 1 : -1) *
          (value(a) - value(b) || a.session_key.localeCompare(b.session_key)),
      );
      const seen = [];
      let cursor;
      do {
        const { rows } = await list({ ...query, cursor });
        seen.push(...rows.slice(0, 2).map((r) => r.session_key));
        assert.ok(seen.length <= expected.length);
        cursor = rows.length > 2 ? encodeCatalogCursor(query, rows[1]) : null;
      } while (cursor);
      assert.deepEqual(
        seen,
        expected.map((r) => r.session_key),
        sort + " " + order,
      );
    }
  }
  await pg.exec(
    `UPDATE "LiteLLM_SpendLogs" SET "user"='bob' WHERE request_id='early'`,
  );
  assert.ok(!(await options()).aliases.includes("old"));
  assert.equal((await list({ q: "legacy" })).rows.length, 0);
  await refreshSessionCatalog(db);
  assert.equal((await list({ q: "legacy" })).rows.length, 0);
  assert.equal((await list({ q: "legacy" }, admin)).rows.length, 1);
  await pg.exec(`DELETE FROM "LiteLLM_SpendLogs" WHERE request_id='early';
   INSERT INTO "LiteLLM_ActiveRequests"(request_id,session_id,"startTime","user",metadata) VALUES
   ('only','new','2026-12-24 03:12:00','alice','{}')`);
  assert.equal((await list({ q: "legacy" }, admin)).rows.length, 0);
  const activeOnly = (await list({ q: "new" })).rows[0];
  assert.equal(Number(activeOnly.spend), 0);
  assert.equal(Number(activeOnly.active_count), 1);
  await pg.exec(`DELETE FROM "LiteLLM_ActiveRequests" WHERE request_id='only'`);
  await insert("only", 900, { group: "new" });
  await refreshSessionCatalog(db);
  const settled = (await list({ q: "new" })).rows[0];
  assert.equal(Number(settled.request_count), 1);
  assert.equal(Number(settled.active_count), 0);
  assert.equal(Number(settled.spend), 0.25);
  const totals =
    await db.execute(sql`WITH facts AS (${sessionFacts(sql`session_group_key='s:demo'`)}),
		${sessionHealthCtes()}
		SELECT count(*) FILTER(WHERE split) AS split_count,count(*) FILTER(WHERE "merge") AS merge_count,
		count(*) FILTER(WHERE unlinked) AS unlinked_count,count(*) FILTER(WHERE compression) AS compression_count,
		count(*) FILTER(WHERE consumption) AS consumption_count FROM signals`);
  assert.deepEqual(sessionHealth(totals.rows[0]), health("demo", "all"));
  await pg.exec(`INSERT INTO "LiteLLM_SpendLogs"(request_id,session_id,"startTime","endTime",metadata,"user",session_kind,status,prompt_tokens,total_tokens,cache_read_input_tokens)
	SELECT 'p'||lpad(i::text,3,'0'),'long','2026-12-24 03:10:00','2026-12-24 03:10:01','{}','alice','main','success',10,12,3 FROM generate_series(1,321) i`);
  const page = await fetch("long", { limit: 5 });
  assert.equal(page.usage.length, 160);
  assert.equal(
    page.usage.reduce((n, r) => n + r.request_count, 0),
    321,
  );
  assert.equal(
    page.usage.reduce((n, r) => n + r.total_tokens, 0),
    321 * 12,
  );
  assert.equal(page.requests.length, 6);
  assert.equal(page.requests[0].request_id, "p321");
  const more = await fetch("long", {
    limit: 5,
    before: {
      startTime: new Date("2026-12-24T03:10:00.000Z"),
      requestId: "p317",
    },
  });
  assert.equal(more.requests[0].request_id, "p316");
  if (process.argv.includes("--large")) {
    await pg.exec(`INSERT INTO "LiteLLM_SpendLogs"(request_id,session_id,"startTime","endTime",metadata,"user",session_kind,status,prompt_tokens,total_tokens,cache_read_input_tokens)
      SELECT 'load-'||i,'load','2026-12-24 03:10:00'::timestamp+i*interval '1 second',
      '2026-12-24 03:10:01'::timestamp+i*interval '1 second','{}','alice','main','success',10,12,3
      FROM generate_series(1,10000) i;
      ANALYZE "LiteLLM_SpendLogs";`);
    const started = performance.now();
    const details = await fetch("load", { limit: 25 });
    assert.equal(details.requests.length, 26);
    assert.equal(details.usage.length, 160);
    assert.equal(
      details.usage.reduce((n, r) => n + r.request_count, 0),
      10000,
    );
    console.log(
      "PGlite, 10000 requests, detail ms",
      Math.round(performance.now() - started),
    );
  }
  console.log(
    "Session detail visibility, usage, health and keyset pagination passed.",
  );
}

async function main() {
  const pg = new PGlite();
  try {
    await run(pg);
  } finally {
    await pg.close();
  }
}
main().catch((error) => {
  console.error(
    error.cause?.message ?? error.message,
    error.cause?.position ?? "",
    error.stack
      ?.split("\n")
      .filter((line) => line.includes("test-session-detail.cjs"))
      .join("\n"),
  );
  process.exitCode = 1;
});
