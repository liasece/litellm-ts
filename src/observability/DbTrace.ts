/**
 * 按请求记录数据库语句序列的调试开关。
 *
 * 指标只能回答「一个请求在上游之前做了几次往返」（`pre_upstream_db_queries`），回答不了
 * 「这几次往返分别是什么」。要把前置耗时压到毫秒级，必须知道具体是哪几条语句、各自多久，
 * 否则只能靠改一处、部署一次、看指标有没有动来试错，成本极高且容易改错方向。
 *
 * 因此这里提供一个默认关闭的开关：打开后只对少数请求记录语句，记录内容是归一化后的 SQL
 * （字面量已替换成 `?`）与表名，不含任何参数值。默认关闭、按请求数限额、可随时关掉，
 * 是因为语句序列属于排障信息而不是运行指标，长期开启只会污染日志并放大敏感数据暴露面。
 */

/** 归一化后 SQL 的最大长度；表名在 drizzle 生成的语句里通常出现在末尾。 */
const MAX_STATEMENT_LENGTH = 500;

/** 单条请求最多保留的语句数，防止极端请求把日志撑爆。 */
const DEFAULT_MAX_STATEMENTS = 240;

/** 一次开启最多记录多少条请求。 */
const DEFAULT_MAX_REQUESTS = 5;

/** 调试开关的当前取值。 */
export interface DbTraceOptions {
	/** 是否记录语句。 */
	readonly enabled: boolean;
	/** 本次开启最多记录多少条请求；达到上限后自动停止记录。 */
	readonly maxRequests: number;
	/** 单条请求最多保留多少条语句。 */
	readonly maxStatements: number;
	/**
	 * 本次抓取批次的标记。
	 *
	 * 配额只在开关「发生变化」时重置，否则每个请求重建快照都会把配额清零。
	 * 换一个 `session` 值就等于开一批新的抓取，不需要先关再开。
	 */
	readonly session: string;
}

/** 一条被记录的语句。 */
export interface DbStatementRecord {
	/** 请求内序号，从 1 开始；按序号排序即为真实执行顺序。 */
	readonly index: number;
	/** 语句耗时（毫秒）。 */
	readonly ms: number;
	/** 语句类型，例如 SELECT。 */
	readonly op: string;
	/** 语句涉及的主要表名，取不到时为空。 */
	readonly table: string;
	/** 归一化后的 SQL（字面量与参数已替换）。 */
	readonly sql: string;
}

/** 记录语句所需的最小轨迹形状；避免与 RequestTrace 形成运行时循环依赖。 */
interface TraceTarget {
	readonly dbStatements?: DbStatementRecord[];
}

const DEFAULT_OPTIONS: DbTraceOptions = {
	enabled: false,
	maxRequests: DEFAULT_MAX_REQUESTS,
	maxStatements: DEFAULT_MAX_STATEMENTS,
	session: "",
};

let options: DbTraceOptions = DEFAULT_OPTIONS;
let claimedRequests = 0;

/**
 * 归一化 SQL：去掉字面量与参数值，只保留结构与表名。
 * @param sql - 原始 SQL
 * @param maxLength - 结果最大长度
 */
export function normalizeSql(sql: string, maxLength: number = MAX_STATEMENT_LENGTH): string {
	// 注释、美元引用与转义字符串需要完整的 PostgreSQL 词法分析。无法安全识别时省略形态。
	if (/--|\/\*|\$(?!\d)|\\/.test(sql)) {
		return "";
	}
	const collapsed = sql
		.replace(/'(?:[^']|'')*'/g, "?")
		.replace(/\$\d+/g, "?")
		.replace(/\b\d+(?:\.\d+)?\b/g, "?")
		.replace(/\s+/g, " ")
		.trim();
	if (collapsed.includes("'")) {
		return "";
	}
	return collapsed.length <= maxLength ? collapsed : `${collapsed.slice(0, maxLength)}\u2026`;
}

/**
 * 提取语句的主要表名，供后续按表归因。
 * @param sql - 原始 SQL
 */
export function statementTable(sql: string): string {
	const match = /\b(?:from|into|update|join|delete\s+from)\s+"?([A-Za-z_][\w$]*)"?/i.exec(normalizeSql(sql, Number.POSITIVE_INFINITY));
	return match?.[1] ?? "";
}

/**
 * 更新调试开关。取值变化时重置已记录请求数，方便在同一进程里再抓一批。
 * @param next - 新的取值；缺省字段沿用当前值
 */
export function setDbTraceOptions(next: Partial<DbTraceOptions>): void {
	const merged: DbTraceOptions = {
		enabled: next.enabled ?? options.enabled,
		maxRequests: normalizeLimit(next.maxRequests, options.maxRequests, DEFAULT_MAX_REQUESTS),
		maxStatements: normalizeLimit(next.maxStatements, options.maxStatements, DEFAULT_MAX_STATEMENTS),
		session: next.session ?? options.session,
	};
	if (sameOptions(merged, options)) {
		return;
	}
	options = merged;
	claimedRequests = 0;
}

/**
 * 读取当前开关取值；用于诊断接口与测试。
 */
export function currentDbTraceOptions(): DbTraceOptions {
	return options;
}

/**
 * 估算还能记录多少条请求；用于日志与测试。
 */
export function dbTraceBudgetRemaining(): number {
	return Math.max(0, options.maxRequests - claimedRequests);
}

/**
 * 为一条请求占用配额。只有占用成功的请求才会记录语句。
 * @returns 是否记录该请求
 */
export function claimDbTraceBudget(): boolean {
	if (!options.enabled || claimedRequests >= options.maxRequests) {
		return false;
	}
	claimedRequests += 1;
	return true;
}

/**
 * 记录一条语句到当前请求。超出单条请求上限后静默丢弃。
 * @param trace - 目标轨迹
 * @param sql - 原始 SQL
 * @param durationMs - 耗时
 */
export function recordDbStatement(trace: TraceTarget, sql: string, durationMs: number): void {
	const statements = trace.dbStatements;
	if (statements === undefined || statements.length >= options.maxStatements || sql.trim() === "") {
		return;
	}
	const op = statementOperation(sql);
	statements.push({
		index: statements.length + 1,
		ms: Math.round(durationMs * 10) / 10,
		op: op,
		table: statementTable(sql),
		sql: normalizeSql(sql),
	});
}

/** 测试用：重置开关与配额。 */
export function resetDbTrace(): void {
	options = DEFAULT_OPTIONS;
	claimedRequests = 0;
}

/**
 * 取语句类型；与指标里的 `op` 保持同一套口径。
 * @param sql - 原始 SQL
 */
function statementOperation(sql: string): string {
	const match = /^\s*(?:\(|\/\*[\s\S]*?\*\/\s*)*([a-zA-Z]+)/.exec(sql);
	return match?.[1]?.toUpperCase() ?? "OTHER";
}

/**
 * 归一化限额：非正数或非法值回退到当前值。
 * @param value - 调用方给出的值
 * @param fallback - 非法时使用的值
 * @param hardDefault - 兜底值
 */
function normalizeLimit(value: number | undefined, fallback: number, hardDefault: number): number {
	if (value === undefined || !Number.isFinite(value) || value <= 0) {
		return fallback > 0 ? fallback : hardDefault;
	}
	return Math.floor(value);
}

/**
 * 判断两份取值是否一致。
 * @param left - 左侧取值
 * @param right - 右侧取值
 */
function sameOptions(left: DbTraceOptions, right: DbTraceOptions): boolean {
	return (
		left.enabled === right.enabled &&
		left.maxRequests === right.maxRequests &&
		left.maxStatements === right.maxStatements &&
		left.session === right.session
	);
}
