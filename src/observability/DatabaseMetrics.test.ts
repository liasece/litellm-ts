import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { Pool, type PoolConfig } from "pg";
import { instrumentDatabasePool } from "./DatabaseMetrics";
import { dbPoolWait, dbQueriesTotal, dbQueryDuration, dbSlowQueriesTotal } from "./MetricCatalog";
import { createRequestTrace, runWithRequestTrace } from "./RequestTrace";

const mockWarn = jest.fn();
jest.mock("../core/utils/logger", () => ({
	createModuleLogger: () => ({ debug: jest.fn(), error: jest.fn(), warn: (...args: unknown[]) => mockWarn(...args) }),
}));

let now = 0;
const failure = new Error("fixture failure");
const result = { rows: [{ value: 1 }] };

// 只替换物理连接。使用真实 pg.Pool 的排队、复用和回调转发，确保 Pool.query 的内部调用也被覆盖。
class LocalClient extends EventEmitter {
	readonly _queryable = true;
	connect(callback: (error?: Error) => void) {
		now += 1000;
		queueMicrotask(() => callback());
	}
	end(callback: () => void) {
		queueMicrotask(callback);
	}
	query(config: string | { text: string }, ...args: unknown[]) {
		const text = typeof config === "string" ? config : config.text;
		if (text === "invalid") throw failure;
		const error = text.startsWith("DELETE") ? failure : null;
		now += text.startsWith("INSERT") ? 900 : 10;
		const callback = args.at(-1);
		if (typeof callback === "function") {
			queueMicrotask(() => callback(error, error ? undefined : result));
			return;
		}
		return error ? Promise.reject(error) : Promise.resolve(result);
	}
}

function samples(metric: typeof dbPoolWait, op?: string) {
	return metric
		.snapshot()
		.filter((series) => op === undefined || series.labels.op === op)
		.reduce((sum, series) => sum + series.count, 0);
}

describe("PostgreSQL 连接池与语句观测", () => {
	let pool: Pool;
	beforeEach(() => {
		now = 0;
		mockWarn.mockClear();
		jest.spyOn(performance, "now").mockImplementation(() => now);
		pool = new Pool({ max: 1, idleTimeoutMillis: 0, Client: LocalClient as unknown as PoolConfig["Client"] });
		instrumentDatabasePool(pool);
	});
	afterEach(async () => {
		await pool.end();
		jest.restoreAllMocks();
	});

	it("Promise 与回调经 Pool.query 各记一次，连接创建耗时不计入 SQL，重复挂载不重复告警", async () => {
		instrumentDatabasePool(pool);
		const trace = createRequestTrace("POST", "/test");
		trace.dbTrace = true;
		const waits = samples(dbPoolWait);
		const selects = dbQueriesTotal.value({ op: "SELECT", outcome: "ok" });
		const slow = dbSlowQueriesTotal.value({ op: "INSERT" });
		const inserts = samples(dbQueryDuration, "INSERT");
		await runWithRequestTrace(trace, async () => {
			expect(await pool.query("SELECT 1")).toBe(result);
			await new Promise<void>((resolve, reject) => {
				pool.query({ text: "INSERT INTO sample VALUES ($1)", values: [1] }, (error, response) => {
					if (error) return reject(error);
					expect(response).toBe(result);
					resolve();
				});
			});
		});
		expect(trace).toMatchObject({ dbQueries: 2, dbQueryMs: 910, dbMaxQueryMs: 900, dbPoolWaitMs: 1000 });
		expect(trace.dbStatements.map(({ op, ms }) => [op, ms])).toEqual([
			["SELECT", 10],
			["INSERT", 900],
		]);
		expect(dbQueriesTotal.value({ op: "SELECT", outcome: "ok" }) - selects).toBe(1);
		expect(samples(dbPoolWait) - waits).toBe(2);
		expect(samples(dbQueryDuration, "INSERT") - inserts).toBe(1);
		expect(dbSlowQueriesTotal.value({ op: "INSERT" }) - slow).toBe(1);
		expect(mockWarn).toHaveBeenCalledTimes(1);
		expect(mockWarn).toHaveBeenCalledWith("慢语句", expect.objectContaining({ traceId: trace.id, table: "sample", durationMs: 900 }));
	});

	it("响应结束后继承上下文的后台慢写不能归入原请求", async () => {
		const trace = createRequestTrace("POST", "/test");
		trace.marks.response_end = now;
		await runWithRequestTrace(trace, () => pool.query("INSERT INTO sample VALUES ('hidden')"));
		expect(trace).toMatchObject({ dbQueries: 0, dbQueryMs: 0, dbPoolWaitMs: 0 });
		expect(mockWarn).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(mockWarn.mock.calls)).not.toContain(trace.id);
		expect(JSON.stringify(mockWarn.mock.calls)).not.toContain("hidden");
	});

	it("事务内每条语句均计时，异步失败与同步异常原样传播", async () => {
		const trace = createRequestTrace("POST", "/transaction");
		const waits = samples(dbPoolWait);
		const deletes = dbQueriesTotal.value({ op: "DELETE", outcome: "error" });
		await runWithRequestTrace(trace, async () => {
			const client = await pool.connect();
			try {
				await client.query("BEGIN");
				await expect(client.query("DELETE FROM sample")).rejects.toBe(failure);
				expect(() => client.query("invalid")).toThrow(failure);
				await client.query("ROLLBACK");
			} finally {
				client.release();
			}
		});
		expect(trace.dbQueries).toBe(4);
		expect(trace.dbErrors).toBe(2);
		expect(samples(dbPoolWait) - waits).toBe(1);
		expect(dbQueriesTotal.value({ op: "DELETE", outcome: "error" }) - deletes).toBe(1);
	});

	it("连接由另一个请求释放时仍归属排队的调用方，失败回调只计一次", async () => {
		const first = createRequestTrace("GET", "/owner");
		const second = createRequestTrace("GET", "/waiting");
		const client = await runWithRequestTrace(first, () => pool.connect());
		const pending = runWithRequestTrace(
			second,
			() =>
				new Promise<Error>((resolve) => {
					pool.query("DELETE FROM sample", (error) => resolve(error));
				}),
		);
		expect(pool.waitingCount).toBe(1);
		now += 1200;
		runWithRequestTrace(first, () => client.release());
		expect(await pending).toBe(failure);
		expect(first.dbQueries).toBe(0);
		expect(second).toMatchObject({ dbQueries: 1, dbErrors: 1, dbPoolWaitMs: 1200, dbQueryMs: 10 });
	});

	it("连接获取失败不会产生没有实际执行的失败语句", async () => {
		const trace = createRequestTrace("GET", "/connect");
		const waits = samples(dbPoolWait);
		jest.spyOn(LocalClient.prototype, "connect").mockImplementationOnce((callback) => queueMicrotask(() => callback(failure)));
		await expect(runWithRequestTrace(trace, () => pool.query("SELECT 1"))).rejects.toBe(failure);
		expect(samples(dbPoolWait) - waits).toBe(1);
		expect(trace).toMatchObject({ dbQueries: 0, dbErrors: 0 });
	});
});
