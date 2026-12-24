/**
 * 在独立的内存 PostgreSQL 上验证会话迁移和触发器，不读取项目数据库配置。
 * 可用 npm install --prefix <临时目录> @electric-sql/pglite@0.4.2 安装测试运行时，
 * 然后 NODE_PATH=<临时目录>/node_modules node scripts/test-session-prefixes.cjs。
 */
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { PGlite } = require("@electric-sql/pglite");

async function verify(db) {
  const migration = (name) =>
    readFileSync(join(__dirname, "..", "drizzle", name), "utf8");
  const rows = async (query, params = []) =>
    (await db.query(query, params)).rows;
  const add = (id, session = "main") =>
    db.query(
      'INSERT INTO "LiteLLM_SpendLogs"(request_id, session_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [id, session],
    );
  const assign = async (
    id,
    path,
    proposed,
    scope = "user-a",
    group = "s:main",
  ) => {
    // 使用可辨认的前缀键，保留调用方「包含会话与归属、每个位置代表完整前缀」的输入契约。
    const prefixes = [...path].map((_, i) =>
      [group, scope, path.slice(0, i + 1)].join("/"),
    );
    const [result] = await rows(
      "SELECT litellm_assign_branch($1,$2,$3,$4::text[],$5) AS id",
      [id, group, scope, prefixes, proposed],
    );
    return result.id;
  };
  const branches = () =>
    rows(`SELECT branch_id, parent_branch_id, base_depth, head_depth, request_count, last_request_id
		FROM "LiteLLM_SessionBranches" WHERE scope_id IS NOT NULL ORDER BY branch_id`);
  const verifyCounts = async () => {
    assert.deepEqual(
      await rows(
        `SELECT session_key, request_count::int AS n FROM "LiteLLM_Sessions" ORDER BY 1`,
      ),
      await rows(
        `SELECT session_group_key AS session_key, count(*)::int AS n FROM "LiteLLM_SpendLogs" GROUP BY 1 ORDER BY 1`,
      ),
    );
    assert.deepEqual(
      await rows(`SELECT b.branch_id FROM "LiteLLM_SessionBranches" b
			LEFT JOIN "LiteLLM_SpendLogs" s ON b.branch_id=s.branch_id AND b.session_key=s.session_group_key
			WHERE b.scope_id IS NOT NULL GROUP BY b.branch_id HAVING count(s.request_id) <> b.request_count`),
      [],
    );
  };
  await db.exec(`CREATE TABLE "LiteLLM_SpendLogs"(
		request_id text PRIMARY KEY, "startTime" timestamp NOT NULL DEFAULT now(), metadata jsonb,
		session_id text NOT NULL, session_group_key text GENERATED ALWAYS AS ('s:' || session_id) STORED
	);`);
  await db.exec(migration("0030_session_branches.sql"));
  await add("legacy");
  await add("unassigned");
  await db.exec(`INSERT INTO "LiteLLM_Sessions"(session_key) VALUES ('s:main');
		INSERT INTO "LiteLLM_SessionBranches"(branch_id,session_key,request_count) VALUES ('legacy','s:main',1);
		UPDATE "LiteLLM_SpendLogs" SET branch_id='legacy' WHERE request_id='legacy';`);
  await db.transaction(async (tx) =>
    tx.exec(migration("0031_session_prefixes.sql")),
  );
  await verifyCounts();
  assert.equal(await assign("missing", "a", "unused"), null);
  assert.equal(await assign("legacy", "ab", "root"), "root");
  await add("next");
  assert.equal(await assign("next", "abcd", "unused"), "root");
  await add("next");
  assert.equal(await assign("next", "ax", "unused"), "root");
  await add("late");
  assert.equal(await assign("late", "a", "unused"), "root");
  await add("retry");
  assert.equal(await assign("retry", "abcd", "unused"), "root");
  await add("fork");
  assert.equal(await assign("fork", "abef", "child"), "child");
  await add("grand");
  assert.equal(await assign("grand", "abeg", "grandchild"), "grandchild");
  await add("sibling");
  assert.equal(await assign("sibling", "abx", "sibling"), "sibling");
  await add("other");
  assert.equal(await assign("other", "abcd", "isolated", "user-b"), "isolated");
  const expected = [
    ["child", "root", 2, 4, 1, "fork"],
    ["grandchild", "child", 3, 4, 1, "grand"],
    ["isolated", null, 0, 4, 1, "other"],
    ["root", null, 0, 4, 4, "retry"],
    ["sibling", "root", 2, 3, 1, "sibling"],
  ];
  assert.deepEqual(
    (await branches()).map((row) => Object.values(row)),
    expected,
  );
  await verifyCounts();
  const before = await rows(
    'SELECT * FROM "LiteLLM_SessionPrefixes" ORDER BY prefix_id',
  );
  assert.equal(before.length, 12);
  await db.exec("BEGIN");
  await add("rolled-back");
  assert.equal(await assign("rolled-back", "abcf", "temporary"), "temporary");
  await db.exec("ROLLBACK");
  assert.deepEqual(
    await rows('SELECT * FROM "LiteLLM_SessionPrefixes" ORDER BY prefix_id'),
    before,
  );
  assert.deepEqual(
    (await branches()).map((row) => Object.values(row)),
    expected,
  );
  await verifyCounts();

  await db.exec(`UPDATE "LiteLLM_SpendLogs" SET session_id='new' WHERE request_id='unassigned';
		DELETE FROM "LiteLLM_SpendLogs" WHERE branch_id='child';`);
  await verifyCounts();
  await add("continuation");
  assert.equal(await assign("continuation", "abegz", "unused"), "grandchild");
  // 更正会话归属时，旧分支只属于原组。新组必须能重新归并，原组和新组计数都不能残留。
  await db.exec(
    `UPDATE "LiteLLM_SpendLogs" SET session_id='new' WHERE request_id='next'`,
  );
  assert.deepEqual(
    await rows(
      `SELECT branch_id FROM "LiteLLM_SpendLogs" WHERE request_id='next'`,
    ),
    [{ branch_id: null }],
  );
  await verifyCounts();
  assert.equal(
    await assign("next", "abcd", "moved", "user-a", "s:new"),
    "moved",
  );
  await verifyCounts();
  await db.exec('DELETE FROM "LiteLLM_SpendLogs"');
  await verifyCounts();
  for (const table of [
    "LiteLLM_Sessions",
    "LiteLLM_SessionBranches",
    "LiteLLM_SessionPrefixes",
  ]) {
    assert.deepEqual(await rows(`SELECT * FROM "${table}"`), []);
  }
}

async function main() {
  const db = new PGlite();
  try {
    await verify(db);
    console.log(
      "Session migration, assignment, isolation, counts, rollback and cleanup passed.",
    );
  } finally {
    await db.close();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
