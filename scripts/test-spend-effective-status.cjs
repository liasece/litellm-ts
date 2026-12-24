/**
 * Run after npm run build with the same temporary PGlite as test-session-prefixes.cjs.
 * Use the repository's actual predicate so a change that prevents index matching is caught.
 */
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const { sql } = require("drizzle-orm");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const {
  spendReportingRepositoryFor,
} = require("../dist/repositories/SpendReportingRepository");

async function test(pg) {
  await pg.exec(`CREATE TABLE "LiteLLM_SpendLogs" (request_id text PRIMARY KEY, status text, metadata jsonb, "startTime" timestamp DEFAULT now());
 INSERT INTO "LiteLLM_SpendLogs"(request_id,status,metadata) SELECT n::text,'success','{}' FROM generate_series(1,30000) n;
 INSERT INTO "LiteLLM_SpendLogs"(request_id,status,metadata) VALUES
 ('explicit','aborted',null),
 ('historic','failure','{"error_information":{"error_type":"AbortError","error_message":"client aborted"}}'),
 ('timeout','failure','{"error_information":{"error_type":"AbortError","error_message":"timeout"}}');`);
  await pg.exec(
    readFileSync("drizzle/0032_spend_effective_status.sql", "utf8") +
      ' ANALYZE "LiteLLM_SpendLogs";',
  );
  const db = drizzle(pg);
  for (const [statusFilter, expected] of [
    ["failure", ["timeout"]],
    ["aborted", ["explicit", "historic"]],
  ]) {
    const where = spendReportingRepositoryFor(db).uiSpendLogsWhereClause({
      statusFilter,
    });
    const result = await db.execute(
      sql`select request_id from "LiteLLM_SpendLogs" where ${where}`,
    );
    assert.deepEqual(result.rows.map((row) => row.request_id).sort(), expected);
    const plan = await db.execute(
      sql`explain select count(*) from "LiteLLM_SpendLogs" where ${where}`,
    );
    assert.match(
      JSON.stringify(plan.rows),
      /idx_spend_logs_effective_error_time/,
    );
  }
  console.log("Effective status classification and index selection passed.");
}
const pg = new PGlite();
test(pg)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => pg.close());
