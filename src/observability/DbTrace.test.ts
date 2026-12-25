/**
 * 语句序列调试开关的契约测试。
 *
 * 这些用例保护的是「开关能不能按预期只记录几条请求、记录内容会不会泄参数值」这两件事：
 * 开关默认必须是关的，配额用完后不能再无限记录，换一个 session 才能再抓一批。
 */
import {
	claimDbTraceBudget,
	currentDbTraceOptions,
	dbTraceBudgetRemaining,
	normalizeSql,
	recordDbStatement,
	resetDbTrace,
	setDbTraceOptions,
	statementTable,
	type DbStatementRecord,
} from "./DbTrace";
import { beginUpstreamAttempt, createRequestTrace, runWithRequestTrace } from "./RequestTrace";

describe("DbTrace", () => {
	beforeEach(() => {
		resetDbTrace();
	});

	it("默认关闭，不占用任何配额", () => {
		expect(currentDbTraceOptions().enabled).toBe(false);
		expect(claimDbTraceBudget()).toBe(false);
	});

	it("开启后按 requests 限额占用，用完即停", () => {
		setDbTraceOptions({ enabled: true, maxRequests: 2 });

		expect(claimDbTraceBudget()).toBe(true);
		expect(claimDbTraceBudget()).toBe(true);
		expect(claimDbTraceBudget()).toBe(false);
		expect(dbTraceBudgetRemaining()).toBe(0);
	});

	it("换一个 session 才重置配额，重复下发同样的配置不会重置", () => {
		setDbTraceOptions({ enabled: true, maxRequests: 1, session: "a" });
		expect(claimDbTraceBudget()).toBe(true);
		expect(claimDbTraceBudget()).toBe(false);

		// 每个请求都会用同样的配置重建一次开关；这里不能把配额清零。
		setDbTraceOptions({ enabled: true, maxRequests: 1, session: "a" });
		expect(claimDbTraceBudget()).toBe(false);

		setDbTraceOptions({ enabled: true, maxRequests: 1, session: "b" });
		expect(claimDbTraceBudget()).toBe(true);
	});

	it("记录语句时归一化字面量并带上表名与序号", () => {
		setDbTraceOptions({ enabled: true, maxRequests: 1 });
		const trace = { dbStatements: [] as DbStatementRecord[] };

		recordDbStatement(
			trace,
			'select "LiteLLM_VerificationToken"."token" from "LiteLLM_VerificationToken" where "token" = $1 and spend < 12.5',
			3.24,
		);

		expect(trace.dbStatements).toEqual([
			{
				index: 1,
				ms: 3.2,
				op: "SELECT",
				table: "LiteLLM_VerificationToken",
				sql: 'select "LiteLLM_VerificationToken"."token" from "LiteLLM_VerificationToken" where "token" = ? and spend < ?',
			},
		]);
	});

	it("超过单条请求上限后停止记录", () => {
		setDbTraceOptions({ enabled: true, maxRequests: 1, maxStatements: 2 });
		const trace = { dbStatements: [] as DbStatementRecord[] };

		recordDbStatement(trace, "select 1", 1);
		recordDbStatement(trace, "select 2", 1);
		recordDbStatement(trace, "select 3", 1);

		expect(trace.dbStatements.map((statement) => statement.index)).toEqual([1, 2]);
	});

	it("归一化会替换数字、字符串与位置参数", () => {
		expect(normalizeSql("select * from t where a = 'x' and b = 7 and c = $2")).toBe("select * from t where a = ? and b = ? and c = ?");
	});

	it("表名不从参数或注释提取，不输出无法可靠脱敏的引用", () => {
		expect(statementTable("SELECT 'from hidden' FROM actual")).toBe("actual");
		for (const query of ["select /* from hidden */ 1", "select $tag$from hidden$tag$", "select 1 -- from hidden"]) {
			expect(normalizeSql(query)).not.toContain("hidden");
			expect(statementTable(query)).not.toContain("hidden");
		}
	});

	it("表名优先取 from，取不到时用 update/into", () => {
		expect(statementTable('update "LiteLLM_UserTable" set spend = spend + ? where user_id = ?')).toBe("LiteLLM_UserTable");
		expect(statementTable('insert into "LiteLLM_SpendLogs" values (?)')).toBe("LiteLLM_SpendLogs");
		expect(statementTable("begin")).toBe("");
	});

	it("首个上游请求把语句序列切成前置与之后两段", () => {
		setDbTraceOptions({ enabled: true, maxRequests: 1 });
		const trace = createRequestTrace("POST", "/v1/messages");
		expect(trace.dbTrace).toBe(true);

		runWithRequestTrace(trace, () => {
			recordDbStatement(trace, 'select 1 from "LiteLLM_UserTable"', 1);
			recordDbStatement(trace, 'select 2 from "LiteLLM_ProjectTable"', 1);
			beginUpstreamAttempt("https://api.example.com/v1/messages");
			recordDbStatement(trace, 'insert into "LiteLLM_SpendLogs" values (?)', 1);
		});

		// 分界线取第一次上游尝试时的条数，重试不会改变它。
		expect(trace.dbStatementsPreUpstream).toBe(2);
		expect(trace.dbStatements).toHaveLength(3);
	});

	it("未开启时不占用配额，轨迹里也不会有语句", () => {
		const trace = createRequestTrace("POST", "/v1/messages");

		expect(trace.dbTrace).toBe(false);
		expect(trace.dbStatements).toEqual([]);
	});
});
