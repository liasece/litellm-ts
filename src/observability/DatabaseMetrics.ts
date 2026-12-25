/**
 * PostgreSQL 连接池与语句耗时观测。
 *
 * Pool.query 获取连接后也会调用 client.query。统一在后者统计语句，Pool.connect 只计取连接耗时，
 * 这样自动提交和显式事务共用同一口径。
 *
 * 慢语句通过请求轨迹关联：SQL 明文中带有账务金额、
 * Token 数甚至凭据字段，直接写日志会把敏感数据带进日志系统。形态指纹把字面量与
 * 参数替换成 `?`，既能区分是哪类语句慢，又不泄内容。
 */

import type { Pool, PoolClient } from "pg";
import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { isPromise } from "node:util/types";
import { createModuleLogger } from "../core/utils/logger";
import { currentRequestTrace } from "./RequestTrace";
import { normalizeSql, recordDbStatement, statementTable } from "./DbTrace";
import { dbPoolConnections, dbPoolWait, dbQueriesTotal, dbQueryDuration, dbSlowQueriesTotal, metricsRegistry } from "./MetricCatalog";

const logger = createModuleLogger("Observability:Database");

/**
 * 超过该耗时的语句计入慢语句并打日志（毫秒）。
 *
 * 取 800ms 而不是 200ms：Dashboard 日志页每次翻页都会跑 `COUNT(*) … key_alias LIKE`，
 * 在 91 万行的 LiteLLM_SpendLogs 上常态 300ms 左右，200ms 阈值等于给每次翻页各记一条 warn。
 * 直方图与 p95/p99 仍按全部语句统计，调阈值只影响日志噪音。
 */
export const SLOW_QUERY_THRESHOLD_MS = 800;

/** 形态指纹最大长度。 */
const MAX_FINGERPRINT_LENGTH = 160;

/** 同一连接会被多次借出，池和物理连接分别只安装一次。 */
const instrumentedPools = new WeakSet<Pool>();
const instrumentedClients = new WeakSet<PoolClient>();

/** 抓取回调在进程内只需注册一次。 */
let scrapeHookInstalled = false;

/** 当前观测的连接池；抓取时读取 totalCount/idleCount/waitingCount。 */
let observedPool: Pool | null = null;

/**
 * 从 pg 查询参数里取出 SQL 文本。
 * @param args - query() 的实参
 */
function extractSql(args: readonly unknown[]): string {
	const first = args[0];
	if (typeof first === "string") {
		return first;
	}
	if (typeof first === "object" && first !== null) {
		const text = (first as { text?: unknown }).text;
		if (typeof text === "string") {
			return text;
		}
	}
	return "";
}

/**
 * 归类语句类型，作为低基数标签。
 * @param sql - SQL 文本
 */
export function classifySqlOperation(sql: string): string {
	const match = /^\s*(?:\(|\/\*[\s\S]*?\*\/\s*)*([a-zA-Z]+)/.exec(sql);
	const keyword = match?.[1]?.toUpperCase();
	switch (keyword) {
		case "SELECT":
		case "INSERT":
		case "UPDATE":
		case "DELETE":
		case "WITH":
		case "BEGIN":
		case "COMMIT":
		case "ROLLBACK":
		case "START":
		case "SAVEPOINT":
		case "RELEASE":
		case "SET":
		case "SHOW":
		case "CREATE":
		case "ALTER":
		case "DROP":
		case "TRUNCATE":
		case "ANALYZE":
		case "VACUUM":
		case "COPY":
		case "EXPLAIN":
		case "LISTEN":
		case "NOTIFY":
			return keyword;
		default:
			return "OTHER";
	}
}

/**
 * 生成语句形态指纹：去掉字面量与参数，只保留结构与表名。
 * @param sql - SQL 文本
 */
export function sqlFingerprint(sql: string): string {
	// 归一化规则与调试开关共用一份，避免两处口径漂移。
	return normalizeSql(sql, MAX_FINGERPRINT_LENGTH);
}

/**
 * 记录一次语句观测。
 * @param op - 语句类型
 * @param durationMs - 耗时
 * @param ok - 是否成功
 * @param sql - SQL 文本（仅用于慢语句形态指纹）
 */
function observeQuery(op: string, durationMs: number, ok: boolean, sql: string): void {
	dbQueriesTotal.inc({ op: op, outcome: ok ? "ok" : "error" });
	// 请求内累计：回答「这个请求在调用上游之前花了几次往返」这类问题。
	const trace = currentRequestTrace();
	if (trace !== undefined && trace.marks.response_end === undefined) {
		trace.dbQueries += 1;
		trace.dbQueryMs += durationMs;
		trace.dbMaxQueryMs = Math.max(trace.dbMaxQueryMs, durationMs);
		if (!ok) {
			trace.dbErrors += 1;
		}
		if (trace.dbTrace) {
			recordDbStatement(trace, sql, durationMs);
		}
	}
	dbQueryDuration.observe(durationMs / 1000, { op: op });
	if (!ok || durationMs < SLOW_QUERY_THRESHOLD_MS) {
		return;
	}
	dbSlowQueriesTotal.inc({ op: op });
	// 结算队列可能继承已结束请求的异步上下文，不能把后续批量写入归给该请求。
	logger.warn("慢语句", {
		traceId: trace?.marks.response_end === undefined ? trace?.id : undefined,
		op: op,
		durationMs: Math.round(durationMs),
		table: statementTable(sql),
		sql: sqlFingerprint(sql),
	});
}

/**
 * 包装异步或回调风格的 pg 调用。
 * @param invoke - 原始调用
 * @param args - 实参
 * @param onSettled - 结束时回调
 * @throws {Error} 原调用或回调同步抛出的异常在记录后原样传播
 */
function instrumentCall(invoke: (...callArgs: unknown[]) => unknown, args: unknown[], onSettled: (ok: boolean) => void): unknown {
	const lastIndex = args.length - 1;
	const callback = lastIndex >= 0 ? args[lastIndex] : undefined;
	let settled = false;
	const finish = (ok: boolean) => {
		if (!settled) {
			settled = true;
			onSettled(ok);
		}
	};
	let result: unknown;
	try {
		if (typeof callback === "function") {
			// 排队请求可能由另一个请求归还连接时唤醒；pg 的连接回调和语句回调都应归属于原调用方。
			const wrapped = function (this: unknown, ...callbackArgs: unknown[]) {
				finish(callbackArgs[0] == null);
				return (callback as (...rest: unknown[]) => unknown).apply(this, callbackArgs);
			};
			args[lastIndex] = AsyncLocalStorage.bind(wrapped);
			return invoke(...args);
		}
		result = invoke(...args);
	} catch (error) {
		finish(false);
		throw error;
	}
	if (isPromise(result)) {
		return result.then(
			(value: unknown) => {
				finish(true);
				return value;
			},
			(error: unknown) => {
				finish(false);
				throw error;
			},
		);
	}
	finish(true);
	return result;
}

/**
 * 包装单个连接的 query，使事务内的语句也能被计时。
 * @param client - 池内连接
 */
function instrumentClient(client: PoolClient): void {
	if (instrumentedClients.has(client)) {
		return;
	}
	instrumentedClients.add(client);
	const target = client as unknown as { query: (...args: unknown[]) => unknown };
	const original = target.query.bind(client) as (...args: unknown[]) => unknown;
	target.query = (...args: unknown[]): unknown => {
		const sql = extractSql(args);
		const op = classifySqlOperation(sql);
		const startedAt = performance.now();
		return instrumentCall(original, args, (ok: boolean) => {
			observeQuery(op, performance.now() - startedAt, ok, sql);
		});
	};
}

/**
 * 写入连接池水位指标；非数值直接跳过。
 * @param value - 池指标值
 * @param state - 状态标签
 */
function setPoolGauge(value: number | undefined, state: string): void {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		return;
	}
	dbPoolConnections.set(value, { state: state });
}

/** 在抓取时刷新连接池水位指标。 */
function installScrapeHook(): void {
	if (scrapeHookInstalled) {
		return;
	}
	scrapeHookInstalled = true;
	metricsRegistry.onScrape(() => {
		const pool = observedPool as Partial<Pool> | null;
		if (pool === null || pool === undefined) {
			return;
		}
		// 池实现可以是测试替身：任何字段缺失都只是少一个数，不能让抓取失败。
		setPoolGauge(pool.totalCount, "total");
		setPoolGauge(pool.idleCount, "idle");
		// waiting 持续大于 0 说明池已被打满；上限值同时暴露出来，才能判断是「配置小」还是「泄漏」。
		setPoolGauge(pool.waitingCount, "waiting");
		setPoolGauge(pool.options?.max, "max");
	});
}

/**
 * 为连接池安装观测。
 * @param pool - pg 连接池实例
 */
export function instrumentDatabasePool(pool: Pool): void {
	installScrapeHook();
	observedPool = pool;
	if (instrumentedPools.has(pool)) {
		return;
	}
	instrumentedPools.add(pool);
	const target = pool as unknown as { connect: (...args: unknown[]) => unknown };
	const originalConnect = target.connect.bind(pool) as (...args: unknown[]) => unknown;
	target.connect = (...args: unknown[]): unknown => {
		const startedAt = performance.now();
		return instrumentCall(originalConnect, args, () => {
			const waitMs = performance.now() - startedAt;
			dbPoolWait.observe(waitMs / 1000);
			const trace = currentRequestTrace();
			if (trace !== undefined && trace.marks.response_end === undefined) {
				trace.dbPoolWaitMs += waitMs;
			}
		});
	};
	if (typeof pool.on === "function") {
		pool.on("connect", instrumentClient);
		// acquire 也覆盖安装观测前就已创建、现在重新借出的空闲连接。
		pool.on("acquire", instrumentClient);
		// 空闲连接报错时 pg 会向池 emit error；没有监听器会直接抛成未捕获异常。
		pool.on("error", (error: Error) => {
			logger.error("数据库连接池空闲连接异常", { error: error });
		});
	}
	logger.debug("数据库连接池已装载观测", { max: pool.options?.max ?? "default" });
	logger.debug("数据库连接池观测已安装");
}
