// Run after npm run build with the same temporary PGlite as test-session-prefixes.cjs.
const assert = require("node:assert/strict");
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const { readFileSync } = require("node:fs");
const { sql } = require("drizzle-orm");
const { plan, apply } = require("./reconcile-session-continuity.cjs");
const { buildSessionPath } = require("../dist/spend/sessionBranch");
const {
  listVisibleSessionBranches,
  assignSessionBranch,
} = require("../dist/repositories/SessionBranchRepository");
async function verify(pg) {
  const db = drizzle(pg);
  const client = {
    query: async (...args) => {
      const result = await pg.query(...args);
      return { ...result, rowCount: result.affectedRows || result.rows.length };
    },
  };
  await pg.exec(`CREATE TABLE "LiteLLM_SpendLogs"(request_id text primary key,session_id text default 'test',
 session_group_key text generated always as ('s:'||session_id) stored,metadata jsonb default '{"session_group_key":"s:test"}',
 "startTime" timestamp,"endTime" timestamp,status text default 'success',call_type text default 'aresponses',api_key text default 'owner',"user" text,
 team_id text,organization_id text,end_user text,messages jsonb,proxy_server_request jsonb,response jsonb,total_tokens integer default 0,spend float default 1.25);`);
  for (const file of [
    "0030_session_branches",
    "0031_session_prefixes",
    "0033_session_continuity",
  ]) {
    await pg.transaction((tx) =>
      tx.exec(readFileSync("drizzle/" + file + ".sql", "utf8")),
    );
  }
  const instruction = {
    role: "user",
    content:
      "You are performing a CONTEXT CHECKPOINT COMPACTION. Output only the checkpoint text: do not call any tool.",
  };
  const sys = { role: "developer", content: "instructions" };
  const user = { role: "user", content: "task" };
  const output = {
    type: "function_call_output",
    call_id: "call",
    output: "A" + "xyz".repeat(256) + "Z",
  };
  const clipped = {
    ...output,
    output: "A\n\n[... tool result middle pruned ...]\n\nZ",
  };
  const checkpoint = {
    role: "user",
    content:
      "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.\n<compacted-summary>done</compacted-summary>",
  };
  async function add(id, msgs, legacy = true) {
    const body = {
      headers: { "user-agent": "deepseek-harness/1" },
      body: { input: msgs },
    };
    const at = "2026-12-24 03:10:0" + id;
    const response =
      id === 3
        ? {
            output: [
              {
                type: "reasoning",
                content: [{ type: "reasoning_text", text: "ignored" }],
              },
              {
                role: "assistant",
                content: [{ type: "output_text", text: "done" }],
              },
            ],
          }
        : {};
    await pg.query(
      'INSERT INTO "LiteLLM_SpendLogs"(request_id,"startTime","endTime",messages,proxy_server_request,response) VALUES ($1,$2,$2,$3,$4,$5)',
      [
        String(id),
        at,
        JSON.stringify(msgs),
        JSON.stringify(body),
        JSON.stringify(response),
      ],
    );
    const path = buildSessionPath({
      groupKey: "s:test",
      messages: msgs,
      call_type: "aresponses",
      api_key: "owner",
      proxy_server_request: body,
    });
    if (legacy)
      await pg.query(
        "select litellm_assign_branch($1,'s:test',$2,$3::text[],$4)",
        [String(id), path.scopeId, path.prefixes, "b_" + id],
      );
    else
      await db.transaction((tx) => assignSessionBranch(tx, String(id), path));
  }
  // The newest input was settled online before replay of the older inputs.
  await add(4, [sys, checkpoint]);
  await add(1, [sys, user, output]);
  await add(2, [sys, user, clipped, { role: "assistant", content: "ok" }]);
  await add(3, [sys, user, clipped, instruction]);
  const a = await plan(client, db);
  assert.deepEqual(
    a.changes.map((r) => r.kind),
    ["prune", "summary", "continuation"],
  );
  assert.equal(a.checks.length, 0);
  await apply(client, a.changes);
  await add(5, [sys, checkpoint, { role: "user", content: "continue" }], false);
  const visible = await listVisibleSessionBranches(db, "s:test", sql`true`);
  assert.equal(visible.length, 1);
  assert.equal(visible[0].request_count, 5);
  assert.equal(visible[0].parent_branch_id, null);
  assert.equal((await plan(client, db)).changes.length, 0);
  assert.equal(
    (
      await pg.query(
        'SELECT count(*) AS n FROM "LiteLLM_SessionContinuityRepairs"',
      )
    ).rows[0].n,
    3,
  );
}
const pg = new PGlite();
verify(pg)
  .then(() =>
    console.log(
      "Chronological reconciliation, idempotence and live continuation passed.",
    ),
  )
  .catch((e) => {
    console.error(e.message, e.cause?.message);
    process.exitCode = 1;
  })
  .finally(() => pg.close());
