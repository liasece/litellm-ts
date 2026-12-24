/**
 * Only the period since session lineage was introduced is eligible. Inspect the
 * first request on each physical path instead of expanding every cumulative log.
 * Default is a read-only preview. --apply <digest> rechecks the plan and journals
 * the previous links in the same transaction as each correction.
 */
const { Client } = require("pg");
const { drizzle } = require("drizzle-orm/node-postgres");
const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { readSessionSnapshot, summaryOrigin } = require(
  process.cwd() + "/dist/repositories/SessionBranchRepository",
);
const { describeSessionMessages } = require(
  process.cwd() + "/dist/spend/sessionContinuity",
);
const { isPrunedExtension } = require(
  process.cwd() + "/dist/spend/sessionBranch",
);

const since = "2026-12-24 02:52:12";
async function plan(client, db = drizzle(client)) {
  const { rows } = await client.query(
    `
 SELECT l.request_id,l.branch_id,l.session_group_key,b.scope_id,l.session_kind,
   COALESCE(l.snapshot_branch_id,l.branch_id) AS physical, l."startTime" AS started,
   b.parent_branch_id, l.snapshot_branch_id IS NULL AS legacy
 FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" b
 ON l.branch_id=b.branch_id AND l.session_group_key=b.session_key
 WHERE l."endTime">=$1 AND b.scope_id IS NOT NULL AND l.session_kind<>'internal'
 ORDER BY b.scope_id,l."startTime",l.request_id`,
    [since],
  );
  const scopes = new Map();
  for (const row of rows) {
    if (!scopes.has(row.scope_id)) scopes.set(row.scope_id, []);
    scopes.get(row.scope_id).push(row);
  }
  let inspected = 0;
  const changes = [],
    counts = {},
    checks = [];
  for (const group of scopes.values()) {
    if (
      !group.some((r) => r.legacy) ||
      new Set(group.map((r) => r.physical)).size < 2
    )
      continue;
    const redirects = new Map(),
      summaries = new Map(),
      seen = new Set();
    let last = null;
    for (const r of group) {
      if (!seen.has(r.physical)) {
        seen.add(r.physical);
        if (r.physical !== r.branch_id) {
          if (!["summary", "suggestion", "compact"].includes(r.session_kind))
            last = r;
          continue;
        }
        const input = await readSessionSnapshot(db, r.request_id, true);
        inspected++;
        if (!input || input.scopeId !== r.scope_id) {
          checks.push("unavailable");
          continue;
        }
        const d = describeSessionMessages(input.messages, input.dsh);
        let target, kind, checkpoint;
        if ((input.kind === "summary" || input.kind === "suggestion") && last) {
          const source =
            (await summaryOrigin(db, r.request_id, input)) ?? last.branch_id;
          target = redirects.get(source) ?? source;
          kind = input.kind;
          if (kind === "summary" && input.outputCheckpoint) {
            checkpoint = input.outputCheckpoint;
            summaries.set(checkpoint, target);
          }
        } else if (d.checkpoint && summaries.has(d.checkpoint)) {
          target = summaries.get(d.checkpoint);
          kind = "continuation";
          checkpoint = d.checkpoint;
          summaries.delete(d.checkpoint);
        } else if (last && d.hasPrunedToolResult) {
          const previous = await readSessionSnapshot(db, last.request_id);
          inspected++;
          if (previous && isPrunedExtension(previous, input)) {
            target = redirects.get(last.branch_id) ?? last.branch_id;
            kind = "prune";
          }
        }
        if (target && target !== r.branch_id) {
          redirects.set(r.branch_id, target);
          const members = group.filter((m) => m.branch_id === r.branch_id);
          // A maintenance prompt must not swallow a later regular request.
          if (
            (kind === "summary" || kind === "suggestion") &&
            members.length !== 1
          ) {
            checks.push("mixed auxiliary");
            continue;
          }
          changes.push({
            group: r.session_group_key,
            scope: r.scope_id,
            from: r.branch_id,
            to: target,
            first: r.request_id,
            kind,
            checkpoint,
            ids: members.map((m) => m.request_id),
          });
          counts[kind] = (counts[kind] || 0) + 1;
        }
        if (input.kind !== "main") continue;
      }
      if (!["summary", "suggestion", "compact"].includes(r.session_kind)) last = r;
    }
  }
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(changes))
    .digest("hex");
  console.log(
    JSON.stringify({
      inspected,
      segments: changes.length,
      requests: changes.reduce((n, r) => n + r.ids.length, 0),
      counts,
      checks: checks.length,
      fingerprint,
    }),
  );
  return { changes, fingerprint, checks };
}
async function apply(client, changes) {
  const groups = new Map();
  for (const r of changes) {
    if (!groups.has(r.group)) groups.set(r.group, []);
    groups.get(r.group).push(r);
  }
  let updated = 0,
    maxMs = 0;
  for (const [group, batch] of groups) {
    const started = performance.now();
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='2s'");
    await client.query("SET LOCAL statement_timeout='5s'");
    await client.query(
      'SELECT 1 FROM "LiteLLM_Sessions" WHERE session_key=$1 FOR UPDATE',
      [group],
    );
    const ids = batch.flatMap((r) => r.ids);
    const costs = async () =>
      (
        await client.query(
          'SELECT request_id,spend::text AS cost FROM "LiteLLM_SpendLogs" WHERE request_id=ANY($1::text[]) ORDER BY request_id',
          [ids],
        )
      ).rows;
    const before = await costs();
    assert.equal(before.length, ids.length);
    for (const r of batch) {
      const backup = await client.query(
        `
    INSERT INTO "LiteLLM_SessionContinuityRepairs"
     (request_id,old_branch_id,new_branch_id,old_kind,old_snapshot,old_checkpoint,old_redirect)
    SELECT l.request_id,l.branch_id,$2,l.session_kind,l.snapshot_branch_id,l.session_checkpoint,b.logical_branch_id
    FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" b USING(branch_id)
    WHERE l.branch_id=$1 AND l.session_group_key=$3 AND l.request_id=ANY($4::text[]) AND l."endTime">=$5`,
        [r.from, r.to, group, r.ids, since],
      );
      assert.equal(backup.rowCount, r.ids.length);
      const redirect = await client.query(
        `
    UPDATE "LiteLLM_SessionBranches" b SET logical_branch_id=t.branch_id
    FROM "LiteLLM_SessionBranches" t WHERE b.branch_id=$1 AND t.branch_id=$2
      AND b.scope_id=$3 AND b.session_key=$4 AND b.scope_id=t.scope_id AND b.session_key=t.session_key
      AND t.logical_branch_id IS NULL AND b.logical_branch_id IS NULL AND b.request_count=$5`,
        [r.from, r.to, r.scope, group, r.ids.length],
      );
      assert.equal(redirect.rowCount, 1);
      const changed = await client.query(
        `
    UPDATE "LiteLLM_SpendLogs" SET snapshot_branch_id=COALESCE(snapshot_branch_id,branch_id),branch_id=$2,
       session_kind=CASE WHEN request_id=$3 THEN $4 ELSE session_kind END,
       session_checkpoint=CASE WHEN request_id=$3 THEN $5 ELSE session_checkpoint END
    WHERE branch_id=$1 AND session_group_key=$6 AND request_id=ANY($7::text[])`,
        [r.from, r.to, r.first, r.kind, r.checkpoint ?? null, group, r.ids],
      );
      assert.equal(changed.rowCount, r.ids.length);
    }
    assert.deepEqual(await costs(), before);
    const check = await client.query(
      `
    WITH counts AS (SELECT branch_id,count(*) n FROM "LiteLLM_SpendLogs" WHERE session_group_key=$1 GROUP BY branch_id)
    SELECT 1 FROM "LiteLLM_SessionBranches" b LEFT JOIN counts USING(branch_id)
    WHERE session_key=$1 AND b.scope_id IS NOT NULL AND b.request_count<>coalesce(n,0) LIMIT 1`,
      [group],
    );
    assert.equal(check.rowCount, 0);
    await client.query("COMMIT");
    updated += ids.length;
    maxMs = Math.max(maxMs, Math.ceil(performance.now() - started));
  }
  console.log(
    JSON.stringify({
      updated,
      verifiedCosts: updated,
      groups: groups.size,
      maxMs,
    }),
  );
}
async function main() {
  const args = process.argv.slice(2);
  const write =
    args.length === 2 &&
    args[0] === "--apply" &&
    /^[a-f0-9]{64}$/.test(args[1]);
  if (args.length && !write) throw new Error("invalid mode");
  if (!process.env.DATABASE_URL) throw new Error("missing database");
  const client = new Client({
    connectionString: process.env.DATABASE_URL,
    statement_timeout: 15000,
  });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await plan(client);
    await client.query("COMMIT");
    if (write) {
      assert.equal(result.fingerprint, args[1]);
      assert.equal(result.checks.length, 0);
      await apply(client, result.changes);
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    await client.end();
  }
}
if (require.main === module)
  main().catch((e) => {
    console.error(
      "Session continuity stopped",
      e.code || e.name,
      e.cause?.code ?? "",
      e.stack?.match(/(?:stdin|\.cjs)\]?:\d+/)?.[0] ?? "",
    );
    process.exitCode = 1;
  });
module.exports = { plan, apply };
