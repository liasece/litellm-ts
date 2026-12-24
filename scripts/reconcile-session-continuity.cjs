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
        if (input?.anthropic) continue;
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
      if (!["summary", "suggestion", "compact"].includes(r.session_kind))
        last = r;
    }
  }
  return preview(changes, counts, checks, inspected);
}
// Only open full inputs at snapshot transitions and summary retries. Membership
// is captured once so an active branch cannot grow unnoticed during repair.
async function planMessages(client, db = drizzle(client)) {
  const { describeAnthropicContinuity } = require(
    process.cwd() + "/dist/spend/anthropicContinuity",
  );
  const { classifyAnthropicContinuation } = require(
    process.cwd() + "/dist/spend/anthropicSnapshot",
  );
  const { rows } = await client.query(
    `
    SELECT l.request_id,l.branch_id,l.session_group_key,l.session_kind, l.call_type,
      b.scope_id, COALESCE(l.snapshot_branch_id,l.branch_id) physical,
      l."startTime" AS started, j.request_id IS NOT NULL journaled,j.new_branch_id AS journal_target,
      b.request_count AS expected,
      physical.logical_branch_id AS redirected
    FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" b
      ON b.branch_id=l.branch_id AND b.session_key=l.session_group_key
    LEFT JOIN "LiteLLM_SessionBranches" physical ON physical.branch_id=l.snapshot_branch_id
        AND physical.session_key=b.session_key AND physical.scope_id=b.scope_id
    LEFT JOIN "LiteLLM_SessionContinuityRepairs" j ON j.request_id=l.request_id
    WHERE l."endTime">=$1 AND b.scope_id IS NOT NULL
    AND (l.call_type='amessages' OR l.session_kind='internal') AND l.metadata->>'session_group_key'=l.session_group_key
    ORDER BY b.scope_id,l."startTime",l.request_id`,
    [since],
  );
  const members = new Map(),
    scopes = new Map();
  for (const row of rows) {
    if (!members.has(row.branch_id)) members.set(row.branch_id, []);
    members.get(row.branch_id).push(row);
    if (row.call_type !== "amessages" || row.session_kind === "internal")
      continue;
    if (!scopes.has(row.scope_id)) scopes.set(row.scope_id, []);
    scopes.get(row.scope_id).push(row);
  }
  const changes = [],
    checks = [],
    counts = {};
  let inspected = 0;
  for (const group of scopes.values()) {
    const redirects = new Map(),
      summaries = new Map(),
      seen = new Set(),
      aux = new Set();
    let previous;
    const resolve = (branch) => {
      const visit = new Set();
      while (redirects.has(branch)) {
        assert(!visit.has(branch), "cyclic assignment");
        visit.add(branch);
        branch = redirects.get(branch);
      }
      return branch;
    };
    const read = async (row) => {
      inspected++;
      const path = await readSessionSnapshot(db, row.request_id, true);
      if (!path?.anthropic || path.scopeId !== row.scope_id) {
        checks.push("unavailable");
        return null;
      }
      return path;
    };
    const start = changes.length;
    for (const r of group) {
      if (aux.has(r.request_id) || r.session_kind === "summary") continue;
      if (
        seen.has(r.physical) ||
        r.physical !== r.branch_id ||
        r.journaled ||
        r.session_kind !== "main"
      ) {
        previous = r;
        continue;
      }
      seen.add(r.physical);
      const path = await read(r);
      if (!path) continue;
      const branch = members.get(r.branch_id);
      let target, reason;
      const marks = [];
      const summary = path.kind === "summary";
      if (summary) {
        const exact = await client.query(
          `
          SELECT coalesce(b.logical_branch_id,b.branch_id) id FROM "LiteLLM_SessionPrefixes" p
          JOIN "LiteLLM_SessionBranches" b USING(branch_id)
          WHERE p.prefix_id=$1 AND b.session_key=$2 AND b.scope_id=$3`,
          [path.prefixes.at(-1), r.session_group_key, r.scope_id],
        );
        target = exact.rows[0]?.id;
        // The same physical summary can be retried after an abort. Each
        // successful result has its own checkpoint, including later attempts.
        for (const item of branch) {
          const p = item === r ? path : await read(item);
          if (
            p?.kind !== "summary" ||
            p.prefixes.at(-1) !== path.prefixes.at(-1)
          ) {
            checks.push("mixed auxiliary");
            break;
          }
          aux.add(item.request_id);
          marks.push({
            id: item.request_id,
            kind: "summary",
            checkpoint: p.outputCheckpoint ?? null,
          });
        }
        reason = "summary";
      } else {
        const checkpoint = describeAnthropicContinuity(
          path.messages,
        ).checkpoint;
        if (checkpoint && summaries.has(checkpoint)) {
          const origin = summaries.get(checkpoint);
          if (origin.started <= r.started && origin.id !== r.branch_id) {
            target = origin.id;
            reason = "continuation";
            marks.push({ id: r.request_id, kind: "continuation", checkpoint });
            summaries.delete(checkpoint);
          }
        }
      }
      if (!target && previous && previous.branch_id !== r.branch_id) {
        const before = await read(previous);
        if (before) {
          const proof = classifyAnthropicContinuation(
            before,
            path,
            before.response,
          );
          const extendsSource =
            summary &&
            before.prefixes.length <= path.prefixes.length &&
            path.prefixes[before.prefixes.length - 1] ===
              before.prefixes.at(-1);
          if (proof || extendsSource) {
            target = previous.branch_id;
            if (!summary) {
              reason = proof;
              marks.push({
                id: r.request_id,
                kind: proof === "client-resume" ? "resume" : "prune",
                checkpoint: null,
              });
            }
          }
        }
      }
      if (summary) {
        // An unverified origin stays separate. Its own output can still
        // identify an exact continuation without guessing the prior branch.
        target ??= r.branch_id;
        for (const mark of marks)
          if (mark.checkpoint) {
            summaries.set(mark.checkpoint, {
              id: target,
              started: branch.find((m) => m.request_id === mark.id).started,
            });
          }
      } else previous = r;
      if (!target) continue;
      target = resolve(target);
      if (target !== r.branch_id) redirects.set(r.branch_id, target);
      // A new snapshot can have attached to this logical branch while
      // the old history was still live. Only flatten verified direct links.
      const attached = new Set();
      if (Number(r.expected) !== branch.length)
        checks.push("incomplete branch");
      for (const m of branch) {
        if (
          (m.journaled &&
            (reason !== "response-retry" ||
              m.journal_target !== r.branch_id)) ||
          ![
            "main",
            "internal",
            "prune",
            "summary",
            "continuation",
            "resume",
          ].includes(m.session_kind)
        )
          checks.push("mixed ownership");
        if (m.physical !== m.branch_id) {
          if (m.redirected !== m.branch_id) checks.push("unverified redirect");
          attached.add(m.physical);
        }
      }
      changes.push({
        group: r.session_group_key,
        scope: r.scope_id,
        from: r.branch_id,
        to: target,
        kind: reason,
        existing: branch.filter((m) => m.journaled).map((m) => m.request_id),
        attached: [...attached].sort(),
        marks,
        ids: branch.map((m) => m.request_id),
      });
      counts[reason] = (counts[reason] ?? 0) + 1;
    }
    for (const change of changes.slice(start)) change.to = resolve(change.to);
  }
  return preview(changes, counts, checks, inspected);
}
// An old summary could extend its branch instead of creating a new one.
// Scan only the final blocks and open full snapshots only at confirmed candidates.
async function planEmbedded(client, db = drizzle(client)) {
  const { classifyAnthropicContinuation } = require(
    process.cwd() + "/dist/spend/anthropicSnapshot",
  );
  const { describeAnthropicContinuity } = require(
    process.cwd() + "/dist/spend/anthropicContinuity",
  );
  const { rows } = await client.query(
    `
    WITH eligible AS MATERIALIZED (
      SELECT request_id,session_group_key,branch_id,session_kind,call_type,
        "startTime" started,snapshot_branch_id, messages,
        CASE WHEN messages='{}'::jsonb OR messages IS NULL THEN proxy_server_request->'body' END AS body
      FROM "LiteLLM_SpendLogs" WHERE "endTime">=$1 AND branch_id IS NOT NULL
        AND metadata->>'session_group_key'=session_group_key AND (call_type='amessages' OR session_kind='internal')
    )
    SELECT e.request_id,e.session_group_key,e.branch_id,e.session_kind,e.started,
      b.scope_id,b.request_count,b.parent_branch_id,coalesce(e.snapshot_branch_id,e.branch_id) physical,
      s.logical_branch_id AS redirect,j.new_branch_id AS journal,
      CASE WHEN e.session_kind='main' THEN EXISTS(
        SELECT 1 FROM (VALUES (-1),(-2)) pos(i)
        LEFT JOIN "LiteLLM_SpendLogBlocks" x ON x.block_id=coalesce(e.messages->'_litellm_ref_messages'->>i,e.body->'_litellm_ref_messages'->>i)
        CROSS JOIN LATERAL (SELECT coalesce(x.payload,e.messages->i,e.body->'messages'->i) m) src
        WHERE coalesce(m->'content'->-1->>'text',m->>'content') LIKE '%Your task is to create a detailed summary of the conversation so far%'
      ) ELSE false END candidate
    FROM eligible e JOIN "LiteLLM_SessionBranches" b ON b.branch_id=e.branch_id AND b.session_key=e.session_group_key
    LEFT JOIN "LiteLLM_SessionBranches" s ON s.branch_id=e.snapshot_branch_id AND s.session_key=b.session_key AND s.scope_id=b.scope_id
    LEFT JOIN "LiteLLM_SessionContinuityRepairs" j USING(request_id)
    WHERE b.scope_id IS NOT NULL ORDER BY b.scope_id,e.started,e.request_id`,
    [since],
  );
  const branches = new Map(),
    marks = new Map(),
    links = new Map(),
    checks = [],
    changes = [];
  let inspected = 0;
  for (const r of rows) {
    if (!branches.has(r.branch_id)) branches.set(r.branch_id, []);
    branches.get(r.branch_id).push(r);
  }
  const root = (id) => links.get(id) ?? id;
  function join(a, b) {
    let target = root(a),
      source = root(b);
    if (target === source) return;
    // Retain the canonical ID of branches with existing rollback records.
    if (branches.get(source).some((r) => r.journal))
      [source, target] = [target, source];
    if (branches.get(source).some((r) => r.journal))
      checks.push("journal conflict");
    for (const [id, parent] of links)
      if (parent === source) links.set(id, target);
    links.set(source, target);
  }
  for (const r of rows.filter((r) => r.candidate)) {
    const p = await readSessionSnapshot(db, r.request_id, true);
    inspected++;
    if (!p?.anthropic || p.scopeId !== r.scope_id) {
      checks.push("unavailable");
      continue;
    }
    if (p.kind !== "summary") continue;
    marks.set(r.request_id, {
      id: r.request_id,
      kind: "summary",
      checkpoint: p.outputCheckpoint ?? null,
    });
    const owner = (
      await client.query(
        `SELECT coalesce(b.logical_branch_id,b.branch_id) id FROM "LiteLLM_SessionPrefixes" p
      JOIN "LiteLLM_SessionBranches" b USING(branch_id)
      WHERE p.prefix_id=$1 AND b.scope_id=$2 AND b.session_key=$3`,
        [p.prefixes.at(-1), r.scope_id, r.session_group_key],
      )
    ).rows[0]?.id;
    // A retry can have taken the old tip before summary settlement. Only
    // link a solitary sibling if the complete source matches it.
    for (const [id, group] of branches) {
      const peer = group[0];
      if (
        group.length !== 1 ||
        peer.scope_id !== r.scope_id ||
        peer.parent_branch_id !== r.branch_id ||
        peer.started > r.started ||
        peer.session_kind !== "main" ||
        peer.candidate
      )
        continue;
      const prior = await readSessionSnapshot(db, peer.request_id);
      inspected++;
      if (
        prior?.anthropic &&
        prior.scopeId === p.scopeId &&
        prior.prefixes.length === p.prefixes.length &&
        (prior.prefixes.at(-1) === p.prefixes.at(-1) ||
          classifyAnthropicContinuation(prior, p))
      )
        join(r.branch_id, id);
    }
    if (owner && root(owner) !== root(r.branch_id)) {
      if (!branches.has(owner) || branches.get(r.branch_id).length !== 1) {
        checks.push("ambiguous source");
        continue;
      }
      join(owner, r.branch_id);
    }
    if (!p.outputCheckpoint) continue;
    for (const group of branches.values()) {
      const next = group.find((x) => x.session_kind !== "internal");
      if (
        !next ||
        next.scope_id !== r.scope_id ||
        next.started < r.started ||
        next.session_kind !== "main" ||
        next.branch_id === r.branch_id
      )
        continue;
      const path = await readSessionSnapshot(db, next.request_id);
      inspected++;
      if (
        !path?.anthropic ||
        path.scopeId !== p.scopeId ||
        describeAnthropicContinuity(path.messages).checkpoint !==
          p.outputCheckpoint
      )
        continue;
      if (marks.has(next.request_id)) {
        checks.push("ambiguous checkpoint");
        break;
      }
      join(r.branch_id, next.branch_id);
      marks.set(next.request_id, {
        id: next.request_id,
        kind: "continuation",
        checkpoint: p.outputCheckpoint,
      });
      break;
    }
  }
  for (const [id, members] of branches) {
    const target = root(id),
      move = target !== id;
    const picked = move
      ? members
      : members.filter((r) => marks.has(r.request_id));
    if (!picked.length) continue;
    const r = members[0];
    if (move && Number(r.request_count) !== members.length)
      checks.push("incomplete membership");
    const attached = new Set();
    for (const x of picked) {
      if (x.journal && (move || x.journal !== id))
        checks.push("journal mismatch");
      if (x.physical !== id) {
        if (x.redirect !== id) checks.push("unverified redirect");
        attached.add(x.physical);
      }
    }
    changes.push({
      group: r.session_group_key,
      scope: r.scope_id,
      from: id,
      to: target,
      attached: [...attached].sort(),
      ids: picked.map((x) => x.request_id),
      existing: picked.filter((x) => x.journal).map((x) => x.request_id),
      marks: picked.map((x) => marks.get(x.request_id)).filter(Boolean),
    });
  }
  return preview(
    changes,
    {
      summary: [...marks.values()].filter((v) => v.kind === "summary").length,
      continuation: [...marks.values()].filter((v) => v.kind === "continuation")
        .length,
    },
    checks,
    inspected,
  );
}
function preview(changes, counts, checks, inspected) {
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(changes))
    .digest("hex");
  console.log(
    JSON.stringify({
      inspected,
      segments: changes.length,
      requests: changes.reduce((n, r) => n + r.ids.length, 0),
      counts,
      relabeledOnly: changes.filter((r) => r.from === r.to).length,
      groups: new Set(changes.map((r) => r.group)).size,
      checks: checks.length,
      reasons: [...new Set(checks)],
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
      const existing = new Set(r.existing ?? []);
      if (existing.size && r.from !== r.to) {
        // A retry may bridge two already repaired subtrees. Keep the first
        // backup intact and append the exact state before this reassignment.
        assert.equal(r.kind, "response-retry");
        const history = await client.query(
          `
          UPDATE "LiteLLM_SessionContinuityRepairs" j SET
            prior_links=coalesce(j.prior_links,'[]'::jsonb)||jsonb_build_array(jsonb_build_object(
              'branch',l.branch_id,'kind',l.session_kind,'snapshot',l.snapshot_branch_id,
              'checkpoint',l.session_checkpoint,'redirect',p.logical_branch_id,'at',now())),
            new_branch_id=$3
          FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" p
             ON p.branch_id=coalesce(l.snapshot_branch_id,l.branch_id) AND p.session_key=l.session_group_key
          WHERE j.request_id=l.request_id AND l.request_id=ANY($1::text[]) AND l.branch_id=$2
            AND j.new_branch_id=$2 AND l.session_group_key=$4 AND p.scope_id=$5 AND l."endTime">=$6`,
          [[...existing], r.from, r.to, group, r.scope, since],
        );
        assert.equal(history.rowCount, existing.size);
      } else if (existing.size) {
        assert.equal(r.from, r.to);
        const checked = await client.query(
          `SELECT request_id FROM "LiteLLM_SessionContinuityRepairs"
          WHERE request_id=ANY($1::text[]) AND new_branch_id=$2 AND old_kind='main' FOR UPDATE`,
          [[...existing], r.from],
        );
        assert.equal(checked.rowCount, existing.size);
      }
      const newIds = r.ids.filter((id) => !existing.has(id));
      const backup = await client.query(
        `
    INSERT INTO "LiteLLM_SessionContinuityRepairs"
     (request_id,old_branch_id,new_branch_id,old_kind,old_snapshot,old_checkpoint,old_redirect)
    SELECT l.request_id,l.branch_id,$2,l.session_kind,l.snapshot_branch_id,l.session_checkpoint,b.logical_branch_id
    FROM "LiteLLM_SpendLogs" l JOIN "LiteLLM_SessionBranches" b
      ON b.branch_id=coalesce(l.snapshot_branch_id,l.branch_id) AND b.session_key=l.session_group_key
    WHERE l.branch_id=$1 AND l.session_group_key=$3 AND l.request_id=ANY($4::text[]) AND l."endTime">=$5`,
        [r.from, r.to, group, newIds, since],
      );
      assert.equal(backup.rowCount, newIds.length);
      if (r.from !== r.to) {
        const redirect = await client.query(
          `
    UPDATE "LiteLLM_SessionBranches" b SET logical_branch_id=t.branch_id
    FROM "LiteLLM_SessionBranches" t WHERE b.branch_id=$1 AND t.branch_id=$2
      AND b.scope_id=$3 AND b.session_key=$4 AND b.scope_id=t.scope_id AND b.session_key=t.session_key
      AND t.logical_branch_id IS NULL AND b.logical_branch_id IS NULL AND b.request_count=$5`,
          [r.from, r.to, r.scope, group, r.ids.length],
        );
        assert.equal(redirect.rowCount, 1);
        if (r.attached?.length) {
          const flattened = await client.query(
            `
           UPDATE "LiteLLM_SessionBranches" SET logical_branch_id=$2
           WHERE branch_id=ANY($1::text[]) AND session_key=$3 AND scope_id=$4
           AND logical_branch_id=$5 AND request_count=0`,
            [r.attached, r.to, group, r.scope, r.from],
          );
          assert.equal(flattened.rowCount, r.attached.length);
        }
      }
      const marks = r.marks ?? [
        { id: r.first, kind: r.kind, checkpoint: r.checkpoint ?? null },
      ];
      const changed = await client.query(
        `
    UPDATE "LiteLLM_SpendLogs" l SET snapshot_branch_id=CASE WHEN l.session_kind='internal' THEN l.snapshot_branch_id
      ELSE COALESCE(l.snapshot_branch_id,l.branch_id) END,branch_id=$2,
       session_kind=COALESCE(mark.kind,l.session_kind),
       session_checkpoint=CASE WHEN mark.id IS NOT NULL THEN mark.checkpoint ELSE l.session_checkpoint END
    FROM unnest($3::text[]) AS input(id)
    LEFT JOIN jsonb_to_recordset($4::jsonb) mark(id text,kind text,checkpoint text) USING(id)
    WHERE l.request_id=input.id AND l.branch_id=$1 AND l.session_group_key=$5`,
        [r.from, r.to, r.ids, JSON.stringify(marks), group],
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
  const messages = args[0] === "--anthropic";
  const embedded = args[0] === "--anthropic-tails";
  if (messages || embedded) args.shift();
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
    const result = await (
      embedded ? planEmbedded : messages ? planMessages : plan
    )(client);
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
module.exports = { plan, planMessages, planEmbedded, apply };
