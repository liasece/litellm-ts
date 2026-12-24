/** 独立 PostgreSQL 验证。使用 test-session-prefixes.cjs 的 Node 环境，先构建后端。 */
const assert = require("node:assert/strict");
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const { readFileSync } = require("node:fs");
const {
  planMessages,
  planEmbedded,
  apply,
} = require("./reconcile-session-continuity.cjs");
const { buildSessionPath } = require("../dist/spend/sessionBranch");
const { collectSpendLogBlocks } = require("../dist/spend/SpendLogBlocks");
const {
  assignSessionBranch,
} = require("../dist/repositories/SessionBranchRepository");
const user = (content) => ({ role: "user", content });
const text = (text) => ({ type: "text", text });
const start = [
  user("review"),
  {
    role: "assistant",
    content: [{ type: "tool_use", id: "id1", name: "read", input: {} }],
  },
];
const tool = {
  type: "tool_result",
  tool_use_id: "id1",
  content: "original value",
};
const source = [...start, user([tool])];
const task = text(
  "Your task is to create a detailed summary of the conversation so far. Your summary should include the facts. <analysis>...</analysis><summary>...</summary> Please provide your summary based on the conversation so far.",
);
const compact = [...start, user([tool, task])];
const response = {
  stop_reason: "end_turn",
  content: [text("<analysis>notes</analysis><summary>exact summary</summary>")],
};
const resumed = [
  user(
    "This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\nSummary:\nexact summary\n\nIf you need specific details from before compaction (notes), read the full transcript at: /tmp/example.jsonl\n\nContinue the conversation from where it left off without asking the user any questions, as if the break never happened.",
  ),
];

async function verify(pg) {
  const db = drizzle(pg);
  const client = {
    query: async (...args) => {
      const result = await pg.query(...args);
      return { ...result, rowCount: result.affectedRows || result.rows.length };
    },
  };
  await pg.exec(`CREATE TABLE "LiteLLM_SpendLogs"(request_id text primary key,session_id text,
 session_group_key text generated always as ('s:'||session_id) stored,metadata jsonb,
 "startTime" timestamp,"endTime" timestamp,status text,call_type text default 'amessages',api_key text,"user" text,
 team_id text,organization_id text,end_user text,messages jsonb,proxy_server_request jsonb,response jsonb,spend float default 1.25);`);
  await pg.exec(
    'CREATE TABLE "LiteLLM_SpendLogBlocks"(block_id text PRIMARY KEY, payload jsonb)',
  );
  for (const file of [
    "0030_session_branches",
    "0031_session_prefixes",
    "0033_session_continuity",
    "0034_session_repair_history",
  ])
    await pg.transaction((tx) =>
      tx.exec(readFileSync("drizzle/" + file + ".sql", "utf8")),
    );
  const detail = async (id) =>
    (
      await pg.query(
        'select branch_id,session_kind,session_checkpoint from "LiteLLM_SpendLogs" where request_id=$1',
        [id],
      )
    ).rows[0];
  const add = async (
    g,
    n,
    messages,
    {
      restart = false,
      disconnected = false,
      legacy = false,
      owner = "owner",
      status = "success",
      answer = {},
      system = "base",
    } = {},
  ) => {
    const id = g + n,
      groupKey = "s:" + g;
    const proxy = { url: "/v1/messages", body: { system, messages } };
    const at = new Date(Date.UTC(2026, 11, 24, 4, 0, n)).toISOString();
    await pg.query(
      `INSERT INTO "LiteLLM_SpendLogs"(request_id,session_id,"startTime","endTime",api_key,status,messages,proxy_server_request,response,metadata) VALUES ($1,$2,$3,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        g,
        at,
        owner,
        status,
        ...[
          messages,
          proxy,
          answer,
          {
            session_group_key: groupKey,
            ...(restart ? { termination_reason: "server_restart" } : {}),
            ...(disconnected
              ? { termination_reason: "client_disconnected" }
              : {}),
          },
        ].map((v) => JSON.stringify(v)),
      ],
    );
    const row = {
      request_id: id,
      groupKey,
      call_type: legacy ? "acompletion" : "amessages",
      api_key: owner,
      status,
      messages,
      response: answer,
      proxy_server_request: legacy ? { body: proxy.body } : proxy,
    };
    const encoded = collectSpendLogBlocks({
      messages,
      proxyServerRequest: proxy,
    });
    const path = buildSessionPath(row, encoded.messages);
    assert.deepEqual(path.prefixes, buildSessionPath(row).prefixes);
    await db.transaction((tx) => assignSessionBranch(tx, id, path));
    return detail(id);
  };
  for (const g of ["normal", "late"]) {
    const base = await add(g, 1, source);
    const retry = await add(g, 2, compact, {
      status: "aborted",
      answer: response,
    });
    assert.equal(retry.session_kind, "summary");
    assert.equal(retry.session_checkpoint, null);
    assert.equal(retry.branch_id, base.branch_id);
    if (g === "late") {
      const early = await add(g, 4, resumed);
      assert.notEqual(early.branch_id, base.branch_id);
      await add(g, 5, [
        ...resumed,
        { role: "assistant", content: "next" },
        user("keep going"),
      ]);
    }
    const sum = await add(g, 3, compact, { answer: response });
    assert.equal(sum.branch_id, base.branch_id);
    if (g === "normal") await add(g, 4, resumed);
    assert.deepEqual(await detail(g + 4), {
      ...sum,
      session_kind: "continuation",
    });
    if (g === "late")
      assert.equal((await detail(g + 5)).branch_id, base.branch_id);
    assert.notEqual(
      (await add(g, 6, resumed, { owner: "other" })).branch_id,
      base.branch_id,
    );
    assert.notEqual(
      (
        await add(g, 7, [
          ...start,
          user([{ ...tool, content: "changed result" }]),
        ])
      ).branch_id,
      base.branch_id,
    );
    assert.notEqual(
      (
        await add(g, 8, [
          user(resumed[0].content.replace("exact summary", "tampered")),
        ])
      ).branch_id,
      base.branch_id,
    );
  }
  const savedReply = {
    role: "assistant",
    content: [text("exact prior output")],
  };
  const systemBase = await add("settings", 1, source, {
    answer: savedReply,
    system: [text("agent"), text("older")],
  });
  const continued = await add(
    "settings",
    2,
    [...source, savedReply, user("next")],
    { system: [text("agent"), text("newer")] },
  );
  assert.equal(continued.branch_id, systemBase.branch_id);
  assert.equal(continued.session_kind, "prune");
  const changed = await add(
    "settings",
    3,
    [
      ...source,
      { role: "assistant", content: [text("different")] },
      user("next"),
    ],
    { system: [text("agent"), text("latest")] },
  );
  assert.notEqual(changed.branch_id, systemBase.branch_id);
  const before = await add("history", 1, source, { legacy: true });
  await add("history", 2, compact, { legacy: true, status: "aborted" });
  await add("history", 3, compact, { legacy: true, answer: response });
  await add("history", 4, resumed, { legacy: true });
  await add("history", 5, [...resumed, user("new")], { legacy: true });
  // A live continuation may already have its own linked snapshot. A one-hop
  // redirect must survive history repair and its previous target must be journaled.
  const prior = (await detail("history5")).branch_id;
  const active = await add(
    "history",
    7,
    [...resumed, user("new"), user("next")],
    { system: "different" },
  );
  await pg.query(
    'UPDATE "LiteLLM_SessionBranches" SET logical_branch_id=$2 WHERE branch_id=$1',
    [active.branch_id, prior],
  );
  await pg.query(
    `UPDATE "LiteLLM_SpendLogs" SET branch_id=$1,session_kind='prune' WHERE request_id='history7'`,
    [prior],
  );
  const plan = await planMessages(client, db);
  assert.equal(plan.checks.length, 0);
  assert.deepEqual(
    plan.changes.map((v) => v.kind),
    ["summary", "continuation"],
  );
  assert.equal((await planMessages(client, db)).fingerprint, plan.fingerprint);
  await apply(client, plan.changes);
  for (let n = 2; n <= 5; n++)
    assert.equal((await detail("history" + n)).branch_id, before.branch_id);
  assert.equal((await detail("history2")).session_checkpoint, null);
  assert.equal((await detail("history3")).session_kind, "summary");
  assert.equal((await detail("history4")).session_kind, "continuation");
  assert.equal((await planMessages(client, db)).changes.length, 0);
  assert.equal(
    (
      await pg.query(
        'select count(*)::int n from "LiteLLM_SessionContinuityRepairs"',
      )
    ).rows[0].n,
    5,
  );
  const saved = await pg.query(
    `SELECT j.old_redirect,b.logical_branch_id FROM "LiteLLM_SessionContinuityRepairs" j JOIN "LiteLLM_SessionBranches" b ON b.branch_id=j.old_snapshot WHERE j.request_id='history7'`,
  );
  assert.equal(saved.rows[0].old_redirect, prior);
  assert.equal(saved.rows[0].logical_branch_id, before.branch_id);
  assert.equal(
    (await add("history", 6, [...resumed, user("new"), user("continued")]))
      .branch_id,
    before.branch_id,
  );

  // A summary at the tail of a branch is not its first request.
  const old = await add("embedded", 1, start, { legacy: true });
  await add("embedded", 2, compact, { legacy: true, answer: response });
  await add("embedded", 3, resumed, { legacy: true });
  const post = { role: "system", content: "keep this instruction" };
  const anchor = await add("trailing", 1, [...source, post], { legacy: true });
  await add("trailing", 2, [...compact, post], {
    legacy: true,
    answer: response,
  });
  await add("trailing", 3, resumed, { legacy: true });
  const extra = await planEmbedded(client, db);
  assert.deepEqual(extra.checks, []);
  await apply(client, extra.changes);
  for (const [id, origin] of [
    ["embedded", old],
    ["trailing", anchor],
  ]) {
    assert.equal((await detail(id + 2)).session_kind, "summary");
    assert.equal((await detail(id + 3)).session_kind, "continuation");
    assert.equal((await detail(id + 3)).branch_id, origin.branch_id);
  }
  assert.equal((await planEmbedded(client, db)).changes.length, 0);
  const live = await add("live", 1, [...source, post]);
  assert.equal(
    (await add("live", 2, [...compact, post], { answer: response })).branch_id,
    live.branch_id,
  );
  assert.notEqual(
    (
      await add(
        "live",
        3,
        [...compact, { role: "system", content: "different policy" }],
        { answer: response },
      )
    ).branch_id,
    live.branch_id,
  );
  const instructions = [text("rules"), text("environment"), text("old")];
  const changedInstructions = [...instructions.slice(0, 2), text("changed")];
  const sections = "part A ".repeat(45) + "\n\n" + "part B ".repeat(45);
  const first = user([
    { ...text(sections), cache_control: { type: "ephemeral" } },
  ]);
  const newTurn = [
    user(sections),
    { role: "assistant", content: [text("No response requested.")] },
    user([text("retry\n\n" + sections)]),
  ];
  for (const legacy of [false, true]) {
    const name = legacy ? "resume-history" : "resume-live";
    const root = await add(name, 1, [first], {
      system: instructions,
      status: "aborted",
      disconnected: true,
      legacy,
    });
    await add(name, 2, newTurn, { system: changedInstructions, legacy });
    if (legacy) {
      const retry = await planMessages(client, db);
      assert.deepEqual(retry.checks, []);
      assert.equal(retry.changes.length, 1);
      await apply(client, retry.changes);
    }
    const saved = await detail(name + 2);
    assert.equal(saved.branch_id, root.branch_id);
    assert.equal(saved.session_kind, "resume");
  }
  const instruction = text(
    "Your response was cut off. Resume directly from where it stopped. No recap. Do not repeat the request from the start.",
  );
  const retried = [...start, user([tool, instruction])];
  const initial = await add("interrupted", 1, source, {
    status: "aborted",
    restart: true,
  });
  assert.equal(
    (await add("interrupted", 2, retried)).branch_id,
    initial.branch_id,
  );
  const original = await add("past", 1, source, {
    legacy: true,
    status: "aborted",
    restart: true,
  });
  const previous = await add("past", 2, retried, { legacy: true });
  await add("past", 3, [...retried, user("new work")], { legacy: true });
  await pg.query(
    `insert into "LiteLLM_SessionContinuityRepairs"(request_id,old_branch_id,new_branch_id,old_kind) values('past3','original',$1,'main')`,
    [previous.branch_id],
  );
  const repeated = await planMessages(client, db);
  assert.deepEqual(repeated.checks, []);
  assert.deepEqual(
    repeated.changes.map((c) => c.kind),
    ["response-retry"],
  );
  await apply(client, repeated.changes);
  const mapping = (
    await pg.query(
      `select old_branch_id,new_branch_id,prior_links->0->>'branch' prior from "LiteLLM_SessionContinuityRepairs" where request_id='past3'`,
    )
  ).rows[0];
  assert.deepEqual(mapping, {
    old_branch_id: "original",
    new_branch_id: original.branch_id,
    prior: previous.branch_id,
  });
  assert.equal((await detail("past3")).branch_id, original.branch_id);
  assert.equal((await planMessages(client, db)).changes.length, 0);
}
const pg = new PGlite();
verify(pg)
  .then(() =>
    console.log(
      "Messages source, retries, late checkpoint, isolation and historical repair passed.",
    ),
  )
  .catch((e) => {
    console.error(e.message, e.cause?.message, e.stack?.split("\n").slice(-4));
    process.exitCode = 1;
  })
  .finally(() => pg.close());
