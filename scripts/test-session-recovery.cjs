/**
 * 在内存 PostgreSQL 中验证重启和过期回收的投影、分支与预留释放。
 * 与 test-session-prefixes.cjs 使用同一份临时 PGlite 依赖，不连接外部数据库。
 */
require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const { dbConfigProvider } = require("../src/core/config/DbConfigProvider");
const {
  abortOrphanedActiveRequests,
  reapExpiredActiveRequests,
} = require("../src/spend/ActiveRequestRecovery");
const { buildSessionPath } = require("../src/spend/sessionBranch");
const { encodeActiveRequestPayload } = require("../src/spend/SpendLogBlocks");

async function setup(pg) {
  await pg.exec(`
    CREATE TABLE "LiteLLM_SpendLogs" (
      request_id text PRIMARY KEY, call_type text, api_key text, spend numeric,
      total_tokens integer, prompt_tokens integer, completion_tokens integer,
      "startTime" timestamp, "endTime" timestamp, request_duration_ms integer, "completionStartTime" timestamp,
      model text, model_id text, model_group text, custom_llm_provider text, api_base text, "user" text, metadata jsonb,
      key_alias text, error_code text, cache_hit text, cache_key text, request_tags jsonb, team_id text, organization_id text,
      end_user text, requester_ip_address text, messages jsonb, response jsonb, session_id text, status text,
      proxy_server_request jsonb, cache_read_input_tokens bigint, cache_creation_input_tokens bigint,
      resolved_model_group text, upstream_model text, endpoint text,
      session_group_key text GENERATED ALWAYS AS (coalesce(metadata->>'session_group_key','s:'||session_id)) STORED
    );
    CREATE TABLE "LiteLLM_ActiveRequests" (LIKE "LiteLLM_SpendLogs", expires_at timestamp);
    CREATE TABLE "LiteLLM_SpendReservations"(request_id text, status text, actual numeric, updated_at timestamp);
    CREATE TABLE "LiteLLM_SpendLogBlocks"(block_id text PRIMARY KEY, payload jsonb, byte_size int);
  `);
  for (const file of [
    "0030_session_branches.sql",
    "0031_session_prefixes.sql",
    "0033_session_continuity.sql",
  ]) {
    const migration = readFileSync(
      join(__dirname, "..", "drizzle", file),
      "utf8",
    );
    await pg.transaction(async (tx) => tx.exec(migration));
  }
}

const scenarios = [
  [
    "chat",
    "acompletion",
    "/v1/chat/completions",
    { messages: [{ role: "user", content: "test" }] },
  ],
  [
    "messages",
    "amessages",
    "/v1/messages",
    {
      system: "instruction",
      messages: [{ role: "user", content: [{ type: "text", text: "test" }] }],
    },
  ],
  [
    "codex",
    "acompletion",
    "/backend-api/codex/responses",
    {
      instructions: "test",
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "test" }],
        },
        { type: "function_call_output", call_id: "test", output: "done" },
      ],
    },
  ],
  ["responses", "aresponses", "/v1/responses", { input: "hello" }],
  [
    "gemini",
    "acompletion",
    "/v1beta/models/test:streamGenerateContent?alt=sse",
    {
      contents: [{ parts: [{ text: "test" }] }],
      systemInstruction: { parts: [{ text: "instruction" }] },
    },
  ],
  ["embedding", "aembedding", "/v1/embeddings", { input: ["one", "two"] }],
  ["completion", "acompletion", "/v1/completions", { prompt: ["one", "two"] }],
];

async function main() {
  const pg = new PGlite();
  const db = drizzle(pg);
  try {
    await setup(pg);
    process.env.SPEND_LOG_BLOCK_DEDUP = "false";
    delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
    delete process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS;
    let settings;
    dbConfigProvider.getParam = async () => settings;
    for (const [n, recover] of [
      abortOrphanedActiveRequests,
      reapExpiredActiveRequests,
    ].entries()) {
      for (const [mode, storeBody, storeUpstream, fields] of [
        ["body", true, false, undefined],
        ["audit", false, true, { include: ["session_group_key"] }],
        ["trimmed", true, true, { exclude: ["session_group_key"] }],
        ["private", false, false, { include: [] }],
      ]) {
        settings = {
          store_prompts_in_spend_logs: storeBody,
          store_upstream_logs_in_spend_logs: storeUpstream,
          spend_logs_metadata_fields: fields,
        };
        for (const [name, callType, url, body] of scenarios) {
          const id = name + "-" + mode + "-" + n;
          const group = "s:" + name;
          const proxy = {
            url,
            body,
            upstream_request: { body: { model: "served" } },
            upstream_response: { body: { output: "audit" } },
          };
          const encoded = encodeActiveRequestPayload(proxy);
          for (const block of encoded.blocks) {
            await pg.query(
              'INSERT INTO "LiteLLM_SpendLogBlocks" VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',
              [block.blockId, JSON.stringify(block.payload), block.byteSize],
            );
          }
          const metadata = {
            session_group_key: group,
            user_api_key_alias: "alias",
            applied_features: ["test"],
            [n ? "responses_execution" : "streaming_execution"]: {
              usage: {
                total_tokens: 12,
                prompt_tokens: 10,
                completion_tokens: 2,
                cache_read_input_tokens: 5,
              },
              response: { output_text: "answer" },
            },
          };
          await pg.query(
            `INSERT INTO "LiteLLM_ActiveRequests" (request_id,call_type,api_key,"user","startTime",session_id,status,expires_at,metadata,proxy_server_request)
            VALUES ($1,$2,'owner','user',now(),$1,'in_progress',now()-interval '1 day',$3,$4)`,
            [
              id,
              callType,
              JSON.stringify(metadata),
              JSON.stringify(n ? encoded.proxyServerRequest : proxy),
            ],
          );
          await pg.query(
            `INSERT INTO "LiteLLM_SpendReservations" (request_id,status) VALUES ($1,'reserved')`,
            [id],
          );
          assert.equal(await recover(db), 1);
          const row = (
            await pg.query(
              `SELECT l.*,r.status AS reservation FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SpendReservations" r USING(request_id) WHERE request_id=$1`,
              [id],
            )
          ).rows[0];
          assert.equal(row.reservation, "released");
          assert.equal(row.status, "aborted");
          assert.equal(row.session_kind, "main");
          assert.equal(row.total_tokens, 12);
          assert.equal(Number(row.cache_read_input_tokens), 5);
          assert.equal(row.upstream_model, "served");
          assert.equal(
            row.metadata.session_group_key,
            mode === "body" || mode === "audit" ? group : undefined,
          );
          assert.deepEqual(row.metadata.applied_features, ["test"]);
          assert.equal(row.key_alias, fields?.include ? null : "alias");
          assert.equal(row.metadata.streaming_execution, undefined);
          assert.equal(row.metadata.responses_execution, undefined);
          assert.deepEqual(
            row.response,
            storeBody ? { output_text: "answer" } : {},
          );
          assert.equal(
            "upstream_request" in row.proxy_server_request,
            storeUpstream,
          );
          assert.equal(
            "upstream_response" in row.proxy_server_request,
            storeUpstream,
          );
          if (!storeBody) assert.deepEqual(row.proxy_server_request.body, {});
          if (mode === "body" && !["embedding", "completion"].includes(name)) {
            assert.ok(row.branch_id, id);
            const path = buildSessionPath({
              request_id: id,
              call_type: callType,
              api_key: "owner",
              user: "user",
              groupKey: group,
              messages: body.messages ?? body.input ?? body.contents,
              proxy_server_request: proxy,
            });
            const prefix = await pg.query(
              'SELECT branch_id FROM "LiteLLM_SessionPrefixes" WHERE prefix_id=$1',
              [path.prefixes.at(-1)],
            );
            assert.equal(prefix.rows[0]?.branch_id, row.branch_id, id);
          } else assert.equal(row.branch_id, null, id);
        }
      }
    }
    assert.equal(
      (
        await pg.query(
          'SELECT count(*)::int AS total FROM "LiteLLM_ActiveRequests"',
        )
      ).rows[0].total,
      0,
    );
    console.log("Session recovery checks passed");
  } finally {
    await pg.close();
  }
}
main().catch((error) => {
  console.error(error.cause?.message ?? error.message.slice(0, 200));
  process.exitCode = 1;
});
