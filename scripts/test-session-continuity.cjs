/**
 * 内存 PostgreSQL 会话连续性回归测试，不读取数据库配置。
 * 安装方式见 test-session-prefixes.cjs。
 * NODE_PATH=<临时目录>/node_modules node scripts/test-session-continuity.cjs
 */
require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const { sql } = require("drizzle-orm");
const { collectSpendLogBlocks } = require("../src/spend/SpendLogBlocks");
const { buildSessionPath } = require("../src/spend/sessionBranch");
const {
  assignSessionBranch,
} = require("../src/repositories/SessionBranchRepository");

const user = (content) => ({ role: "user", content });
const assistant = (content) => ({ role: "assistant", content });
const tool = (content) => ({ role: "tool", tool_call_id: "call-1", content });
const response = (content) => ({ choices: [{ message: assistant(content) }] });

async function setup(pg) {
  await pg.exec(`CREATE TABLE "LiteLLM_SpendLogs" (
    request_id text PRIMARY KEY, session_id text NOT NULL, metadata jsonb,
    session_group_key text GENERATED ALWAYS AS ('s:' || session_id) STORED,
    "startTime" timestamp NOT NULL, "endTime" timestamp NOT NULL,
    api_key text NOT NULL, "user" text, team_id text, organization_id text, end_user text,
    status text default 'success',call_type text, messages jsonb, proxy_server_request jsonb, response jsonb
  );`);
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

function prepare(group, id, messages, options = {}) {
  const row = {
    request_id: id,
    groupKey: "s:" + group,
    api_key: options.owner ?? "owner",
    user: "user",
    team_id: "team",
    organization_id: null,
    end_user: null,
    call_type: options.callType ?? "acompletion",
    messages,
    proxy_server_request: options.proxy ?? {
      headers: { "user-agent": "deepseek-harness/1" },
      body: { messages },
    },
    response: options.response ?? response(options.answer ?? "answer"),
  };
  const encoded = collectSpendLogBlocks({
    messages,
    proxyServerRequest: row.proxy_server_request,
  });
  const started = performance.now();
  const path = buildSessionPath(
    row,
    options.cold ? undefined : encoded.messages,
  );
  const buildMs = performance.now() - started;
  assert.ok(path, "Missing input path for " + id);
  return { row, path, buildMs, start: options.start };
}

async function verify(pg) {
  const trace = [];
  const db = drizzle(pg, {
    logger: {
      logQuery(query, params) {
        if (query.includes("litellm_assign_snapshot"))
          trace.push(Buffer.byteLength(JSON.stringify(params)));
      },
    },
  });
  const rows = async (query, args = []) => (await pg.query(query, args)).rows;
  const detail = async (id) =>
    (
      await rows(
        `SELECT branch_id, snapshot_branch_id, session_kind, session_checkpoint
    FROM "LiteLLM_SpendLogs" WHERE request_id=$1`,
        [id],
      )
    )[0];
  const branch = async (id) =>
    (
      await rows(
        `SELECT branch_id, parent_branch_id, head_depth, base_depth, request_count, last_request_id
    FROM "LiteLLM_SessionBranches" WHERE branch_id=$1`,
        [id],
      )
    )[0];
  const prefixCount = async (group) =>
    (
      await rows(
        `SELECT count(*)::int AS n FROM "LiteLLM_SessionPrefixes"
    JOIN "LiteLLM_SessionBranches" USING(branch_id) WHERE session_key=$1`,
        ["s:" + group],
      )
    )[0].n;
  let tick = 0;
  let assignMs;
  async function settle({ row, path, start }) {
    const time = new Date(
      Date.UTC(2026, 11, 24, 0, 0, start ?? ++tick),
    ).toISOString();
    trace.length = 0;
    const logical = await db.transaction(async (tx) => {
      await tx.execute(sql`INSERT INTO "LiteLLM_SpendLogs"(request_id, session_id, "startTime", "endTime",
        api_key, "user", team_id, organization_id, end_user, call_type, messages, metadata, proxy_server_request, response)
        VALUES (${row.request_id}, ${row.groupKey.slice(2)}, ${time}::timestamp, ${time}::timestamp,
          ${row.api_key}, ${row.user}, ${row.team_id}, ${row.organization_id}, ${row.end_user}, ${row.call_type},
          ${JSON.stringify(row.messages)}::jsonb, ${JSON.stringify({ session_group_key: row.groupKey })}::jsonb,
          ${JSON.stringify(row.proxy_server_request)}::jsonb, ${JSON.stringify(row.response)}::jsonb)`);
      const begin = performance.now();
      const assigned = await assignSessionBranch(tx, row.request_id, path);
      assignMs = performance.now() - begin;
      return assigned;
    });
    const saved = await detail(row.request_id);
    assert.equal(
      logical,
      saved.branch_id,
      "returned branch must identify the logical conversation",
    );
    return saved;
  }

  // 同一会话在原生 WS、HTTP、compact 之间切换。压缩源和还原后的新快照可乱序结算。
  for (const late of [false, true]) {
    const group = late ? "codex-late" : "codex-normal";
    const session = (name, items, route, start, output = [], owner = "owner") =>
      prepare(group, group + "-" + name, items, {
        callType: route === "/responses" ? "aresponses" : "acompletion",
        proxy: {
          url: route,
          headers: { "user-agent": "codex-cli" },
          body: { input: items, instructions: "base" },
        },
        response: { output },
        start,
        owner,
      });
    const firstInput = [
      user("task"),
      { type: "function_call", name: "read", call_id: "a", arguments: "{}" },
    ];
    const nextInput = [
      ...firstInput,
      { type: "function_call_output", call_id: "a", output: "ok" },
      user("go"),
    ];
    const first = await settle(
      session("ws", firstInput, "/backend-api/codex/responses", 1),
    );
    const second = await settle(session("http", nextInput, "/responses", 2));
    assert.equal(second.branch_id, first.branch_id);
    const capsule = {
      type: "compaction",
      encrypted_content: "test-checkpoint",
    };
    const compressed = [
      ...Array.from({ length: 18 }, (_, n) => user(String(n))),
      capsule,
      user("next"),
    ];
    const source = session(
      "compact",
      nextInput,
      late ? "/v1/responses/compact" : "/backend-api/codex/responses/compact",
      3,
      [capsule, assistant("done")],
    );
    const resumed = session("continuation", compressed, "/v1/responses", 4);
    if (late) await settle(resumed);
    const compact = await settle(source);
    assert.equal(compact.session_kind, "compact");
    assert.equal(compact.branch_id, first.branch_id);
    assert.ok(compact.session_checkpoint);
    if (!late) await settle(resumed);
    const landed = await detail(resumed.row.request_id);
    assert.equal(landed.session_kind, "continuation");
    assert.equal(landed.branch_id, first.branch_id);
    assert.equal(landed.session_checkpoint, compact.session_checkpoint);
    const more = await settle(
      session("append", [...compressed, assistant("ok")], "/v1/responses", 5),
    );
    assert.equal(more.branch_id, first.branch_id);
    const unrelated = await settle(
      session("other", compressed, "/v1/responses", 6, [], "other"),
    );
    assert.notEqual(unrelated.branch_id, first.branch_id);
    const edited = await settle(
      session(
        "edit",
        [...compressed.slice(0, -1), user("different")],
        "/v1/responses",
        7,
      ),
    );
    assert.notEqual(
      edited.branch_id,
      first.branch_id,
      "an old checkpoint must not collapse a later edit",
    );
    const standalone = await settle(
      session("unknown", [user("unrelated")], "/v1/responses/compact", 8),
    );
    assert.equal(standalone.session_kind, "compact");
    assert.equal(standalone.session_checkpoint, null);
    assert.notEqual(standalone.branch_id, first.branch_id);
  }

  // 用真实块编码产生缓存键。热追加只传尾部，缓存失效仍能由持久前缀找回原分支。
  const history = Array.from({ length: 1024 }, (_, i) =>
    i % 2 ? assistant(String(i)) : user(String(i)),
  );
  const first = await settle(prepare("long", "first", history));
  assert.ok(first.branch_id);
  assert.equal(first.snapshot_branch_id, first.branch_id);
  const coldBytes = trace[0];
  const longer = [...history, user("one")];
  const hot = prepare("long", "hot", longer);
  assert.equal(hot.path.anchorDepth, history.length);
  assert.equal((await settle(hot)).branch_id, first.branch_id);
  assert.equal(trace.length, 1);
  const hotBytes = trace[0];
  assert.ok(
    hotBytes < coldBytes / 10,
    "hot append still sends the full prefix vector",
  );
  const cold = prepare("long", "cold", longer, { cold: true });
  assert.equal(cold.path.anchorDepth, 0);
  assert.equal((await settle(cold)).branch_id, first.branch_id);
  assert.equal(
    (await settle(prepare("long", "repeat", longer))).branch_id,
    first.branch_id,
  );
  await db.transaction((tx) => assignSessionBranch(tx, "hot", hot.path));
  assert.equal((await branch(first.branch_id)).request_count, 4);
  assert.equal(await prefixCount("long"), longer.length);

  // 两个请求在同一个头上预计算，落库顺序相反。后写方必须重新探测，不能覆盖先写方。
  const left = prepare("long", "left", [...longer, assistant("left")]);
  const right = prepare("long", "right", [...longer, assistant("right")]);
  assert.equal(left.path.anchorDepth, longer.length);
  assert.equal(right.path.anchorDepth, longer.length);
  assert.equal((await settle(right)).branch_id, first.branch_id);
  const fork = await settle(left);
  assert.notEqual(fork.branch_id, first.branch_id);
  assert.equal(
    (await branch(fork.branch_id)).parent_branch_id,
    first.branch_id,
  );
  assert.equal((await branch(fork.branch_id)).base_depth, longer.length);
  assert.equal(await prefixCount("long"), longer.length + 2);
  const changed = [...history];
  changed[10] = user("edited old history");
  const edited = await settle(prepare("long", "edited", changed));
  assert.notEqual(edited.branch_id, first.branch_id);
  assert.equal((await branch(edited.branch_id)).base_depth, 10);

  // 进程缓存见过尚未提交的请求，数据库里却没有相应的锚点。
  prepare("absent", "never-committed", history);
  const missing = prepare("absent", "missing-anchor", longer);
  assert.equal(missing.path.anchorDepth, history.length);
  assert.ok((await settle(missing)).branch_id);
  assert.equal(await prefixCount("absent"), longer.length);

  const initial = [user("run"), assistant("tool request")];
  const marker = "\n\n[... tool result middle pruned ...]\n\n";
  const full = [...initial, tool("head" + "middle".repeat(1200) + "tail")];
  const shorter = [
    ...initial,
    tool("head" + marker + "tail"),
    assistant("done"),
    user("continue"),
  ];
  const unpruned = await settle(prepare("tools", "full", full));
  const pruned = await settle(prepare("tools", "pruned", shorter));
  assert.equal(
    pruned.branch_id,
    unpruned.branch_id,
    "verified tool clipping should preserve the logical branch",
  );
  assert.notEqual(pruned.snapshot_branch_id, unpruned.snapshot_branch_id);
  const next = await settle(
    prepare("tools", "after-pruning", [...shorter, assistant("next")]),
  );
  assert.equal(next.branch_id, unpruned.branch_id);
  assert.equal(next.snapshot_branch_id, pruned.snapshot_branch_id);
  const mutated = await settle(
    prepare("tools", "mutated", [
      ...initial,
      tool("changed" + marker + "tail"),
      user("continue"),
    ]),
  );
  assert.notEqual(mutated.branch_id, unpruned.branch_id);

  const task = [user("task"), assistant("step"), user("continue")];
  const base = await settle(prepare("summary", "base", task));
  const summaryText = "first line\nsecond line";
  const instruction = user(
    "You are performing a CONTEXT CHECKPOINT COMPACTION.\nOutput only the checkpoint text: do not call any tool.",
  );
  const suggestion = user(
    '请根据上面的对话，给出最多 2 条我接下来最可能发送的消息候选，按可能性从高到低排列。\n只输出 JSON：{"suggestions":["候选一","候选二"]}',
  );
  const suggested = await settle(
    prepare("summary", "suggest", [...task, suggestion]),
  );
  assert.equal(suggested.session_kind, "suggestion");
  assert.equal(suggested.branch_id, base.branch_id);
  const summary = await settle(
    prepare("summary", "summarize", [...task, instruction], {
      answer: summaryText,
    }),
  );
  assert.equal(summary.session_kind, "summary");
  assert.equal(summary.branch_id, base.branch_id);
  assert.ok(summary.session_checkpoint);
  assert.equal((await branch(base.branch_id)).last_request_id, "base");
  assert.equal(await prefixCount("summary"), task.length);
  const summaryMessage = (text) =>
    user(
      "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context.\n<compacted-summary>\n" +
        text +
        "\n</compacted-summary>",
    );
  const checkpoint = [summaryMessage(summaryText), user("continue task")];
  const following = await settle(prepare("summary", "resume", checkpoint));
  assert.equal(following.branch_id, base.branch_id);
  assert.notEqual(following.snapshot_branch_id, base.snapshot_branch_id);
  const extended = await settle(
    prepare("summary", "extended", [...checkpoint, assistant("another step")]),
  );
  assert.equal(extended.branch_id, base.branch_id);
  const other = await settle(
    prepare("summary", "other", checkpoint, { owner: "different-owner" }),
  );
  assert.notEqual(other.branch_id, base.branch_id);
  const unrelated = await settle(
    prepare("summary", "unknown", [
      summaryMessage("unrelated content"),
      user("continue task"),
    ]),
  );
  assert.notEqual(unrelated.branch_id, base.branch_id);

  // 摘要所属请求晚于续接结算，逻辑重定向必须覆盖已进入同一快照的后续追加。
  const delayed = await settle(prepare("late", "old", task, { start: 30 }));
  const resume = await settle(
    prepare("late", "new", checkpoint, { start: 32 }),
  );
  assert.notEqual(resume.branch_id, delayed.branch_id);
  await settle(
    prepare("late", "later", [...checkpoint, assistant("next")], { start: 33 }),
  );
  await settle(
    prepare("late", "late-summary", [...task, instruction], {
      answer: summaryText,
      start: 31,
    }),
  );
  assert.equal((await detail("new")).branch_id, delayed.branch_id);
  assert.equal((await detail("later")).branch_id, delayed.branch_id);
  assert.equal(
    (await detail("new")).snapshot_branch_id,
    resume.snapshot_branch_id,
  );

  // 原组仍有其他请求时，迁组也必须清除物理快照和摘要，重放不能沿用旧归属。
  await pg.exec(`UPDATE "LiteLLM_SpendLogs" SET session_id='moved',
    metadata='{"session_group_key":"s:moved"}' WHERE request_id='resume'`);
  assert.deepEqual(await detail("resume"), {
    branch_id: null,
    snapshot_branch_id: null,
    session_checkpoint: null,
    session_kind: "main",
  });
  const moved = prepare("moved", "resume", checkpoint);
  await db.transaction((tx) => assignSessionBranch(tx, "resume", moved.path));
  const reassigned = await detail("resume");
  assert.ok(reassigned.branch_id);
  assert.notEqual(reassigned.branch_id, base.branch_id);
  assert.notEqual(reassigned.snapshot_branch_id, following.snapshot_branch_id);

  // 记录已编码消息到路径、仓储调用两段耗时。内存 PostgreSQL 只用于本机对照，不设绝对延迟门槛。
  const stats = (values) => {
    const ordered = values.slice().sort((a, b) => a - b);
    const p = (q) =>
      Number(ordered[Math.ceil(q * ordered.length) - 1].toFixed(3));
    return { p50: p(0.5), p95: p(0.95) };
  };
  const metrics = [];
  for (const size of [128, 1024, 4096]) {
    const group = "perf-" + size;
    const sample = Array.from({ length: size }, (_, i) =>
      i % 2 ? assistant(String(i)) : user(String(i)),
    );
    const perf = await settle(prepare(group, group + "-initial", sample));
    const js = [],
      database = [],
      fullJs = [],
      fullDatabase = [];
    for (let i = 0; i < 20; i++) {
      sample.push(user("append-" + i));
      const step = prepare(group, group + "-hot-" + i, sample);
      assert.equal(step.path.anchorDepth, sample.length - 1);
      assert.equal((await settle(step)).branch_id, perf.branch_id);
      assert.equal(trace.length, 1);
      assert.ok(trace[0] < coldBytes / 10);
      js.push(step.buildMs);
      database.push(assignMs);
      const fullPath = prepare(group, group + "-cold-" + i, sample, {
        cold: true,
      });
      assert.equal((await settle(fullPath)).branch_id, perf.branch_id);
      assert.equal(fullPath.path.anchorDepth, 0);
      fullJs.push(fullPath.buildMs);
      fullDatabase.push(assignMs);
    }
    assert.equal(await prefixCount(group), sample.length);
    metrics.push({
      size,
      samples: js.length,
      hotBuildMs: stats(js),
      hotAssignMs: stats(database),
      uncachedBuildMs: stats(fullJs),
      fullReplayMs: stats(fullDatabase),
    });
  }
  console.log(JSON.stringify({ coldBytes, hotBytes, metrics }));
  // 旁路请求交错时，最近的主请求属于 B，而维护指令前的消息序列属于 A。
  const pathA = [user("root"), assistant("choose"), user("option A")];
  const pathB = [user("root"), assistant("choose"), user("option B")];
  const a = await settle(prepare("interleaved", "A", pathA, { start: 1000 }));
  const b = await settle(prepare("interleaved", "B", pathB, { start: 1001 }));
  assert.notEqual(a.branch_id, b.branch_id);
  const aSummary = await settle(
    prepare("interleaved", "A-summary", [...pathA, instruction], {
      answer: summaryText,
      start: 1002,
    }),
  );
  assert.equal(
    aSummary.branch_id,
    a.branch_id,
    "summary must follow its exact source instead of the most recent sibling",
  );
  const aSuggestion = await settle(
    prepare(
      "interleaved",
      "A-suggestion",
      [...pathA, assistant("answer"), suggestion],
      { start: 1003 },
    ),
  );
  assert.equal(
    aSuggestion.branch_id,
    a.branch_id,
    "the last answer before a suggestion is absent from the earlier input snapshot",
  );
  assert.equal(
    (
      await settle(
        prepare("interleaved", "A-next", checkpoint, { start: 1004 }),
      )
    ).branch_id,
    a.branch_id,
  );

  assert.deepEqual(
    await rows(`SELECT b.branch_id FROM "LiteLLM_SessionBranches" b
    LEFT JOIN "LiteLLM_SpendLogs" l ON l.branch_id=b.branch_id
    GROUP BY b.branch_id HAVING count(l.request_id) <> b.request_count`),
    [],
  );
  console.log(
    "Session append, cold fallback, stale anchor, fork, pruning, auxiliary calls, checkpoint, scope and migration passed.",
  );
}
async function main() {
  const pg = new PGlite();
  try {
    await setup(pg);
    await verify(pg);
  } finally {
    await pg.close();
  }
}
main().catch((error) => {
  console.error(
    error.message,
    error.cause?.message ?? "",
    error.stack
      ?.split("\n")
      .filter((line) => line.includes("test-session-continuity.cjs"))
      .join("\n"),
  );
  process.exitCode = 1;
});
