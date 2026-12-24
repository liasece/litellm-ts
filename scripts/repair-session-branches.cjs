/**
 * Rebuild first-generation session links only. Run with the built gateway from /app.
 * Default is repeatable-read, read-only. --apply must be followed by the preview fingerprint.
 * The rollback map and the new links commit together. Never print log bodies or identifiers.
 */
const { Client } = require("pg");
const { drizzle } = require("drizzle-orm/node-postgres");
const { createHash, randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const { buildSessionPath } = require(
  process.cwd() + "/dist/spend/sessionBranch",
);
const { hydrateSpendLogRows } = require(
  process.cwd() + "/dist/spend/SpendLogBlocks",
);
const { assignSessionBranch } = require(
  process.cwd() + "/dist/repositories/SessionBranchRepository",
);

async function preview(client) {
  const db = drizzle(client);
  const hash = createHash("sha256");
  const planned = [];
  let skipped = 0;
  // Use settlement time for interrupted requests. A request may have started before the release.
  const candidates = (
    await client.query(`
 SELECT l.request_id,l.branch_id,l.session_group_key,l.spend::text AS cost, l.xmin::text AS revision
 FROM "LiteLLM_SpendLogs" l
 LEFT JOIN "LiteLLM_SessionBranches" b ON b.branch_id=l.branch_id
 WHERE l."endTime">=timestamp '2026-12-24 02:52:12' AND b.scope_id IS NULL
 AND l.metadata->>'session_group_key'=l.session_group_key
 AND (l.branch_id IS NOT NULL OR l.metadata->>'termination_reason' IN ('server_restart','lease_expired'))
 AND NOT EXISTS(SELECT 1 FROM "LiteLLM_SessionBranchRepairs" r WHERE r.request_id=l.request_id)
 ORDER BY l.session_group_key,l."startTime",l.request_id`)
  ).rows;
  for (let i = 0; i < candidates.length; i += 24) {
    const batch = candidates.slice(i, i + 24);
    // Only hydrate inputs. Neither request headers, responses nor upstream bodies are needed.
    const rows = (
      await client.query(
        `
 SELECT request_id,call_type,api_key,team_id,organization_id,"user",end_user,session_group_key AS "groupKey",
 messages,jsonb_build_object('body', CASE WHEN jsonb_typeof(proxy_server_request->'body')='object' THEN (proxy_server_request->'body')-'tools'-'_litellm_ref_tools' END) AS proxy_server_request
 FROM "LiteLLM_SpendLogs" WHERE request_id=ANY($1::text[])
 ORDER BY session_group_key,"startTime",request_id`,
        [batch.map((row) => row.request_id)],
      )
    ).rows;
    const snapshots = await hydrateSpendLogRows(db, rows);
    for (const [index, row] of snapshots.entries()) {
      const candidate = batch[index];
      assert.equal(row.request_id, candidate.request_id);
      const path = buildSessionPath(row, rows[index].messages);
      hash.update(JSON.stringify([candidate, path?.prefixes.at(-1)]));
      if (!path) {
        skipped++;
        continue;
      }
      planned.push({ ...candidate, path });
    }
  }
  // Simulate the same prefix ownership rules without creating even temporary database objects.
  const owners = new Map(),
    heads = new Map();
  if (planned.length) {
    const existing = (
      await client.query(
        `SELECT prefix_id,branch_id,head_depth FROM "LiteLLM_SessionPrefixes"
 JOIN "LiteLLM_SessionBranches" USING(branch_id) WHERE session_key=ANY($1::text[])`,
        [[...new Set(planned.map((r) => r.path.groupKey))]],
      )
    ).rows;
    for (const row of existing) {
      owners.set(row.prefix_id, row.branch_id);
      heads.set(row.branch_id, row.head_depth);
    }
  }
  const initial = heads.size;
  for (const row of planned) {
    const path = row.path.prefixes;
    let depth = path.length;
    while (depth && !owners.has(path[depth - 1])) depth--;
    if (depth === path.length) continue;
    let owner = owners.get(path[depth - 1]);
    if (!owner || heads.get(owner) !== depth) owner = Symbol();
    for (let i = depth; i < path.length; i++) owners.set(path[i], owner);
    heads.set(owner, path.length);
  }
  const fingerprint = hash.digest("hex");
  console.log(
    JSON.stringify({
      candidates: candidates.length,
      planned: planned.length,
      skipped,
      interruptedWithoutLink: planned.filter((row) => !row.branch_id).length,
      projectedNewBranches: heads.size - initial,
      fingerprint,
    }),
  );
  return { planned, fingerprint, skipped };
}
async function apply(client, planned) {
  const db = drizzle(client);
  for (const row of planned) {
    const current = await client.query(
      'SELECT 1 FROM "LiteLLM_SpendLogs" WHERE request_id=$1 AND xmin::text=$2 AND branch_id IS NOT DISTINCT FROM $3 FOR UPDATE',
      [row.request_id, row.revision, row.branch_id],
    );
    assert.equal(current.rowCount, 1);
    const id = await assignSessionBranch(db, row.request_id, row.path);
    assert.ok(id);
    await client.query(
      'INSERT INTO "LiteLLM_SessionBranchRepairs"(request_id,old_branch_id,new_branch_id) VALUES($1,$2,$3)',
      [row.request_id, row.branch_id, id],
    );
  }
  const checked = (
    await client.query(
      `
 SELECT l.request_id,l.spend::text AS cost FROM "LiteLLM_SpendLogs" l
 JOIN "LiteLLM_SessionBranchRepairs" r ON r.request_id=l.request_id AND r.new_branch_id=l.branch_id
 JOIN "LiteLLM_SessionBranches" b ON b.branch_id=l.branch_id AND b.session_key=l.session_group_key
 WHERE l.request_id=ANY($1::text[]) AND b.scope_id IS NOT NULL`,
      [planned.map((row) => row.request_id)],
    )
  ).rows;
  const costs = new Map(checked.map((r) => [r.request_id, r.cost]));
  assert.equal(costs.size, planned.length);
  for (const row of planned) assert.equal(costs.get(row.request_id), row.cost);
  const invalid = await client.query(`
 SELECT 1 FROM "LiteLLM_SessionBranches" c
 LEFT JOIN "LiteLLM_SessionBranches" p ON c.parent_branch_id=p.branch_id
 WHERE c.scope_id IS NOT NULL AND c.parent_branch_id IS NOT NULL AND
 (p.scope_id IS DISTINCT FROM c.scope_id OR c.base_depth<=p.base_depth OR c.base_depth>p.head_depth) LIMIT 1`);
  assert.equal(invalid.rowCount, 0);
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
    statement_timeout: 30000,
  });
  await client.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { planned, fingerprint, skipped } = await preview(client);
    await client.query("COMMIT");
    if (!write) return;
    assert.equal(fingerprint, args[1]);
    assert.equal(skipped, 0);
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout='3s'");
    await apply(client, planned);
    await client.query("COMMIT");
    console.log(
      JSON.stringify({
        committed: planned.length,
        verifiedCosts: planned.length,
      }),
    );
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end();
  }
}
main().catch((error) => {
  console.error(
    "Session repair stopped",
    error.code ?? error.name,
    error.cause?.code ?? "",
  );
  process.exitCode = 1;
});
