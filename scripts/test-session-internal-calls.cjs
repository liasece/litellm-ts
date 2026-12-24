/**
 * 直接运行仓储 SQL，数据库只用内存，安装方式见 test-session-prefixes.cjs。
 * NODE_PATH=<临时目录>/node_modules node scripts/test-session-internal-calls.cjs
 */
require("ts-node/register/transpile-only");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { drizzle } = require("drizzle-orm/pglite");
const {
  attachInternalCalls,
} = require("../src/repositories/SessionInternalCallRepository");

async function verify(pg) {
  const db = drizzle(pg);
  const migration = (file) =>
    readFileSync(join(__dirname, "..", "drizzle", file), "utf8");
  const rows = async (query, args = []) => (await pg.query(query, args)).rows;
  const add = async (id, options = {}) => {
    const {
      parent,
      group = "main",
      kind = parent ? "internal" : "main",
      marker = "builtin_capability",
      omitGroup = false,
      team = null,
      org = null,
      user = "u",
      endUser = null,
      credential = "owner",
    } = options;
    const metadata = {
      ...(omitGroup ? {} : { session_group_key: "s:" + group }),
      ...(parent
        ? { internal_call_type: marker, parent_request_id: parent }
        : {}),
    };
    await pg.query(
      `INSERT INTO "LiteLLM_SpendLogs"
			(request_id, session_id, metadata, session_kind, api_key, team_id, organization_id, "user", end_user)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [
        id,
        group,
        JSON.stringify(metadata),
        kind,
        credential,
        team,
        org,
        user,
        endUser,
      ],
    );
  };
  const assign = (request, branch) =>
    rows(
      `SELECT litellm_assign_branch($1,'s:main','scope',ARRAY[$2::text],$2)`,
      [request, branch],
    );
  const attach = (parent, children) =>
    db.transaction((tx) => attachInternalCalls(tx, parent, children));
  const members = async (branch) => {
    const ids = await rows(
      `SELECT request_id FROM "LiteLLM_SpendLogs" WHERE branch_id=$1 ORDER BY request_id`,
      [branch],
    );
    const [summary] = await rows(
      `SELECT request_count, head_depth, last_request_id FROM "LiteLLM_SessionBranches" WHERE branch_id=$1`,
      [branch],
    );
    assert.equal(summary.request_count, ids.length);
    assert.equal(summary.head_depth, 1);
    assert.equal(summary.last_request_id, "parent");
    return ids.map((row) => row.request_id);
  };
  await pg.exec(`CREATE TABLE "LiteLLM_SpendLogs" (
		request_id text PRIMARY KEY, "startTime" timestamp NOT NULL DEFAULT now(), metadata jsonb,
		session_id text NOT NULL, session_group_key text GENERATED ALWAYS AS ('s:' || session_id) STORED,
		api_key text, team_id text, organization_id text, "user" text, end_user text,
		session_kind text NOT NULL DEFAULT 'main'
	);`);
  await pg.exec(migration("0030_session_branches.sql"));
  await pg.transaction(async (tx) =>
    tx.exec(migration("0031_session_prefixes.sql")),
  );

  // 工具先结束时不建根。到达的父请求只接收本组、同归属的可信网关调用。
  await add("child-1", { parent: "parent" });
  assert.equal(await attach("parent", ["child-1"]), 0);
  assert.deepEqual(
    await rows('SELECT branch_id FROM "LiteLLM_SessionBranches"'),
    [],
  );
  const excluded = {
    legacy: { kind: "main" },
    otherTeam: { team: "t" },
    otherOrg: { org: "org" },
    otherUser: { user: "u2" },
    endUser: { endUser: "other" },
    otherCredential: { credential: "elsewhere" },
    otherGroup: { group: "different" },
    missingGroup: { omitGroup: true },
    otherMarker: { marker: "unrelated" },
    otherParent: { parent: "someone-else" },
  };
  for (const [id, overrides] of Object.entries(excluded))
    await add(id, { parent: "parent", ...overrides });
  await add("parent");
  assert.equal(await attach("parent"), 0);
  await assign("parent", "branch");
  assert.equal(await attach("parent"), 1);
  assert.deepEqual(await members("branch"), ["child-1", "parent"]);

  // 父请求先结束时只补本次结算的子行。维护脚本传空集合不扩大为全量修复。
  await add("child-2", { parent: "parent" });
  await add("child-3", { parent: "parent" });
  assert.equal(await attach("parent", []), 0);
  assert.equal(await attach("parent", ["child-2", "child-2"]), 1);
  assert.equal(await attach("parent", ["child-2"]), 0);
  assert.deepEqual(await members("branch"), ["child-1", "child-2", "parent"]);
  await assert.rejects(
    db.transaction(async (tx) => {
      assert.equal(await attachInternalCalls(tx, "parent", ["child-3"]), 1);
      throw new Error("rollback");
    }),
    /rollback/,
  );
  assert.deepEqual(await members("branch"), ["child-1", "child-2", "parent"]);
  assert.equal(await attach("parent"), 1);
  assert.equal(await attach("parent"), 0);
  assert.deepEqual(await members("branch"), [
    "child-1",
    "child-2",
    "child-3",
    "parent",
  ]);

  // 维护脚本只标记了许可范围内的旧调用。纠正旧关联后两边计数各变一次。
  await add("repair", { parent: "parent" });
  await assign("repair", "old-independent-branch");
  assert.equal(await attach("parent", ["repair"]), 1);
  assert.deepEqual(
    await rows(`SELECT request_count FROM "LiteLLM_SessionBranches"
      WHERE branch_id='old-independent-branch'`),
    [{ request_count: 0 }],
  );
  assert.equal((await members("branch")).length, 5);
  assert.equal(await attach("parent", ["repair"]), 0);

  // 嵌套审计行不充当外部父请求。显式裁剪过会话归属的父请求也不能借回退键接入。
  await add("nested", { parent: "child-1" });
  assert.equal(await attach("child-1"), 0);
  await add("redacted", { omitGroup: true });
  await assign("redacted", "redacted-branch");
  await add("redacted-child", { parent: "redacted" });
  assert.equal(await attach("redacted"), 0);
  const unlinked = await rows(
    'SELECT request_id FROM "LiteLLM_SpendLogs" WHERE branch_id IS NULL',
  );
  assert.deepEqual(
    unlinked.map((row) => row.request_id).sort(),
    [...Object.keys(excluded), "nested", "redacted-child"].sort(),
  );
}
async function main() {
  const pg = new PGlite();
  try {
    await verify(pg);
    console.log(
      "Internal call attachment, scope, retries and rollback passed.",
    );
  } finally {
    await pg.close();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
