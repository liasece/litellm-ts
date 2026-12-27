/**
 * 花费管理端点响应 shape 与 Python LiteLLM parity 测试
 *
 * 目标：
 * 1. SpendManagementEndpoint 返回的字段类型与 WebUI Tremor BarChart 期望一致，
 *    避免 `<rect> attribute y: Expected length, "NaN"` 之类的运行时错误。
 * 2. `/spend/logs/ui` 与 `/spend/logs/v2` 严格对齐 Python LiteLLM：
 *    - UI 两个日期都可选（都不传即不限制时间范围）；v2 仍必填。UI 只接受 `YYYY-MM-DD HH:MM:SS`，v2 同时接受 `YYYY-MM-DD`。
 *    - sort_by 白名单 + 非法 400；sort_order 白名单 + 非法 400。
 *    - 过滤：api_key / user_id / request_id / team_id / model / model_id / end_user /
 *      min_spend / max_spend / status_filter / key_alias / session_id / error_code / error_message。
 *    - 权限：proxy_admin 全可见；internal_user 未传 team 强制看自己 user；team admin 看本 team；普通用户 403。
 *    - UI 响应含 session_total_count；v2 不含。
 *    - DB 异常时不再静默返回空分页。
 *    - 主查询显式列投影，排除 messages / response / proxy_server_request；standard_logging_object 不属于 Python schema。
 */

import express from "express";
import request from "supertest";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { Pool } from "pg";
import { authRepositoryCache } from "../repositories/AuthRepositoryCache";
import { registerSpendManagementEndpoints } from "./SpendManagementEndpoint";
import type { UserAPIKeyAuth } from "../types/auth";
import { SPEND_LOG_SAME_AS_MESSAGES, collectSpendLogBlocks } from "./SpendLogBlocks";

/**
 * 通用轻量 Drizzle mock。
 *
 * 通过 builder 顺序记录 `.select(...)` 投影、`.where(...)` SQL、
 * `.orderBy(...)` 文本、`.limit(...)` / `.offset(...)` / `.groupBy(...)` 值，
 * 并按调用顺序从 FIFO 队列取出预置响应。每次 await 都会消耗队列中一项。
 */
interface RecordedCall {
	readonly projection: ReadonlyArray<string>;
	readonly projectionSql: string | null;
	readonly whereSql: string | null;
	readonly orderSql: string | null;
	readonly limitN: number | null;
	readonly offsetN: number | null;
	readonly groupByCols: ReadonlyArray<string>;
	readonly hasCount: boolean;
}

function describeObject(value: unknown): string {
	if (value === undefined) {
		return "<undefined>";
	}
	// JSON 序列化保留普通字段；手动遍历额外抽出 Drizzle StringChunk 中的 SQL 关键字。
	let serialized = "";
	try {
		serialized = JSON.stringify(value) ?? "";
	} catch {
		// fall through to manual walk
	}
	// 手动遍历 queryChunks 抽出字符串与列名。
	const visited = new WeakSet<object>();
	const walk = (node: unknown, out: string[]): void => {
		if (node === null || node === undefined) {
			return;
		}
		if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
			out.push(String(node));
			return;
		}
		if (typeof node !== "object") {
			return;
		}
		if (visited.has(node as object)) {
			return;
		}
		visited.add(node as object);
		const obj = node as Record<string, unknown>;
		if (Array.isArray(obj.queryChunks)) {
			walk(obj.queryChunks, out);
		}
		if (typeof obj.name === "string") {
			out.push(`col:${obj.name}`);
		}
		if (typeof obj.value === "string" || typeof obj.value === "number") {
			out.push(String(obj.value));
		} else if (Array.isArray(obj.value)) {
			walk(obj.value, out);
		}
		for (const [k, v] of Object.entries(obj)) {
			if (k === "queryChunks" || k === "name" || k === "value" || k === "decoder") {
				continue;
			}
			walk(v, out);
		}
	};
	const out: string[] = [];
	walk(value, out);
	return [serialized, out.join(" | ")].filter((part) => part.length > 0).join(" | ") || String(value);
}

/** 单个 builder 的 state：select() 一次性确定 projection，后续链式调用不断累积。 */
interface BuilderState {
	projection: string[];
	projectionSql: string | null;
	whereSql: string | null;
	orderSql: string | null;
	limitN: number | null;
	offsetN: number | null;
	groupByCols: string[];
}

interface MockDbOptions {
	/**
	 * 按 await 顺序排列的响应队列。每次 `.then()` 调用消耗队列头一项。
	 * 未配置时回退到按以下优先级的具名队列：teamRows / count / sessionCounts / data。
	 */
	readonly responses?: unknown[];
	readonly data?: unknown[];
	readonly count?: Array<{ count: number }>;
	readonly sessionCounts?: Array<{
		session_group_key?: string;
		total: number;
	}>;
	readonly teamRows?: Array<{ admins?: string[]; membersWithRoles?: Record<string, { role?: string }> }>;
	readonly error?: Error;
}

interface MockDb {
	db: unknown;
	calls: RecordedCall[];
	/** 强制在第 N 次 await（1-based）后抛错，用于覆盖部分 enrichment 失败 */
	failAfter: (n: number) => void;
}

function makeMockDb(options: MockDbOptions = {}): MockDb {
	const calls: RecordedCall[] = [];
	// 具名子队列：按 handler 调用顺序消耗。order:
	//   1) teamRows（仅在需要 team 可见性检查时）
	//   2) count
	//   3) data（主查询）
	//   4) sessionCounts（enrichment）
	const namedQueues: Record<string, { values: unknown[]; multi: boolean }> = {
		// teamRows / count / sessionCounts 每条 await 各消耗一项（多个 await 按顺序回放）。
		teamRows: { values: options.teamRows ? [...options.teamRows] : [], multi: true },
		count: { values: options.count ? [...options.count] : [{ count: 0 }], multi: true },
		sessionCounts: { values: options.sessionCounts ? [...options.sessionCounts] : [], multi: true },
		// data 队列的元素本身就是 await 的完整结果（行数组）。
		// 测试中通常一次 await 返回所有行；多 await 场景请改用 responses 显式指定。
		data: { values: options.data ? [options.data] : [], multi: false },
	};
	// 合并到 FIFO：当 responses 配置存在时优先消耗它（每次 await 消耗一个项）。
	const fifo: unknown[] = options.responses ? [...options.responses] : [];
	const baseError = options.error ?? null;
	let awaitCount = 0;
	let failAt = baseError ? 1 : Number.POSITIVE_INFINITY;

	const reset = (state: BuilderState): void => {
		state.projection = [];
		state.projectionSql = null;
		state.whereSql = null;
		state.orderSql = null;
		state.limitN = null;
		state.offsetN = null;
		state.groupByCols = [];
	};

	const newBuilder = (initialProjection: string[] = [], projectionSql: string | null = null): BuilderState => ({
		projection: initialProjection,
		projectionSql: projectionSql,
		whereSql: null,
		orderSql: null,
		limitN: null,
		offsetN: null,
		groupByCols: [],
	});

	const classify = (
		proj: ReadonlyArray<string>,
		groupBy: ReadonlyArray<string>,
		state: BuilderState,
	): keyof typeof namedQueues | "fifo" => {
		if (proj.length === 2 && proj.includes("admins") && proj.includes("membersWithRoles")) {
			return "teamRows";
		}
		// TeamRepository.findById 读整行（无投影）并按主键 limit 1：团队可见性校验改走仓储后，
		// 这里按「无投影 + 单行 + 无排序」识别同一类读取，否则会误落到 data 队列。
		if (proj.length === 0 && state.limitN === 1 && state.orderSql === null) {
			return "teamRows";
		}
		if (proj.length === 1 && proj[0] === "count") {
			return "count";
		}
		if (proj.includes("session_group_key") && (groupBy.length > 0 || proj.includes("branch_total"))) {
			return "sessionCounts";
		}
		// 默认回落到 data 队列：覆盖以下生产端点
		//   - /spend/logs 旧分页（db.select() 空 projection）
		//   - /global/activity、/global/activity/model（含 date + api_requests）
		//   - /spend/logs/ui、/spend/logs/v2（含 api_key/request_id/spend）
		return "data";
	};

	const applyThen = (state: BuilderState, resolve: (v: unknown) => void, reject: (e: unknown) => void): void => {
		awaitCount += 1;
		const proj = [...state.projection];
		const groupBy = [...state.groupByCols];
		const hasCount = proj.length === 1 && proj[0] === "count";
		if (awaitCount >= failAt) {
			calls.push({
				projection: proj,
				projectionSql: state.projectionSql,
				whereSql: state.whereSql,
				orderSql: state.orderSql,
				limitN: state.limitN,
				offsetN: state.offsetN,
				groupByCols: groupBy,
				hasCount: hasCount,
			});
			reset(state);
			reject(new Error("mocked db failure"));
			return;
		}
		let value: unknown;
		if (proj.includes("snapshotStartTime") && proj.includes("snapshotRequestId")) {
			value = [{ snapshotStartTime: new Date("2025-02-10T00:00:00Z"), snapshotRequestId: "req-zzzz" }];
		} else if (fifo.length > 0) {
			value = fifo.shift();
		} else {
			const kind = classify(proj, groupBy, state);
			if (kind === "fifo") {
				value = [];
			} else {
				const queue = namedQueues[kind];
				if (!queue) {
					value = [];
				} else if (queue.multi) {
					// multi 模式：每条 await 消耗一个值；未配置时按队列类型兜底（count 默认 [{count:0}]、其他 []）。
					const raw = queue.values.length > 0 ? queue.values.shift() : kind === "count" ? [{ count: 0 }] : [];
					value = Array.isArray(raw) ? raw : [raw];
				} else {
					// 单元模式（data 队列）：整个数组是单次 await 的结果，未配置返回 []。
					value = queue.values.length > 0 ? queue.values[0] : [];
				}
			}
		}
		calls.push({
			projection: proj,
			projectionSql: state.projectionSql,
			whereSql: state.whereSql,
			orderSql: state.orderSql,
			limitN: state.limitN,
			offsetN: state.offsetN,
			groupByCols: groupBy,
			hasCount: hasCount,
		});

		reset(state);
		resolve(value);
	};

	// 每个 select() 调用都创建一个新的 builder，拥有独立 state。
	// 这样当生产代码 `const dataQuery = db.select(...).from(...)` 先建好数据查询链，
	// 再调用 `db.select(...).where(...).then()` 做 count 查询时，两条链的 state 不会互相覆盖。
	const buildProxy = (state: BuilderState): unknown =>
		new Proxy(
			{},
			{
				get: (_t, prop) => {
					if (prop === "select") {
						return (spec?: Record<string, unknown>) => {
							const childState = newBuilder(spec ? Object.keys(spec) : [], spec ? describeObject(spec) : null);
							return buildProxy(childState);
						};
					}
					if (prop === "execute") {
						return (query: unknown) => {
							const raw = newBuilder();
							raw.whereSql = describeObject(query);
							return new Promise((resolve, reject) => applyThen(raw, (rows) => resolve({ rows }), reject));
						};
					}
					if (typeof prop === "symbol") {
						return undefined;
					}
					if (prop === "then") {
						return (resolve: (v: unknown) => void, reject: (e: unknown) => void) => applyThen(state, resolve, reject);
					}
					if (prop === "_calls") {
						return calls;
					}
					if (prop === "_failAfter") {
						return (n: number) => {
							failAt = n;
						};
					}
					return (...args: unknown[]) => {
						if (prop === "where") {
							state.whereSql = args[0] === undefined ? null : describeObject(args[0]);
						} else if (prop === "orderBy") {
							state.orderSql = describeObject(args[0]);
						} else if (prop === "limit") {
							state.limitN = args[0] as number;
						} else if (prop === "offset") {
							state.offsetN = args[0] as number;
						} else if (prop === "groupBy") {
							state.groupByCols = (args as Array<{ name?: string }>).map((c) => c.name ?? "<col>");
						}
						return buildProxy(state);
					};
				},
			},
		);

	const rootState = newBuilder();
	const proxy = buildProxy(rootState);

	return {
		db: proxy,
		calls: calls,
		failAfter: (n: number) => {
			failAt = n;
		},
	};
}

/** /spend/logs/ui 测试用数据 — 含 session_id 让 enrichment 能命中 */
const SAMPLE_UI_ROW = {
	request_id: "req-1",
	call_type: "completion",
	api_key: "sk-test",
	spend: 0.5,
	total_tokens: 100,
	prompt_tokens: 60,
	completion_tokens: 40,
	startTime: new Date("2025-02-10T00:00:00Z"),
	endTime: new Date("2025-02-10T00:01:00Z"),
	model: "gpt-4",
	model_id: "gpt-4-0613",
	model_group: "gpt-4",
	custom_llm_provider: "openai",
	api_base: "https://api.openai.com",
	user: "user-1",
	metadata: {},
	cache_hit: "",
	cache_key: "",
	request_tags: [],
	team_id: null,
	organization_id: null,
	end_user: null,
	requester_ip_address: null,
	session_id: "session-A",
	session_group_type: "session_id",
	session_group_id: "session-A",
	status: "success",
	mcp_namespaced_tool_name: null,
	agent_id: null,
	request_duration_ms: 1000,
};

/** /spend/logs/ui/active 测试用数据 — 在途行带账号三列，spend/token 仍是占位值。 */
const SAMPLE_ACTIVE_ROW = {
	request_id: "req-active-1",
	call_type: "completion",
	api_key: "sk-test",
	spend: 0,
	total_tokens: 0,
	prompt_tokens: 0,
	completion_tokens: 0,
	startTime: new Date("2025-02-10T00:00:00Z"),
	endTime: new Date("2025-02-10T00:00:05Z"),
	model: "codex/gpt-5.1",
	model_id: "deployment-codex",
	model_group: "codex",
	custom_llm_provider: "codex",
	api_base: "https://chatgpt.com/backend-api/codex",
	user: "user-1",
	metadata: {},
	request_tags: [],
	team_id: null,
	organization_id: null,
	end_user: null,
	requester_ip_address: null,
	session_id: "session-A",
	status: "in_progress",
	request_duration_ms: 5000,
	upstream_account_kind: "subscription",
	upstream_account_id: "account-1",
	upstream_account_provider: "codex",
};

function makeAppWithAuth(db: unknown, auth?: UserAPIKeyAuth): express.Express {
	const app = express();
	app.use(express.json());
	const passThroughAuth: RequestHandler = (req: Request, _res: Response, next: NextFunction) => {
		if (auth) {
			req.auth = auth;
		}
		next();
	};
	const router = express.Router();
	router.use(passThroughAuth);
	registerSpendManagementEndpoints(router, db as never);
	app.use(router);
	return app;
}

function freezeNow(iso: string): jest.SpyInstance {
	const fixed = new Date(iso);
	const OriginalDate = Date;
	const mockImpl = function (...args: unknown[]): Date {
		if (args.length === 0) {
			return new OriginalDate(fixed.getTime());
		}
		return new (OriginalDate as unknown as new (...a: unknown[]) => Date)(...args);
	};
	return jest
		.spyOn(globalThis as unknown as { Date: typeof Date }, "Date")
		.mockImplementation(mockImpl as never) as unknown as jest.SpyInstance;
}

beforeEach(() => {
	// 鉴权仓储缓存是进程内单例，而本套件每个用例都新建一个 makeMockDb；不清掉会让上一个
	// 用例缓存的 team/user 行决定下一个用例的可见性判断，表现为随机 401/403。
	authRepositoryCache.clear();
});

const PROXY_ADMIN_AUTH: UserAPIKeyAuth = {
	api_key: "sk-test-master",
	user_id: "default_user_id",
	user_role: "proxy_admin",
};

const INTERNAL_USER_AUTH: UserAPIKeyAuth = {
	api_key: "sk-test-internal",
	user_id: "internal-user-1",
	user_role: "internal_user",
};

const CLAUDE_CODE_SESSION_UUID = "123e4567-e89b-12d3-a456-426614174000";
const CLAUDE_CODE_USER_ID = `user_device-1_account__session_${CLAUDE_CODE_SESSION_UUID}`;

describe("SpendManagementEndpoint — 响应 shape 兼容 WebUI Tremor BarChart", () => {
	describe("/global/spend/keys", () => {
		it("returns every aggregated key without applying a SQL limit", async () => {
			const { db, calls } = makeMockDb({
				data: [
					{ api_key: "sk-first", total_spend: 10, total_tokens: 100 },
					{ api_key: "sk-last", total_spend: 1, total_tokens: 10 },
				],
			});
			const res = await request(makeAppWithAuth(db)).get("/global/spend/keys?limit=1");
			expect(res.status).toBe(200);
			expect(res.body).toHaveLength(2);
			expect(calls[0]?.limitN).toBeNull();
		});
	});
	describe("/global/activity", () => {
		it("顶层严格对齐 Python/WebUI shape，且 sum_api_requests / sum_total_tokens 为有限 number", async () => {
			const { db } = makeMockDb({
				data: [
					{ date: "2025-01-15", api_requests: 10, total_tokens: 2000 },
					{ date: "2025-01-16", api_requests: 20, total_tokens: 4000 },
				],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/activity?start_date=2025-01-01&end_date=2025-01-31");
			expect(res.status).toBe(200);
			const b = res.body as Record<string, unknown>;
			expect(Object.keys(b).sort()).toEqual(["daily_data", "sum_api_requests", "sum_total_tokens"]);
			expect(Array.isArray(b.daily_data)).toBe(true);
			expect(Number.isFinite(b.sum_api_requests as number)).toBe(true);
			expect(Number.isFinite(b.sum_total_tokens as number)).toBe(true);
			expect(b.sum_api_requests).toBe(30);
			expect(b.sum_total_tokens).toBe(6000);
			for (const d of b.daily_data as Array<Record<string, unknown>>) {
				expect(Object.keys(d).sort()).toEqual(["api_requests", "date", "total_tokens"]);
				expect(typeof d.date).toBe("string");
				expect(Number.isFinite(d.api_requests as number)).toBe(true);
				expect(Number.isFinite(d.total_tokens as number)).toBe(true);
			}
		});

		it("空结果兜底：所有 sum_* = 0", async () => {
			const { db } = makeMockDb({ data: [] });
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/activity?start_date=2025-01-01&end_date=2025-01-31");
			expect(res.status).toBe(200);
			const b = res.body as Record<string, unknown>;
			expect(Object.keys(b).sort()).toEqual(["daily_data", "sum_api_requests", "sum_total_tokens"]);
			expect(b.daily_data).toEqual([]);
			expect(b.sum_api_requests).toBe(0);
			expect(b.sum_total_tokens).toBe(0);
		});
	});
	describe("/global/activity/model", () => {
		it("每 model 含 sum_api_requests/sum_total_tokens；daily_data 字段为 api_requests/total_tokens", async () => {
			const { db } = makeMockDb({
				data: [
					{ model: "gpt-4", date: "2025-01-15", api_requests: 5, total_tokens: 100 },
					{ model: "gpt-4", date: "2025-01-16", api_requests: 7, total_tokens: 200 },
					{ model: "claude", date: "2025-01-15", api_requests: 3, total_tokens: 50 },
				],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/activity/model?start_date=2025-01-01&end_date=2025-01-31");
			expect(res.status).toBe(200);
			expect(Array.isArray(res.body)).toBe(true);
			for (const m of res.body as Array<Record<string, unknown>>) {
				expect(typeof m.model).toBe("string");
				expect(Number.isFinite(m.sum_api_requests as number)).toBe(true);
				expect(Number.isFinite(m.sum_total_tokens as number)).toBe(true);
				expect(Array.isArray(m.daily_data)).toBe(true);
				for (const d of m.daily_data as Array<Record<string, unknown>>) {
					expect(typeof d.date).toBe("string");
					expect(d).toHaveProperty("api_requests");
					expect(d).toHaveProperty("total_tokens");
					expect(Number.isFinite(d.api_requests as number)).toBe(true);
					expect(Number.isFinite(d.total_tokens as number)).toBe(true);
				}
			}
		});
	});

	describe("/global/spend/teams", () => {
		it("teams 为字符串数组；daily_spend 每项含 date + team_id 有限 number；total_spend_per_team 保留对象数组", async () => {
			let callCount = 0;
			const fluent: any = new Proxy(
				{},
				{
					get: (_t, prop) => {
						if (prop === "then") {
							return (resolve: (v: unknown) => void) => {
								if (callCount === 0) {
									resolve([
										{ team_id: "team-a", total_spend: 12.5, total_tokens: 500 },
										{ team_id: "team-b", total_spend: 7.5, total_tokens: 300 },
									]);
								} else {
									resolve([
										{ team_id: "team-a", date: "2025-01-15", spend: 5 },
										{ team_id: "team-b", date: "2025-01-15", spend: 3 },
									]);
								}
								callCount++;
							};
						}
						return () => fluent;
					},
				},
			);
			const db: any = { select: () => fluent };
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/spend/teams");
			expect(res.status).toBe(200);
			const b = res.body as Record<string, unknown>;
			expect(Array.isArray(b.teams)).toBe(true);
			for (const t of b.teams as string[]) {
				expect(typeof t).toBe("string");
			}
			expect(b.teams).toContain("team-a");
			expect(b.teams).toContain("team-b");
			expect(Array.isArray(b.total_spend_per_team)).toBe(true);
			for (const t of b.total_spend_per_team as Array<Record<string, unknown>>) {
				expect(typeof t.team_id).toBe("string");
				expect(Number.isFinite(t.total_spend as number)).toBe(true);
				expect(Number.isFinite(t.total_tokens as number)).toBe(true);
			}
			expect(Array.isArray(b.daily_spend)).toBe(true);
			for (const d of b.daily_spend as Array<Record<string, unknown>>) {
				expect(typeof d.date).toBe("string");
				expect(d.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
				for (const [k, v] of Object.entries(d)) {
					if (k === "date") {
						continue;
					}
					expect(Number.isFinite(v as number)).toBe(true);
				}
			}
		});
	});

	describe("/global/spend/tags", () => {
		it("spend_per_tag 每项含 name/spend（BarChart index=name categories=[spend]）", async () => {
			const { db } = makeMockDb({
				data: [
					{ tag: "prod", total_spend: 5.5, total_tokens: 1000 },
					{ tag: "dev", total_spend: 1.25, total_tokens: 500 },
				],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/spend/tags");
			expect(res.status).toBe(200);
			const b = res.body as Record<string, unknown>;
			expect(Array.isArray(b.spend_per_tag)).toBe(true);
			for (const t of b.spend_per_tag as Array<Record<string, unknown>>) {
				expect(typeof t.name).toBe("string");
				expect(Number.isFinite(t.spend as number)).toBe(true);
				expect(typeof t.tag).toBe("string");
				expect(Number.isFinite(t.total_spend as number)).toBe(true);
				expect(Number.isFinite(t.total_tokens as number)).toBe(true);
			}
		});
	});

	describe("/spend/tags", () => {
		it("按 request tag 聚合：每项仅含 individual_request_tag/log_count/total_spend（对齐 Python get_spend_by_tags）", async () => {
			const { db } = makeMockDb({
				data: [{ individual_request_tag: "prod", log_count: 205, total_spend: 6.6 }],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/spend/tags");
			expect(res.status).toBe(200);
			expect(Array.isArray(res.body)).toBe(true);
			for (const t of res.body as Array<Record<string, unknown>>) {
				expect(Object.keys(t).sort()).toEqual(["individual_request_tag", "log_count", "total_spend"]);
				expect(typeof t.individual_request_tag).toBe("string");
				expect(Number.isFinite(t.log_count as number)).toBe(true);
				expect(Number.isFinite(t.total_spend as number)).toBe(true);
			}
		});
	});

	describe("/global/spend/logs (Python MonthlyGlobalSpend 语义)", () => {
		afterEach(() => {
			jest.restoreAllMocks();
		});

		it("DB 命中聚合：仅返回有数据日期，每项仅含 date/spend，不零填充", async () => {
			const { db } = makeMockDb({
				data: [
					{ date: "2025-02-10", spend: 3.5 },
					{ date: "2025-02-12", spend: 7.25 },
				],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/spend/logs");
			expect(res.status).toBe(200);
			const body = res.body as Array<Record<string, unknown>>;
			expect(Array.isArray(body)).toBe(true);
			expect(body.length).toBe(2);
			for (const row of body) {
				expect(Object.keys(row).sort()).toEqual(["date", "spend"]);
				expect(typeof row.date).toBe("string");
				expect(row.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
				expect(Number.isFinite(row.spend as number)).toBe(true);
			}
		});

		it("空 DB：返回空数组（不补 spend=0 占位行）", async () => {
			const { db } = makeMockDb({ data: [] });
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/spend/logs");
			expect(res.status).toBe(200);
			expect(res.body).toEqual([]);
		});

		it("api_key 过滤：行内补 api_key 字段（对齐 MonthlyGlobalSpendPerKey）", async () => {
			const { db } = makeMockDb({
				data: [{ date: "2025-02-10", spend: 3.5, api_key: "sk-abc" }],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/global/spend/logs?api_key=sk-abc");
			expect(res.status).toBe(200);
			const body = res.body as Array<Record<string, unknown>>;
			expect(body.length).toBe(1);
			expect(Object.keys(body[0] as Record<string, unknown>).sort()).toEqual(["api_key", "date", "spend"]);
			expect(body[0]?.api_key).toBe("sk-abc");
		});
	});

	describe("/spend/logs (旧分页契约)", () => {
		afterEach(() => {
			jest.restoreAllMocks();
		});

		it("无过滤+DB 命中：返回分页对象", async () => {
			freezeNow("2025-02-15T12:00:00Z");
			const { db } = makeMockDb({
				data: [
					{ startTime: new Date("2025-02-10T00:00:00Z"), spend: 2.5, total_tokens: 500 },
					{ startTime: new Date("2025-02-11T00:00:00Z"), spend: 1.25, total_tokens: 200 },
				],
				count: [{ count: 2 }],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/spend/logs");
			expect(res.status).toBe(200);
			const body = res.body as Record<string, unknown>;
			expect(Array.isArray(body.data)).toBe(true);
			expect(typeof body.page).toBe("number");
			expect(typeof body.pageSize).toBe("number");
			expect(typeof body.total).toBe("number");
			expect(typeof body.hasMore).toBe("boolean");
			expect(body.total).toBe(2);
		});

		it("默认返回轻量行，不读取 messages/proxy/response 正文", async () => {
			freezeNow("2025-02-15T12:00:00Z");
			const { db, calls } = makeMockDb({
				data: [{ startTime: new Date("2025-02-10T00:00:00Z"), spend: 2.5, total_tokens: 500 }],
				count: [{ count: 1 }],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/spend/logs?page_size=100");
			expect(res.status).toBe(200);
			const dataCall = calls.find((call) => call.projection.includes("request_id") && call.projection.includes("spend"));
			expect(dataCall?.projection).not.toContain("messages");
			expect(dataCall?.projection).not.toContain("proxy_server_request");
			expect(dataCall?.projection).not.toContain("response");
			expect(dataCall?.projection).toContain("cache_read_input_tokens");
		});

		it("include_content=true 才读取正文，并把单页硬限制为 50 行", async () => {
			freezeNow("2025-02-15T12:00:00Z");
			const { db, calls } = makeMockDb({
				data: [
					{
						startTime: new Date("2025-02-10T00:00:00Z"),
						spend: 2.5,
						total_tokens: 500,
						messages: {},
						proxy_server_request: {},
						response: {},
					},
				],
				count: [{ count: 1 }],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/spend/logs?include_content=true&page_size=1000");
			expect(res.status).toBe(200);
			expect(res.body.pageSize).toBe(50);
			const dataCall = calls.find((call) => call.projection.length === 0);
			expect(dataCall).toBeDefined();
		});

		it("带过滤 (api_key) + DB 命中：返回分页明细", async () => {
			freezeNow("2025-02-15T12:00:00Z");
			const { db } = makeMockDb({
				data: [{ startTime: new Date("2025-02-10T00:00:00Z"), api_key: "sk-x", spend: 0.5, total_tokens: 10 }],
				count: [{ count: 1 }],
			});
			const app = makeAppWithAuth(db);
			const res = await request(app).get("/spend/logs").query({ api_key: "sk-x" });
			expect(res.status).toBe(200);
			const body = res.body as Record<string, unknown>;
			expect(Array.isArray(body.data)).toBe(true);
			expect((body.data as Array<Record<string, unknown>>)[0]?.spend).toBe(0.5);
		});
	});

	describe("/spend/logs/ui & /spend/logs/v2 — Python parity", () => {
		afterEach(() => {
			jest.restoreAllMocks();
		});

		describe("参数校验", () => {
			it("UI 缺 start_date 时不过滤时间下界并返回 200", async () => {
				// Dashboard 的 All Time 档位：两个日期都不传，列表与总数都不带时间谓词。
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui");

				expect(res.status).toBe(200);
				expect(res.body.total).toBe(1);
				const countCall = calls.find((call) => call.hasCount);
				expect(countCall?.whereSql).not.toContain("startTime");
			});

			it("UI 只给 end_date 时按上界过滤并返回 200", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?end_date=2025-02-15 23:59:59");

				expect(res.status).toBe(200);
				const countCall = calls.find((call) => call.hasCount);
				expect(countCall?.whereSql).toContain("startTime");
				expect(countCall?.whereSql).not.toContain(">=");
			});

			it("/spend/logs/v2 缺 start_date 仍返回 400", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/v2?end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(400);
			});

			it("/spend/logs/ui 缺 end_date 时按服务端 now 取上界并返回 200", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00");
				expect(res.status).toBe(200);
				expect(res.body.total).toBe(1);
			});

			it("/spend/logs/v2 缺 end_date 仍返回 400", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/v2?start_date=2025-02-01");
				expect(res.status).toBe(400);
			});

			it("UI 路径只接受 YYYY-MM-DD HH:MM:SS，传 YYYY-MM-DD 返回 400", async () => {
				const { db } = makeMockDb({ data: [], count: [{ count: 0 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01&end_date=2025-02-15");
				expect(res.status).toBe(400);
			});

			it("/spend/logs/v2 接受 YYYY-MM-DD", async () => {
				const { db } = makeMockDb({
					data: [SAMPLE_UI_ROW],
					count: [{ count: 1 }],
				});
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/v2?start_date=2025-02-01&end_date=2025-02-15");
				expect(res.status).toBe(200);
				const body = res.body as Record<string, unknown>;
				expect(body.total).toBe(1);
			});

			it("/spend/logs/v2 也接受 YYYY-MM-DD HH:MM:SS", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/v2?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(200);
			});

			it("非法 sort_by 返回 400", async () => {
				const { db } = makeMockDb({ data: [], count: [{ count: 0 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&sort_by=hacker_field",
				);
				expect(res.status).toBe(400);
			});

			it("非法 sort_order 返回 400", async () => {
				const { db } = makeMockDb({ data: [], count: [{ count: 0 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&sort_order=sideways",
				);
				expect(res.status).toBe(400);
			});

			it("非数字 min_spend 返回 400", async () => {
				const { db } = makeMockDb({ data: [], count: [{ count: 0 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&min_spend=cheap",
				);
				expect(res.status).toBe(400);
			});
		});

		describe("sort_by 白名单", () => {
			for (const field of ["spend", "total_tokens", "startTime", "endTime", "request_duration_ms"]) {
				it(`sort_by=${field} 通过`, async () => {
					const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
					const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
					const res = await request(app).get(
						`/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&sort_by=${field}`,
					);
					expect(res.status).toBe(200);
				});
			}
		});

		describe("过滤", () => {
			it.each([
				["api_key", "sk-test"],
				["user_id", "user-1"],
				["request_id", "req-1"],
				["team_id", "team-1"],
				["model", "gpt-4"],
				["model_id", "gpt-4-0613"],
				["end_user", "end-user-1"],
			])("%s 过滤通过", async (filterKey, filterValue) => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					`/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&${filterKey}=${filterValue}`,
				);
				expect(res.status).toBe(200);
			});

			it("结算后仍可按请求别名筛选并统计总数", async () => {
				const { db, calls } = makeMockDb({ data: [], count: [{ count: 0 }] });
				await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/ui?model=demo-alias").expect(200);
				const count = calls.find((call) => call.hasCount);
				expect(count?.whereSql).toContain("model_group");
				expect(count?.whereSql?.match(/demo-alias/g)?.length).toBeGreaterThanOrEqual(2);
			});

			it.each(["ui?start_date=2025-02-29 00:00:00", "v2?start_date=2025-01-01 25:60:00&end_date=2025-02-01"])(
				"拒绝溢出的日志日期 %s",
				async (path) => {
					const { db } = makeMockDb({ data: [], count: [{ count: 0 }] });
					await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH))
						.get("/spend/logs/" + path)
						.expect(400);
				},
			);

			it("model_id 重复传多个部署 ID 时按 IN 过滤", async () => {
				// Logs 的 Model 列多选后，URL/查询用重复的 model_id 表达多个部署 ID。
				// 单值仍是等值；两个及以上必须走 IN，否则「任一命中」会被错误地当成 AND。
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&model_id=dep-1&model_id=dep-2",
				);

				expect(res.status).toBe(200);
				const countCall = calls.find((call) => call.hasCount);
				expect(countCall?.whereSql).toContain("model_id");
				expect(countCall?.whereSql).toContain("dep-1");
				expect(countCall?.whereSql).toContain("dep-2");
			});

			it("model_id 单个值仍按等值过滤", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&model_id=dep-1",
				);

				expect(res.status).toBe(200);
				const countCall = calls.find((call) => call.hasCount);
				expect(countCall?.whereSql).toContain("model_id");
				expect(countCall?.whereSql).toContain("dep-1");
			});

			it("min_spend / max_spend 范围过滤", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&min_spend=0.1&max_spend=2",
				);
				expect(res.status).toBe(200);
			});

			it("status_filter=success 通过", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&status_filter=success",
				);
				expect(res.status).toBe(200);
			});

			it("include_active=true 且按 startTime 排序时将两张表按请求开始时间混排", async () => {
				const activeRow = {
					...SAMPLE_UI_ROW,
					request_id: "req-active",
					startTime: new Date("2025-02-09T23:59:00Z"),
					spend: 0,
					total_tokens: 0,
					prompt_tokens: 0,
					completion_tokens: 0,
					endTime: new Date("2025-02-10T00:00:30Z"),
					completionStartTime: null,
					metadata: { status: "in_progress" },
					session_id: null,
					session_group_key: null,
					status: "in_progress",
					request_duration_ms: 30_000,
				};
				const { db } = makeMockDb({
					responses: [
						[
							{
								completed: "1",
								active: "1",
								keys: [
									{ request_id: "req-1", source: "spend" },
									{ request_id: "req-active", source: "active" },
								],
							},
						],
						[SAMPLE_UI_ROW],
						[activeRow],
						[],
					],
				});
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&include_active=true",
				);

				expect(res.status).toBe(200);
				expect(res.body.total).toBe(2);
				// 页头用这个数字说明当前视图里还有多少请求在处理；它和 total 来自同一次 count。
				expect(res.body.active_total).toBe(1);
				expect(res.body.data).toHaveLength(2);
				expect(res.body.data[0]).toMatchObject({ request_id: "req-1", status: "success" });
				expect(res.body.data[1]).toMatchObject({
					request_id: "req-active",
					status: "in_progress",
					session_total_count: 1,
				});
			});

			it.each(["in_progress", "queued"])("仅看 %s 时直接读取在途行，避免回表时混入已结算请求", async (status) => {
				const activeRow = {
					...SAMPLE_UI_ROW,
					request_id: "req-active",
					status: "in_progress",
					metadata: { status },
				};
				const { db, calls } = makeMockDb({
					responses: [[{ count: 1 }], [activeRow], [{ session_group_key: "s:session-A", total: 8 }]],
				});
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
					`/spend/logs/ui?include_active=true&status_filter=${status}&model_id=dep-a&model_id=dep-b`,
				);
				expect(res.status).toBe(200);
				expect(res.body.total).toBe(1);
				expect(res.body.active_total).toBe(1);
				expect(res.body.data[0]).toMatchObject({ request_id: "req-active", metadata: { status }, session_total_count: 9 });
				expect(calls.some((call) => call.whereSql?.includes("LiteLLM_SpendLogs"))).toBe(false);
				expect(calls[1]?.whereSql).toContain("dep-a");
				expect(calls[1]?.whereSql).toContain("dep-b");
				expect(calls[1]?.whereSql).toContain(status);
			});

			it("筛选已结算状态时保留 active_total=0，不查询在途表", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
					"/spend/logs/ui?include_active=true&status_filter=success",
				);
				expect(res.status).toBe(200);
				expect(res.body.active_total).toBe(0);
				expect(res.body.data).toHaveLength(1);
				expect(calls.some((call) => call.whereSql?.includes("LiteLLM_ActiveRequests"))).toBe(false);
			});

			it("include_active 缺省时响应不带 active_total", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");

				expect(res.status).toBe(200);
				expect(res.body.active_total).toBeUndefined();
			});

			it("include_active=true 时同一个 request_id 不会因为结算竞态在一页里出现两次", async () => {
				// 取键后在途请求已结算，读取在途行时查不到，再从已结算表补齐。
				const settledRow = {
					...SAMPLE_UI_ROW,
					request_id: "req-settled",
					startTime: new Date("2025-02-09T23:59:00Z"),
					status: "success",
				};
				const { db } = makeMockDb({
					responses: [
						[{ completed: "0", active: "1", keys: [{ request_id: "req-settled", source: "active" }] }],
						[],
						[settledRow],
						[],
					],
				});
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&include_active=true",
				);

				expect(res.status).toBe(200);
				expect(res.body.data.map((row: { request_id: string }) => row.request_id)).toEqual(["req-settled"]);
				expect(res.body.data[0]).toMatchObject({ status: "success", spend: 0.5 });
			});

			it("include_active=true 且排序字段无进行中值时仍将进行中请求固定置顶", async () => {
				const activeRow = {
					...SAMPLE_UI_ROW,
					request_id: "req-active",
					spend: 0,
					total_tokens: 0,
					prompt_tokens: 0,
					completion_tokens: 0,
					endTime: new Date("2025-02-10T00:00:30Z"),
					completionStartTime: null,
					metadata: { status: "in_progress" },
					session_id: null,
					session_group_key: null,
					status: "in_progress",
					request_duration_ms: 30_000,
				};
				const { db } = makeMockDb({
					responses: [
						[{ count: 1 }],
						[{ count: 1 }],
						[{ request_id: "req-active" }],
						[activeRow],
						[{ request_id: "req-1" }],
						[SAMPLE_UI_ROW],
						[],
					],
				});
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&include_active=true&sort_by=spend&sort_order=desc",
				);

				expect(res.status).toBe(200);
				expect(res.body.data).toHaveLength(2);
				expect(res.body.data[0]).toMatchObject({ request_id: "req-active", status: "in_progress" });
				expect(res.body.data[1]).toMatchObject({ request_id: "req-1", status: "success" });
			});

			it.each([
				["key_alias", "alias"],
				["error_code", "404"],
				["error_message", "timeout"],
			])("表头过滤 %s 通过", async (filterKey, filterValue) => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					`/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&${filterKey}=${filterValue}`,
				);
				expect(res.status).toBe(200);
			});

			it("key_alias / error_code 过滤读冗余列，error_message 仍读 metadata", async () => {
				// 这两个过滤原先直接读 metadata，要为窗口内每一行解压整份 TOAST（24h 冷缓存 9–40 s）。
				// 改读写入时同源落库的列后，谓词里不应再出现 metadata 的别名路径。
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&key_alias=alias&error_code=404&error_message=timeout",
				);

				expect(res.status).toBe(200);
				const countCall = calls.find((call) => call.hasCount);
				expect(countCall?.whereSql).toContain("key_alias");
				expect(countCall?.whereSql).not.toContain("user_api_key_alias");
				// error_message 仍是自由文本，保留 metadata 路径
				expect(countCall?.whereSql).toContain("error_information");
			});

			it("session_id 按会话分组键做包含过滤，不把 r: 请求键当作会话", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&session_id=SESSION-AbC",
				);

				expect(res.status).toBe(200);
				const countCall = calls.find((call) => call.hasCount);
				expect(countCall?.whereSql).toContain("session_group_key");
				expect(countCall?.whereSql).toContain("s:%");
				expect(countCall?.whereSql).toContain("c:%");
				expect(countCall?.whereSql).toContain("session-abc");
				expect(countCall?.whereSql).not.toContain("r:%");
			});

			it("完整会话 UUID 使用规范键精确匹配，避免全表 contains 扫描", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const sessionUuid = "988bc49c-ec74-4edd-a81d-5f06ff670b0d";
				const res = await request(app).get(
					`/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&session_id=${sessionUuid}`,
				);

				expect(res.status).toBe(200);
				const countCall = calls.find((call) => call.hasCount);
				expect(countCall?.whereSql).toContain("session_group_key");
				expect(countCall?.whereSql).toContain(`s:${sessionUuid}`);
				expect(countCall?.whereSql).toContain(`c:${sessionUuid}`);
				expect(countCall?.whereSql).not.toContain("strpos");
				expect(countCall?.whereSql).not.toContain("LIKE");
			});

			it("include_active 时进行中请求同样按 session_id 过滤", async () => {
				const { db, calls } = makeMockDb({ responses: [[{ completed: "0", active: "0", keys: [] }]] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&include_active=true&session_id=session-a",
				);

				expect(res.status).toBe(200);
				expect(calls[0]?.whereSql).toContain("litellm_session_group_key");
				expect(calls[0]?.whereSql).toContain("session-a");
			});
		});

		describe("显式列投影", () => {
			it("主查询选择 Python UI 列；不选择重 JSON 列和 Python schema 不存在字段", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(200);
				const dataCall = calls.find((c) => c.projection.includes("request_id") && c.projection.includes("spend"));
				expect(dataCall).toBeDefined();
				const proj = dataCall!.projection;
				expect(proj).toContain("request_id");
				expect(proj).toContain("api_key");
				expect(proj).toContain("spend");
				expect(proj).toContain("startTime");
				expect(proj).toContain("endTime");
				expect(proj).toContain("session_id");
				expect(proj).toContain("status");
				expect(proj).toContain("team_id");
				expect(proj).toContain("user");
				expect(proj).toContain("end_user");
				expect(proj).not.toContain("messages");
				expect(proj).not.toContain("response");
				expect(proj).not.toContain("proxy_server_request");
				expect(proj).not.toContain("standard_logging_object");
			});

			it("orderBy + limit + offset 正确应用", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 5 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&page=2&page_size=10&sort_by=spend&sort_order=asc",
				);
				expect(res.status).toBe(200);
				const dataCall = calls.find((c) => c.limitN === 10);
				expect(dataCall).toBeDefined();
				expect(dataCall!.offsetN).toBe(10);
				expect(dataCall!.orderSql).not.toBeNull();
			});
		});

		describe("分页大小", () => {
			it("page_size=1001 clamps to 1000 with matching query and response metadata", async () => {
				const { db, calls } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&page=2&page_size=1001",
				);

				expect(res.status).toBe(200);
				expect(calls.find((call) => call.limitN === 1000)?.offsetN).toBe(1000);
				expect(res.body).toMatchObject({ page: 2, page_size: 1000, total: 1, total_pages: 1 });
			});
		});

		describe("日志详情", () => {
			it("/spend/logs/ui/:request_id 返回详情抽屉需要的重 JSON 列", async () => {
				const detailRow = {
					messages: [{ role: "user", content: "hello" }],
					response: { id: "chatcmpl-test" },
					proxy_server_request: { model: "gpt-5.5" },
				};
				const { db } = makeMockDb({ data: [detailRow] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);

				const res = await request(app).get("/spend/logs/ui/req-1?start_date=2025-02-01 00:00:00");

				expect(res.status).toBe(200);
				expect(res.body).toEqual(detailRow);
			});

			it("日志详情将实际外呼耗时放在 metadata 中，旧记录不补零", async () => {
				const timing = {
					attempts: [{ model: "last", start_ms: 33, duration_ms: 40, headers_ms: 9, status_code: 200, outcome: "success" }],
					ttft_overhead_ms: 0,
				};
				const detail = { messages: [], response: {}, proxy_server_request: {} };
				const { db } = makeMockDb({ data: [{ ...detail, fallback_timing: timing }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui/timed");
				expect(res.status).toBe(200);
				expect(res.body).toEqual({ ...detail, metadata: { fallback_timing: timing } });
			});

			it("/spend/logs/ui/:request_id 为管理员解析最终实际使用的订阅账号", async () => {
				const { db } = makeMockDb({
					responses: [
						[{ messages: [], response: {}, proxy_server_request: {} }],
						[
							{
								request_id: "req-account",
								account_kind: "subscription",
								account_id: "account-1",
								provider: "codex",
							},
						],
						[
							{
								id: "account-1",
								accountKey: "codex-owner.json",
								provider: "codex",
								email: "owner@example.com",
								label: null,
								trashedAt: null,
							},
						],
					],
				});
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/ui/req-account");

				expect(res.status).toBe(200);
				expect(res.body.upstream_account).toEqual({
					kind: "subscription",
					id: "account-1",
					label: "codex/owner@example.com",
					provider: "codex",
					trashed: false,
					deleted: false,
				});
			});

			it("/spend/logs/ui/batch 用同一归因结果补上最终上游账号", async () => {
				const { db } = makeMockDb({
					responses: [
						[
							{
								request_id: "req-credential",
								messages: [{ role: "user", content: "hello" }],
								response: {},
								proxy_server_request: {},
							},
						],
						[
							{
								request_id: "req-credential",
								account_kind: "credential",
								account_id: "minimax-production",
								provider: "minimax",
							},
						],
						[{ name: "minimax-production", provider: "minimax" }],
					],
				});
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH))
					.post("/spend/logs/ui/batch")
					.send({ requests: [{ request_id: "req-credential", start_date: "2025-02-01 00:00:00" }] });

				expect(res.status).toBe(200);
				expect(res.body.data[0].upstream_account).toEqual({
					kind: "credential",
					id: "minimax-production",
					label: "minimax-production",
					provider: "minimax",
					trashed: false,
					deleted: false,
				});
			});

			it("非管理员的详情不返回上游账号，也不查询账号关联", async () => {
				const detailRow = { messages: [], response: {}, proxy_server_request: {} };
				const { db, calls } = makeMockDb({ responses: [[{ request_id: "req-1" }], [], [detailRow]] });

				const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get("/spend/logs/ui/req-1");

				expect(res.status).toBe(200);
				expect(res.body).not.toHaveProperty("upstream_account");
				expect(calls.some((call) => call.projection.includes("account_kind"))).toBe(false);
			});

			it("/spend/logs/ui/batch 按 compact 形状组装块引用，避免批量补缺重复展开同一份消息", async () => {
				const messages = Array.from({ length: 5 }, (_, index) => ({
					role: index % 2 === 0 ? "user" : "assistant",
					content: `m-${index}`,
				}));
				const encoded = collectSpendLogBlocks({
					messages,
					proxyServerRequest: { body: { messages }, upstream_request: { body: { messages } } },
				});
				const { db } = makeMockDb({
					responses: [
						[
							{
								request_id: "req-compact",
								response: {},
								messages: encoded.messages,
								proxy_server_request: encoded.proxyServerRequest,
							},
						],
						encoded.blocks,
					],
				});

				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH))
					.post("/spend/logs/ui/batch")
					.send({ requests: [{ request_id: "req-compact", start_date: "2025-02-01 00:00:00" }] });

				expect(res.status).toBe(200);
				const row = res.body.data[0] as Record<string, unknown>;
				expect(row.messages).toEqual(messages);
				const proxy = row.proxy_server_request as {
					body: Record<string, unknown>;
					upstream_request: { body: Record<string, unknown> };
				};
				expect(proxy.body).toMatchObject({ _litellm_ref_messages: SPEND_LOG_SAME_AS_MESSAGES });
				expect(proxy.body.messages).toBeUndefined();
				expect(proxy.upstream_request.body).toMatchObject({ _litellm_ref_messages: SPEND_LOG_SAME_AS_MESSAGES });
			});

			it("/spend/logs/ui/batch 将多条详情合并为一次 DB 查询并保持请求顺序", async () => {
				const { db, calls } = makeMockDb({
					data: [
						{
							request_id: "req-2",
							messages: [{ role: "user", content: "second" }],
							response: { id: "response-2" },
							proxy_server_request: { model: "model-2" },
						},
						{
							request_id: "req-1",
							messages: [{ role: "user", content: "first" }],
							response: { id: "response-1" },
							proxy_server_request: { model: "model-1" },
						},
					],
				});
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH))
					.post("/spend/logs/ui/batch")
					.send({
						requests: [
							{ request_id: "req-1", start_date: "2025-02-01 00:00:00" },
							{ request_id: "req-2", start_date: "2025-02-02 00:00:00" },
						],
					});

				expect(res.status).toBe(200);
				expect(res.body.data.map((row: Record<string, unknown>) => row.request_id)).toEqual(["req-1", "req-2"]);
				expect(res.body.data[0]).toMatchObject({
					messages: [{ role: "user", content: "first" }],
					response: { id: "response-1" },
				});
				const detailCalls = calls.filter((call) => call.projection.includes("proxy_server_request"));
				expect(detailCalls).toHaveLength(1);
				expect(detailCalls[0]?.whereSql).toContain("req-1");
				expect(detailCalls[0]?.whereSql).toContain("req-2");
			});

			it("非管理员详情只读自己可见的 request_id", async () => {
				const detailRow = {
					messages: [{ role: "user", content: "hello" }],
					response: { id: "chatcmpl-test" },
					proxy_server_request: { model: "gpt-5.5" },
				};
				const { db, calls } = makeMockDb({
					responses: [[{ request_id: "req-1" }], [], [detailRow]],
				});

				const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get("/spend/logs/ui/req-1");

				expect(res.status).toBe(200);
				expect(res.body).toEqual(detailRow);
				expect(calls[0]?.whereSql).toContain("req-1");
				expect(calls[0]?.whereSql).toContain(INTERNAL_USER_AUTH.user_id);
			});

			it("非管理员详情对别人的 request_id 不返回正文", async () => {
				const { db, calls } = makeMockDb({ responses: [[], []] });

				const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get("/spend/logs/ui/someone-else");

				expect(res.status).toBe(200);
				expect(res.body).toBeNull();
				// 只做可见性预检，没有进入详情查询。
				expect(calls).toHaveLength(2);
			});

			it("批量详情只补齐可见 request_id，其余返回空对象", async () => {
				const detailRow = {
					request_id: "req-1",
					messages: [{ role: "user", content: "visible" }],
					response: { id: "response-1" },
					proxy_server_request: { model: "model-1" },
				};
				const { db, calls } = makeMockDb({
					responses: [[{ request_id: "req-1" }], [], [detailRow]],
				});

				const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH))
					.post("/spend/logs/ui/batch")
					.send({ requests: [{ request_id: "req-1" }, { request_id: "req-2" }] });

				expect(res.status).toBe(200);
				expect(res.body.data[0]).toMatchObject({ request_id: "req-1", messages: detailRow.messages });
				expect(res.body.data[1]).toEqual({ request_id: "req-2" });
				expect(calls[0]?.whereSql).toContain("req-1");
				expect(calls[0]?.whereSql).toContain("req-2");
				expect(calls[0]?.whereSql).toContain(INTERNAL_USER_AUTH.user_id);
			});

			it.each([
				{ requests: [] },
				{ requests: [{ request_id: "" }] },
				{ requests: Array.from({ length: 101 }, (_, index) => ({ request_id: `req-${index}` })) },
			])("/spend/logs/ui/batch 拒绝非法批次且不查询 DB", async (body) => {
				const { db, calls } = makeMockDb();
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).post("/spend/logs/ui/batch").send(body);

				expect(res.status).toBe(400);
				expect(calls).toHaveLength(0);
			});
		});

		describe("session_total_count enrichment", () => {
			it("UI 响应每行含 session_total_count；DB 返回 session count 时使用真实值", async () => {
				const { db } = makeMockDb({
					data: [SAMPLE_UI_ROW],
					count: [{ count: 1 }],
					sessionCounts: [{ session_group_key: "s:session-A", total: 4 }],
				});
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(200);
				const body = res.body as Record<string, unknown>;
				const data = body.data as Array<Record<string, unknown>>;
				expect(data[0]?.session_total_count).toBe(4);
			});

			it("全局管理员混排只读一次汇总，不因分支重复累计总数，在途只加自己", async () => {
				const first = { ...SAMPLE_UI_ROW, branch_id: "b_a" };
				const second = { ...SAMPLE_UI_ROW, branch_id: "b_b", request_id: "req-b" };
				const active = { ...SAMPLE_UI_ROW, request_id: "req-active", status: "in_progress" };
				const { db, calls } = makeMockDb({
					responses: [
						[
							{
								completed: "2",
								active: "1",
								keys: [
									{ request_id: active.request_id, source: "active" },
									{ request_id: first.request_id, source: "spend" },
									{ request_id: second.request_id, source: "spend" },
								],
							},
						],
						[first, second],
						[active],
						[
							{ session_group_key: "s:session-A", total: 108000, branch_id: "b_a", branch_total: 5 },
							{ session_group_key: "s:session-A", total: 108000, branch_id: "b_b", branch_total: 23 },
						],
					],
				});
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/ui?include_active=true");
				expect(res.status).toBe(200);
				expect(res.body.data).toEqual(
					expect.arrayContaining([
						expect.objectContaining({ branch_id: "b_a", session_total_count: 108000, branch_total_count: 5 }),
						expect.objectContaining({ branch_id: "b_b", session_total_count: 108000, branch_total_count: 23 }),
						expect.objectContaining({ request_id: "req-active", session_total_count: 108001 }),
					]),
				);
				expect(calls.filter((call) => call.projection.includes("branch_total"))).toHaveLength(1);
				expect(calls.filter((call) => call.groupByCols.length > 0)).toHaveLength(0);
			});

			it.each([
				["内部用户", INTERNAL_USER_AUTH, "", INTERNAL_USER_AUTH.user_id],
				["指定团队的管理员", PROXY_ADMIN_AUTH, "?team_id=team-1", "team-1"],
			] as const)("%s 只累计其可见分支和未分支行", async (_role, auth, query, scope) => {
				const row = { ...SAMPLE_UI_ROW, branch_id: "b_visible" };
				const { db, calls } = makeMockDb({
					responses: [
						[{ count: 1 }],
						[{ request_id: row.request_id }],
						[row],
						[
							{ session_group_key: "s:session-A", branch_id: "b_visible", total: "3" },
							{ session_group_key: "s:session-A", branch_id: null, total: "4" },
						],
					],
				});
				const res = await request(makeAppWithAuth(db, auth)).get("/spend/logs/ui" + query);
				expect(res.status).toBe(200);
				expect(res.body.data[0]).toMatchObject({ session_total_count: 7, branch_total_count: 3 });
				expect(calls.some((call) => call.projection.includes("branch_total"))).toBe(false);
				const aggregate = calls.find((call) => call.groupByCols.length > 0);
				expect(aggregate?.whereSql).toContain(scope);
				expect(aggregate?.projectionSql).toContain("b_visible");
			});

			it("全局汇总未覆盖旧分支时只回查缺失的会话", async () => {
				const old = { ...SAMPLE_UI_ROW, branch_id: "b_old" };
				const current = { ...SAMPLE_UI_ROW, request_id: "req-current", session_group_key: "s:current" };
				const { db, calls } = makeMockDb({
					responses: [
						[{ count: 2 }],
						[old, current],
						[old, current],
						[
							{ session_group_key: "s:session-A", total: 9, branch_id: null, branch_total: null },
							{ session_group_key: "s:current", total: 108000, branch_id: null, branch_total: null },
						],
						[
							{ session_group_key: "s:session-A", branch_id: "b_old", total: "2" },
							{ session_group_key: "s:session-A", branch_id: null, total: "7" },
						],
					],
				});
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/ui");
				expect(res.status).toBe(200);
				expect(res.body.data[0]).toMatchObject({ session_total_count: 9, branch_total_count: 2 });
				expect(res.body.data[1]).toMatchObject({ session_total_count: 108000 });
				const fallback = calls.find((call) => call.groupByCols.length > 0);
				expect(fallback?.whereSql).toContain("s:session-A");
				expect(fallback?.whereSql).not.toContain("s:current");
			});

			it("合法 Claude Code user ID 使用完整 trim 后 ID 跨顶层 session 聚合", async () => {
				const claudeRow = {
					...SAMPLE_UI_ROW,
					session_id: "random-session-1",
					metadata: { spend_logs_metadata: { user_id: `  ${CLAUDE_CODE_USER_ID}  ` } },
					session_group_type: "claude_code_user_id",
					session_group_id: CLAUDE_CODE_USER_ID,
				};
				const { db, calls } = makeMockDb({
					responses: [
						[{ count: 1 }],
						[{ request_id: claudeRow.request_id }],
						[claudeRow],
						[{ session_group_key: `c:${CLAUDE_CODE_USER_ID}`, total: 3 }],
					],
				});

				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
				);

				expect(res.status).toBe(200);
				expect(res.body.data[0]).toMatchObject({
					session_group_type: "claude_code_user_id",
					session_group_id: CLAUDE_CODE_USER_ID,
					session_total_count: 3,
				});
				const groupCall = calls.find((call) => call.projection.includes("session_group_key") && call.projection.includes("total"));
				expect(groupCall?.whereSql).toContain(CLAUDE_CODE_USER_ID);
				expect(groupCall?.whereSql).toContain("session_key");
			});

			it("user_id JSON 内的稳定 session_id 优先于请求级顶层 session_id", async () => {
				const embeddedSessionId = "63c6d8fc-3ca5-4f54-8cd9-aae8ca57dad9";
				const row = {
					...SAMPLE_UI_ROW,
					session_id: "68d79373-9498-474b-8c42-593aa982d6fd",
					session_group_type: undefined,
					session_group_id: undefined,
					metadata: {
						spend_logs_metadata: {
							user_id: JSON.stringify({
								device_id: "device-1",
								account_uuid: "",
								session_id: embeddedSessionId,
							}),
						},
					},
				};
				const { db, calls } = makeMockDb({
					responses: [
						[{ count: 1 }],
						[{ request_id: row.request_id }],
						[row],
						[{ session_group_key: `s:${embeddedSessionId}`, total: 105 }],
					],
				});

				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
				);

				expect(res.status).toBe(200);
				expect(res.body.data[0]).toMatchObject({
					session_group_type: "session_id",
					session_group_id: embeddedSessionId,
					session_total_count: 105,
				});
				const groupCall = calls.find((call) => call.projection.includes("session_group_key") && call.projection.includes("total"));
				expect(groupCall?.whereSql).toContain(`s:${embeddedSessionId}`);
			});

			it("Codex 规范分组键优先于请求级顶层 session_id", async () => {
				const threadId = "019fa826-205c-7350-9e17-7e76ce77ce43";
				const row = {
					...SAMPLE_UI_ROW,
					session_id: "781f34ac-e9b5-4e07-b55a-ecebae9b2668",
					session_group_key: undefined,
					session_group_type: undefined,
					session_group_id: undefined,
					metadata: { session_group_key: `s:${threadId}` },
				};
				const { db, calls } = makeMockDb({
					responses: [
						[{ count: 1 }],
						[{ request_id: row.request_id }],
						[row],
						[{ session_group_key: `s:${threadId}`, total: 18 }],
					],
				});

				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
				);

				expect(res.status).toBe(200);
				expect(res.body.data[0]).toMatchObject({
					session_group_type: "session_id",
					session_group_id: threadId,
					session_total_count: 18,
				});
				const groupCall = calls.find((call) => call.projection.includes("session_group_key") && call.projection.includes("total"));
				expect(groupCall?.whereSql).toContain(`s:${threadId}`);
			});

			it.each(["user_device_account_account_session_not-a-uuid", `${CLAUDE_CODE_USER_ID}_suffix`, "ordinary-user-id"])(
				"非法 Claude Code user ID %s 回退顶层 session",
				async (userId) => {
					const fallbackRow = {
						...SAMPLE_UI_ROW,
						metadata: { spend_logs_metadata: { user_id: userId } },
					};
					const { db } = makeMockDb({
						data: [fallbackRow],
						count: [{ count: 1 }],
						sessionCounts: [{ session_group_key: "s:session-A", total: 2 }],
					});

					const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
						"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
					);

					expect(res.status).toBe(200);
					expect(res.body.data[0]).toMatchObject({
						session_group_type: "session_id",
						session_group_id: "session-A",
						session_total_count: 2,
					});
				},
			);

			it("不同类型的相同 group ID 不碰撞", async () => {
				const rows = [
					{
						...SAMPLE_UI_ROW,
						request_id: "req-session",
						session_group_key: `s:${CLAUDE_CODE_USER_ID}`,
					},
					{
						...SAMPLE_UI_ROW,
						request_id: "req-claude",
						session_id: "random-session",
						session_group_key: `c:${CLAUDE_CODE_USER_ID}`,
					},
				];
				const { db } = makeMockDb({
					responses: [
						[{ count: 2 }],
						rows.map((row) => ({ request_id: row.request_id })),
						rows,
						[
							{ session_group_key: `s:${CLAUDE_CODE_USER_ID}`, total: 2 },
							{ session_group_key: `c:${CLAUDE_CODE_USER_ID}`, total: 5 },
						],
					],
				});

				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
				);

				expect(res.status).toBe(200);
				expect(res.body.data.map((row: Record<string, unknown>) => row.session_total_count)).toEqual([2, 5]);
			});

			it("UI 路径无 session group 行 session_total_count=1", async () => {
				const rowWithoutSession = {
					...SAMPLE_UI_ROW,
					session_id: null,
					session_group_type: null,
					session_group_id: null,
				};
				const { db } = makeMockDb({ data: [rowWithoutSession], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(200);
				const body = res.body as Record<string, unknown>;
				const data = body.data as Array<Record<string, unknown>>;
				expect(data[0]?.session_total_count).toBe(1);
			});

			it("v2 响应不含 session_total_count", async () => {
				const { db } = makeMockDb({
					data: [SAMPLE_UI_ROW],
					count: [{ count: 1 }],
					sessionCounts: [{ session_group_key: "s:session-A", total: 4 }],
				});
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/v2?start_date=2025-02-01&end_date=2025-02-15");
				expect(res.status).toBe(200);
				const body = res.body as Record<string, unknown>;
				const data = body.data as Array<Record<string, unknown>>;
				expect(data[0]).not.toHaveProperty("session_total_count");
			});
		});

		describe("权限裁剪", () => {
			it("proxy_admin 可看全部", async () => {
				const { db } = makeMockDb({ data: [SAMPLE_UI_ROW], count: [{ count: 1 }] });
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(200);
			});

			it("internal_user 未传 team 时强制 user=自己", async () => {
				const { db, calls } = makeMockDb({ data: [], count: [{ count: 0 }] });
				const app = makeAppWithAuth(db, INTERNAL_USER_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(200);
				const countCall = calls.find((c) => c.hasCount);
				expect(countCall?.whereSql).toContain("internal-user-1");
			});

			it("team admin 可看本 team", async () => {
				const teamAdminAuth: UserAPIKeyAuth = {
					api_key: "sk-test",
					user_id: "team-admin-1",
					user_role: "internal_user",
				};
				const { db } = makeMockDb({
					data: [],
					count: [{ count: 0 }],
					teamRows: [{ admins: ["team-admin-1"], membersWithRoles: {} }],
				});
				const app = makeAppWithAuth(db, teamAdminAuth);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&team_id=team-1",
				);
				expect(res.status).toBe(200);
			});

			it("team member 看不可见 team 返回 403", async () => {
				const teamMemberAuth: UserAPIKeyAuth = {
					api_key: "sk-test",
					user_id: "team-member-1",
					user_role: "internal_user",
				};
				const { db } = makeMockDb({
					data: [],
					count: [{ count: 0 }],
					teamRows: [{ admins: ["other-admin"], membersWithRoles: { "team-member-1": { role: "member" } } }],
				});
				const app = makeAppWithAuth(db, teamMemberAuth);
				const res = await request(app).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59&team_id=team-1",
				);
				expect(res.status).toBe(403);
			});
		});

		describe("Session group 权限继承", () => {
			it.each([
				["internal-user-1", "team-1", 2],
				["internal-user-2", "team-2", 3],
			])("session count enrichment 只统计认证用户 %s 可见日志", async (userId, teamId, visibleCount) => {
				const auth: UserAPIKeyAuth = {
					api_key: `sk-${userId}`,
					user_id: userId,
					user_role: "internal_user",
					team_id: teamId,
				};
				const { db, calls } = makeMockDb({
					data: [SAMPLE_UI_ROW],
					count: [{ count: 1 }],
					sessionCounts: [{ session_group_key: "s:session-A", total: visibleCount }],
				});

				const res = await request(makeAppWithAuth(db, auth)).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
				);

				expect(res.status).toBe(200);
				expect(res.body.data[0]?.session_total_count).toBe(visibleCount);
				const enrichmentCall = calls.find(
					(call) => call.projection.includes("session_group_key") && call.projection.includes("total"),
				);
				expect(enrichmentCall?.whereSql).toContain(userId);
				expect(enrichmentCall?.whereSql).not.toContain(userId === "internal-user-1" ? "internal-user-2" : "internal-user-1");
			});

			it("proxy_admin session count enrichment 不附加用户裁剪", async () => {
				const { db, calls } = makeMockDb({
					data: [SAMPLE_UI_ROW],
					count: [{ count: 1 }],
					sessionCounts: [{ session_group_key: "s:session-A", total: 5 }],
				});

				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
					"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
				);

				expect(res.body.data[0]?.session_total_count).toBe(5);
				const enrichmentCall = calls.find(
					(call) => call.projection.includes("session_group_key") && call.projection.includes("total"),
				);
				expect(enrichmentCall?.whereSql).not.toContain(PROXY_ADMIN_AUTH.user_id);
			});
		});

		describe("错误语义", () => {
			it("DB 查询失败返回 500，不再伪装空分页", async () => {
				const { db } = makeMockDb({
					error: new Error("connection refused"),
				});
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(500);
			});

			it("session_count enrichment 失败时返回 200 且 session_total_count=1", async () => {
				const { db, failAfter } = makeMockDb({
					data: [SAMPLE_UI_ROW],
					count: [{ count: 1 }],
				});
				// count(1) + 分页键(2) + 回表(3) 后，enrichment 的 select 是第 4 次
				failAfter(4);
				const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
				const res = await request(app).get("/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59");
				expect(res.status).toBe(200);
				const body = res.body as Record<string, unknown>;
				const data = body.data as Array<Record<string, unknown>>;
				expect(data[0]?.session_total_count).toBe(1);
			});
		});
	});

	describe("/spend/logs/ui/active — 账号卡片的在途请求快照", () => {
		it("管理员拿到账号归因，行里不再带原始账号三列", async () => {
			const { db } = makeMockDb({
				responses: [
					[SAMPLE_ACTIVE_ROW],
					[
						{
							id: "account-1",
							accountKey: "codex-1",
							provider: "codex",
							email: "owner@example.com",
							label: null,
							trashedAt: null,
						},
					],
				],
			});
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/ui/active");
			expect(res.status).toBe(200);
			const body = res.body as { data: Array<Record<string, unknown>>; total: number };
			expect(body.total).toBe(1);
			expect(body.data[0]).toMatchObject({
				request_id: "req-active-1",
				status: "in_progress",
				upstream_account: {
					kind: "subscription",
					id: "account-1",
					label: "codex/owner@example.com",
					provider: "codex",
					trashed: false,
					deleted: false,
				},
			});
			expect(body.data[0]).not.toHaveProperty("upstream_account_kind");
			expect(body.data[0]).not.toHaveProperty("upstream_account_id");
		});

		it("非管理员拿不到账号归因，也看不到原始三列", async () => {
			const { db } = makeMockDb({ responses: [[SAMPLE_ACTIVE_ROW]] });
			const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get("/spend/logs/ui/active");
			expect(res.status).toBe(200);
			const body = res.body as { data: Array<Record<string, unknown>> };
			expect(body.data[0]?.request_id).toBe("req-active-1");
			expect(body.data[0]).not.toHaveProperty("upstream_account");
			expect(body.data[0]).not.toHaveProperty("upstream_account_kind");
		});

		it("没有账号事实的在途行不附账号，也不去猜归属", async () => {
			const { db } = makeMockDb({
				responses: [
					[
						{
							...SAMPLE_ACTIVE_ROW,
							upstream_account_kind: null,
							upstream_account_id: null,
							upstream_account_provider: null,
						},
					],
				],
			});
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/ui/active");
			expect(res.status).toBe(200);
			const body = res.body as { data: Array<Record<string, unknown>> };
			expect(body.data[0]?.request_id).toBe("req-active-1");
			expect(body.data[0]).not.toHaveProperty("upstream_account");
		});

		it("只读在途表、按 startTime 倒序取快照，不被详情路由当成 request_id", async () => {
			const { db, calls } = makeMockDb({ responses: [[SAMPLE_ACTIVE_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/ui/active");
			expect(res.status).toBe(200);
			expect(Array.isArray((res.body as { data?: unknown }).data)).toBe(true);
			// 租约与状态条件保证已结算行不会出现在快照里。
			expect(calls[0]?.whereSql).toContain("expires_at");
			expect(calls[0]?.whereSql).toContain("in_progress");
			expect(calls[0]?.orderSql).toContain("startTime");
			expect(calls[0]?.limitN).toBe(500);
		});
	});

	describe("/spend/logs/session/ui — Python parity", () => {
		it.each(["/spend/logs/session/ui", "/spend/logs/session/ui?session_id="])(
			"缺失或空 session_id 返回 400 且不查询 DB: %s",
			async (path) => {
				const { db, calls } = makeMockDb();
				const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(path);

				expect(res.status).toBe(400);
				expect(calls).toHaveLength(0);
			},
		);

		it.each([
			"/spend/logs/session/ui?session_group_type=session_id",
			"/spend/logs/session/ui?session_group_id=session-A",
			"/spend/logs/session/ui?session_group_type=invalid&session_group_id=session-A",
			"/spend/logs/session/ui?session_group_type=session_id&session_group_id=",
			"/spend/logs/session/ui?session_id=session-A&session_group_type=session_id&session_group_id=session-A",
		])("非法 session group 参数返回 400 且不查询 DB: %s", async (path) => {
			const { db, calls } = makeMockDb();
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(path);

			expect(res.status).toBe(400);
			expect(calls).toHaveLength(0);
		});

		it("claude_code_user_id 使用 trim 后完整 ID 和持久化分组键查询", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 2 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH))
				.get("/spend/logs/session/ui")
				.query({ session_group_type: "claude_code_user_id", session_group_id: `  ${CLAUDE_CODE_USER_ID}  ` });

			expect(res.status).toBe(200);
			const countCall = calls.find((call) => call.hasCount);
			const dataCall = calls.find((call) => call.projection.includes("request_id"));
			for (const call of [countCall, dataCall]) {
				expect(call?.whereSql).toContain(CLAUDE_CODE_USER_ID);
				expect(call?.whereSql).toContain("session_group_key");
				expect(call?.whereSql).toContain("c:");
			}
		});

		it.each([
			{
				name: "object",
				metadata: { spend_logs_metadata: { nested: { values: [1, { ok: true }] }, user_id: CLAUDE_CODE_USER_ID, tail: ["x"] } },
			},
			{
				name: "serialized object with user_id after nested fields",
				metadata: JSON.stringify({
					spend_logs_metadata: { nested: { values: [1, { ok: true }] }, user_id: CLAUDE_CODE_USER_ID, tail: ["x"] },
				}),
			},
			{
				name: "serialized object with user_id before nested fields",
				metadata: JSON.stringify({
					spend_logs_metadata: { user_id: CLAUDE_CODE_USER_ID, nested: { values: [1, { ok: true }] }, tail: ["x"] },
				}),
			},
		])("TypeScript 安全解析 $name metadata，不依赖字段顺序或嵌套", async ({ metadata }) => {
			const row = {
				...SAMPLE_UI_ROW,
				metadata: metadata,
				session_id: "fallback-session",
				session_group_type: undefined,
				session_group_id: undefined,
			};
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [row], [row]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
			);

			expect(res.status).toBe(200);
			expect(res.body.data[0]).toMatchObject({
				session_group_type: "claude_code_user_id",
				session_group_id: CLAUDE_CODE_USER_ID,
				session_total_count: 1,
			});
			const sqlText = calls.map((call) => `${call.projectionSql ?? ""} ${call.whereSql ?? ""}`).join("\n");
			expect(sqlText).not.toMatch(/regexp_match/i);
			expect(sqlText).not.toMatch(/is json/i);
			expect(sqlText).not.toMatch(/::jsonb/i);
		});

		it("serialized metadata 非法时安全回退顶层 session_id", async () => {
			const row = {
				...SAMPLE_UI_ROW,
				metadata: "{not-json",
				session_id: "session-A",
				session_group_type: undefined,
				session_group_id: undefined,
			};
			const { db } = makeMockDb({
				data: [row],
				count: [{ count: 1 }],
				sessionCounts: [{ session_group_key: "s:session-A", total: 2 }],
			});
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/ui?start_date=2025-02-01 00:00:00&end_date=2025-02-15 23:59:59",
			);

			expect(res.status).toBe(200);
			expect(res.body.data[0]).toMatchObject({
				session_group_type: "session_id",
				session_group_id: "session-A",
				session_total_count: 2,
			});
		});

		it.each([
			"",
			"   ",
			`user__account__session_${CLAUDE_CODE_SESSION_UUID}`,
			`user_device/account__session_${CLAUDE_CODE_SESSION_UUID}`,
			`user_device?account__session_${CLAUDE_CODE_SESSION_UUID}`,
			`user_device_!_account__session_${CLAUDE_CODE_SESSION_UUID}`,
			`user_device_account_ac/count_session_${CLAUDE_CODE_SESSION_UUID}`,
			"ordinary-user-id",
			"user_device_account_account_session_not-a-uuid",
			`${CLAUDE_CODE_USER_ID}_suffix`,
		])("非法 claude_code_user_id 拒绝且不查询 DB: %s", async (groupId) => {
			const { db, calls } = makeMockDb();
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH))
				.get("/spend/logs/session/ui")
				.query({ session_group_type: "claude_code_user_id", session_group_id: groupId });

			expect(res.status).toBe(400);
			expect(calls).toHaveLength(0);
		});

		it("新 session_id group 参数使用持久化分组键查询", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/ui?session_group_type=session_id&session_group_id=session-A",
			);

			expect(res.status).toBe(200);
			const countCall = calls.find((call) => call.hasCount);
			expect(countCall?.whereSql).toContain("session_group_key");
			expect(countCall?.whereSql).toContain("s:");
			expect(countCall?.whereSql).toContain("session-A");
		});

		it.each([
			["internal-user-1", "team-1"],
			["internal-user-2", "team-2"],
		])("Claude group detail 只返回认证用户 %s 可见日志", async (userId, teamId) => {
			const auth: UserAPIKeyAuth = {
				api_key: `sk-${userId}`,
				user_id: userId,
				user_role: "internal_user",
				team_id: teamId,
			};
			const { db, calls } = makeMockDb({
				responses: [[{ count: 1 }], [SAMPLE_UI_ROW]],
				// 显式给成员关系：可见性判断不应依赖上一个用例是否把 team 行留在了缓存里。
				teamRows: [{ membersWithRoles: { [userId]: { role: "member" } } }],
			});

			const res = await request(makeAppWithAuth(db, auth))
				.get("/spend/logs/session/ui")
				.query({ session_group_type: "claude_code_user_id", session_group_id: CLAUDE_CODE_USER_ID });

			expect(res.status).toBe(200);
			for (const call of calls.filter((candidate) => candidate.hasCount || candidate.projection.includes("request_id"))) {
				expect(call.whereSql).toContain(userId);
				expect(call.whereSql).not.toContain(userId === "internal-user-1" ? "internal-user-2" : "internal-user-1");
			}
		});

		it("proxy_admin Claude group detail 保持全部可见", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 2 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH))
				.get("/spend/logs/session/ui")
				.query({ session_group_type: "claude_code_user_id", session_group_id: CLAUDE_CODE_USER_ID });

			expect(res.status).toBe(200);
			expect(res.body.total).toBe(2);
			for (const call of calls.filter((candidate) => candidate.hasCount || candidate.projection.includes("request_id"))) {
				expect(call.whereSql).not.toContain(PROXY_ADMIN_AUTH.user_id);
			}
		});

		it("旧 session_id detail 同样按认证用户裁剪", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get("/spend/logs/session/ui?session_id=session-A");

			expect(res.status).toBe(200);
			for (const call of calls.filter((candidate) => candidate.hasCount || candidate.projection.includes("request_id"))) {
				expect(call.whereSql).toContain("session_group_key");
				expect(call.whereSql).toContain("s:");
				expect(call.whereSql).toContain("session-A");
				expect(call.whereSql).toContain(INTERNAL_USER_AUTH.user_id);
			}
		});

		it("非管理员伪造无权限 team_id 返回 403，且不执行 count/detail", async () => {
			const { db, calls } = makeMockDb({
				teamRows: [{ admins: ["other-admin"], membersWithRoles: { "internal-user-1": { role: "member" } } }],
			});
			const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get(
				"/spend/logs/session/ui?session_id=session-A&team_id=forged-team",
			);

			expect(res.status).toBe(403);
			expect(calls.filter((call) => call.hasCount || call.projection.includes("request_id"))).toHaveLength(0);
		});

		it("显式 team scope 同时约束 count/detail，管理员传 team 也过滤", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/ui?session_id=session-A&team_id=team-explicit",
			);

			expect(res.status).toBe(200);
			for (const call of calls.filter((candidate) => candidate.hasCount || candidate.projection.includes("request_id"))) {
				expect(call.whereSql).toContain("session-A");
				expect(call.whereSql).toContain("team-explicit");
			}
		});

		it("管理员不传 team 保持全量 scope", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/session/ui?session_id=session-A");

			expect(res.status).toBe(200);
			for (const call of calls.filter((candidate) => candidate.hasCount || candidate.projection.includes("request_id"))) {
				expect(call.whereSql).not.toContain("team-explicit");
			}
		});

		it("使用默认分页、精确 session 过滤、升序排序和轻量投影", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 2 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/session/ui?session_id=session-A");

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ page: 1, page_size: 50, total: 2, total_pages: 1 });
			const countCall = calls.find((call) => call.hasCount);
			const dataCall = calls.find((call) => call.projection.includes("request_id"));
			expect(countCall?.whereSql).toContain("session-A");
			expect(dataCall?.whereSql).toContain("session-A");
			expect(dataCall?.orderSql).toMatch(/asc/i);
			expect(dataCall?.limitN).toBe(51);
			expect(dataCall?.offsetN).toBeNull();
			expect(dataCall?.projection).toEqual(expect.arrayContaining(["request_id", "startTime", "session_id", "status"]));
			expect(dataCall?.projection).not.toEqual(
				expect.arrayContaining(["messages", "response", "proxy_server_request", "standard_logging_object"]),
			);
			expect(res.body.data[0]).not.toHaveProperty("session_total_count");
		});

		it("Session 模拟显式请求时才投影会话正文", async () => {
			const contentRow = {
				...SAMPLE_UI_ROW,
				messages: [{ role: "user", content: "hello" }],
				response: { choices: [{ message: { role: "assistant", content: "hi" } }] },
				proxy_server_request: { body: { messages: [{ role: "user", content: "hello" }] } },
			};
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [contentRow]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/ui?session_id=session-A&include_content=true",
			);

			expect(res.status).toBe(200);
			const dataCall = calls.find((call) => call.projection.includes("request_id"));
			expect(dataCall?.projection).toEqual(expect.arrayContaining(["messages", "response", "proxy_server_request"]));
			expect(res.body.data[0]).toMatchObject({
				messages: [{ role: "user", content: "hello" }],
				response: { choices: [{ message: { role: "assistant", content: "hi" } }] },
			});
		});

		it("page_size 最大 100，旧 page 输入保留但不使用 offset", async () => {
			const rows = Array.from({ length: 201 }, (_, index) => ({
				...SAMPLE_UI_ROW,
				request_id: `req-${String(index).padStart(3, "0")}`,
				startTime: new Date("2025-02-10T00:00:00Z"),
			}));
			const { db, calls } = makeMockDb({ responses: [[{ count: 201 }], rows] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/ui?session_id=session-A&page=2&page_size=101",
			);

			expect(res.status).toBe(200);
			expect(res.body).toMatchObject({ page: 2, page_size: 100, total: 201, total_pages: 3 });
			const dataCall = calls.find((call) => call.projection.includes("request_id"));
			expect(dataCall?.offsetN).toBeNull();
			expect(dataCall?.orderSql).toMatch(/startTime.*request_id|request_id.*startTime/is);
		});

		it("第一页生成固定 snapshot 和 next_cursor，复合 keyset 可区分相同 startTime", async () => {
			const sameTime = new Date("2025-02-10T00:00:00Z");
			const rows = [
				{ ...SAMPLE_UI_ROW, request_id: "req-a", startTime: sameTime },
				{ ...SAMPLE_UI_ROW, request_id: "req-b", startTime: sameTime },
				{ ...SAMPLE_UI_ROW, request_id: "req-c", startTime: sameTime },
			];
			const { db, calls } = makeMockDb({ responses: [[{ count: 3 }], rows] });
			const first = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/ui?session_id=session-A&page_size=2",
			);

			expect(first.status).toBe(200);
			expect(typeof first.body.snapshot).toBe("string");
			expect(typeof first.body.next_cursor).toBe("string");
			expect(first.body.data.map((row: Record<string, unknown>) => row.request_id)).toEqual(["req-a", "req-b"]);
			const dataCall = calls.find((call) => call.projection.includes("request_id"));
			expect(dataCall?.orderSql).toMatch(/startTime.*request_id|request_id.*startTime/is);
			expect(dataCall?.offsetN).toBeNull();
		});

		it("游标页复用首屏 total，不重复执行 COUNT，并使用复合元组边界", async () => {
			const snapshot = Buffer.from(JSON.stringify({ startTime: "2025-02-10T00:00:00.000Z", requestId: "req-z" }), "utf8").toString(
				"base64url",
			);
			const cursor = Buffer.from(JSON.stringify({ startTime: "2025-02-09T00:00:00.000Z", requestId: "req-a" }), "utf8").toString(
				"base64url",
			);
			const { db, calls } = makeMockDb({ responses: [[SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/session/ui").query({
				session_id: "session-A",
				page_size: 100,
				snapshot: snapshot,
				cursor: cursor,
				known_total: 321,
			});

			expect(res.status).toBe(200);
			expect(res.body.total).toBe(321);
			expect(calls.some((call) => call.hasCount)).toBe(false);
			const dataCall = calls.find((call) => call.projection.includes("request_id"));
			expect(dataCall?.whereSql).toContain("<=");
			expect(dataCall?.whereSql).toContain(">");
			expect(dataCall?.whereSql).not.toMatch(/\bOR\b/i);
		});

		it("known_total 仅允许与 snapshot/cursor 一起使用", async () => {
			const { db, calls } = makeMockDb();
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/ui?session_id=session-A&known_total=10",
			);

			expect(res.status).toBe(400);
			expect(calls).toHaveLength(0);
		});

		it("空结果返回 total_pages=0", async () => {
			const { db } = makeMockDb({ responses: [[{ count: 0 }], []] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/session/ui?session_id=session-A");

			expect(res.status).toBe(200);
			expect(res.body).toEqual({ data: [], total: 0, page: 1, page_size: 50, total_pages: 0 });
		});

		it.each([1, 2])("第 %i 次 DB 查询失败返回 500", async (failAt) => {
			const { db, failAfter } = makeMockDb({ responses: [[{ count: 1 }], [SAMPLE_UI_ROW]] });
			failAfter(failAt);
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/session/ui?session_id=session-A");

			expect(res.status).toBe(500);
		});

		it("internal_user 的新 group 路径按 user scope 裁剪 count/detail", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [SAMPLE_UI_ROW]] });
			const scopedAuth: UserAPIKeyAuth = { ...INTERNAL_USER_AUTH, user_id: "internal-user-1" };
			const res = await request(makeAppWithAuth(db, scopedAuth)).get(
				`/spend/logs/session/ui?session_group_type=session_id&session_group_id=session-A`,
			);

			expect(res.status).toBe(200);
			expect(calls.find((call) => call.hasCount)?.whereSql).toContain("internal-user-1");
			expect(calls.find((call) => call.projection.includes("request_id"))?.whereSql).toContain("internal-user-1");
		});

		it("internal_user 的旧 session_id 路径同样按 user scope 裁剪", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 1 }], [SAMPLE_UI_ROW]] });
			const scopedAuth: UserAPIKeyAuth = { ...INTERNAL_USER_AUTH, user_id: "internal-user-1" };
			const res = await request(makeAppWithAuth(db, scopedAuth)).get("/spend/logs/session/ui?session_id=session-A");

			expect(res.status).toBe(200);
			expect(calls.find((call) => call.hasCount)?.whereSql).toContain("internal-user-1");
		});

		it("管理员 group 路径不增加 user scope", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 2 }], [SAMPLE_UI_ROW]] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/ui?session_group_type=session_id&session_group_id=session-A",
			);

			expect(res.status).toBe(200);
			expect(calls.find((call) => call.hasCount)?.whereSql).not.toContain("internal-user");
		});

		it("静态 session 路由不会被 request_id 详情路由捕获", async () => {
			const { db, calls } = makeMockDb({ responses: [[{ count: 0 }], []] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get("/spend/logs/session/ui?session_id=session-A");

			expect(res.status).toBe(200);
			expect(calls.some((call) => call.hasCount)).toBe(true);
			expect(calls.some((call) => call.projection.includes("messages"))).toBe(false);
		});
	});

	describe("/spend/logs/session/timeline", () => {
		it("压缩请求中的历史顺序优先于日志时间，补出的消息排在已有回复之前", async () => {
			const baseRow = {
				call_type: "completion",
				spend: 0.01,
				total_tokens: 10,
				model: "claude",
				status: "success",
				metadata_status: null,
				error_information: null,
				request_payload: null,
				request_payload_available: true,
				response_payload_available: true,
			};
			const descriptors = [
				{
					...baseRow,
					request_id: "req-1",
					request_message_count: 1,
					startTime: new Date("2026-07-24T10:00:00.000Z"),
					endTime: new Date("2026-07-24T10:00:01.000Z"),
					response_payload: { choices: [{ message: { role: "assistant", content: "已有回复" } }] },
				},
				{
					...baseRow,
					request_id: "req-2",
					request_message_count: 4,
					startTime: new Date("2026-07-24T10:00:02.000Z"),
					endTime: new Date("2026-07-24T10:00:03.000Z"),
					response_payload: { choices: [{ message: { role: "assistant", content: "下一答" } }] },
				},
			];
			const payloads = [
				{ request_id: "req-1", request_payload: [{ role: "user", content: "开始" }] },
				{
					request_id: "req-2",
					request_payload: [
						{ role: "user", content: "开始" },
						{ role: "user", content: "补出的上下文" },
						{ role: "assistant", content: "已有回复" },
						{ role: "user", content: "下一问" },
					],
				},
			];
			// 时间线快照先读会话总数，再切窗口、读清单、分类与选中消息。
			const { db } = makeMockDb({
				responses: [[{ count: 2 }], descriptors, descriptors, [], [descriptors[0]], payloads],
			});
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A",
			);
			expect(res.status).toBe(200);
			expect(res.body.data.map((item: { content: string }) => item.content)).toEqual([
				"开始",
				"补出的上下文",
				"已有回复",
				"下一问",
				"下一答",
			]);
			expect(res.body.summary).toMatchObject({ request_count: 2, event_count: 5, total_spend: 0.02 });
		});

		it("服务端返回去重后的渲染事件与汇总，不暴露原始重字段", async () => {
			const rows = [
				{
					request_id: "req-1",
					call_type: "completion",
					api_key: "hash-qiran",
					key_alias: "qiran",
					spend: 0.01,
					total_tokens: 10,
					startTime: new Date("2026-07-24T10:00:00.000Z"),
					endTime: new Date("2026-07-24T10:00:01.000Z"),
					model: "claude",
					status: "success",
					metadata_status: null,
					error_information: null,
					request_payload: { messages: [{ role: "user", content: "第一问" }] },
					response_payload: { choices: [{ message: { role: "assistant", content: "第一答" } }] },
				},
				{
					request_id: "req-2",
					call_type: "completion",
					api_key: "hash-qiran",
					key_alias: "qiran",
					spend: 0.02,
					total_tokens: 20,
					startTime: new Date("2026-07-24T10:00:02.000Z"),
					endTime: new Date("2026-07-24T10:00:03.000Z"),
					model: "claude",
					status: "success",
					metadata_status: null,
					error_information: null,
					request_payload: {
						messages: [
							{ role: "user", content: "第一问" },
							{ role: "assistant", content: "第一答" },
							{ role: "user", content: "第二问" },
						],
					},
					response_payload: { choices: [{ message: { role: "assistant", content: "第二答" } }] },
				},
			];
			const { db, calls } = makeMockDb({ responses: [[{ count: 2 }], rows, rows] });
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A",
			);

			expect(res.status).toBe(200);
			expect(res.headers["server-timing"]).toMatch(/snapshot;dur=.*total;dur=.*manifest;dur=.*payload;dur=.*hydrate;dur=/);
			expect(res.body.data.map((item: Record<string, unknown>) => [item.role, item.content])).toEqual([
				["user", "第一问"],
				["assistant", "第一答"],
				["user", "第二问"],
				["assistant", "第二答"],
			]);
			expect(res.body.summary).toMatchObject({
				keys: [{ alias: "qiran", hash: "hash-qiran" }],
				request_count: 2,
				event_count: 4,
				total_spend: 0.03,
				total_tokens: 30,
				duration_seconds: 3,
			});
			// 一次性读取与长连接快照同形：已落库事件之外还带进行中叠加层（此处为空）。
			expect(res.body.active_requests).toEqual([]);
			expect(res.body.summary.in_progress_request_count).toBe(0);
			expect(JSON.stringify(res.body)).not.toMatch(/proxy_server_request|"messages"|"response"/);
			// 快照的总数查询必须落在会话范围内，不能退化成全表计数。
			expect(calls.find((call) => call.hasCount)?.whereSql).toContain("session_group_key");
			const dataCall = calls.find((call) => call.projection.includes("request_payload"));
			expect(dataCall?.projection).not.toEqual(expect.arrayContaining(["messages", "response", "proxy_server_request", "metadata"]));
			expect(dataCall?.projection).toContain("request_message_count");
			expect(dataCall?.projectionSql).toMatch(/jsonb_array_length/i);
			expect(dataCall?.projectionSql).not.toMatch(/sha256/i);
			// 窗口扫描按位置倒序只读最近 50 条（多取一条判断是否还有更早的请求），不读消息内容。
			const scanCall = calls.find((call) => call.projection.includes("messages_bytes"));
			expect(scanCall?.limitN).toBe(51);
			expect(scanCall?.orderSql).toMatch(/startTime.*request_id|request_id.*startTime/is);
			expect(scanCall?.projectionSql).toMatch(/pg_column_size/i);
			expect(scanCall?.projectionSql).not.toMatch(/jsonb_array_length/i);
			expect(res.body.window).toMatchObject({
				returned_requests: 2,
				total_requests: 2,
				has_more: false,
				before: null,
				limit: 50,
			});
		});

		it("累计快照只补取首次出现的消息，并保留再次发送的相同内容", async () => {
			const baseRow = {
				call_type: "completion",
				api_key: "hash-qiran",
				key_alias: "qiran",
				spend: 0.01,
				total_tokens: 10,
				model: "claude",
				status: "success",
				metadata_status: null,
				error_information: null,
				request_payload: null,
				request_payload_available: true,
				response_payload_available: true,
			};
			const descriptors = [
				{
					...baseRow,
					request_id: "aux-1",
					startTime: new Date("2026-07-24T09:59:58.000Z"),
					endTime: new Date("2026-07-24T09:59:59.000Z"),
					request_client: "claude_code",
					request_system_count: 2,
					request_message_count: 1,
					request_tool_count: 0,
					request_second_system_prompt: "Extract any file paths that this command reads or modifies",
					response_payload: { choices: [{ message: { role: "assistant", content: "internal" } }] },
				},
				{
					...baseRow,
					request_id: "req-1",
					startTime: new Date("2026-07-24T10:00:00.000Z"),
					endTime: new Date("2026-07-24T10:00:01.000Z"),
					request_message_count: 1,
					response_payload: { choices: [{ message: { role: "assistant", content: "第一次回复" } }] },
				},
				{
					...baseRow,
					request_id: "req-2",
					startTime: new Date("2026-07-24T10:00:02.000Z"),
					endTime: new Date("2026-07-24T10:00:03.000Z"),
					request_message_count: 3,
					response_payload: { choices: [{ message: { role: "assistant", content: "第二次回复" } }] },
				},
			];
			const compactPayloads = [
				{ request_id: "req-1", request_payload: [{ role: "user", content: "继续" }] },
				{
					request_id: "req-2",
					request_payload: [
						{ role: "user", content: "继续" },
						{ role: "assistant", content: "第一次回复" },
						{ role: "user", content: "继续" },
					],
				},
			];
			const { db, calls } = makeMockDb({
				responses: [[{ count: 3 }], descriptors, descriptors, [], [descriptors[0]], compactPayloads],
			});
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A",
			);

			expect(res.status).toBe(200);
			expect(res.body.data.map((item: Record<string, unknown>) => [item.role, item.content])).toEqual([
				["user", "继续"],
				["assistant", "第一次回复"],
				["user", "继续"],
				["assistant", "第二次回复"],
			]);
			expect(res.body.summary).toMatchObject({ request_count: 2, filtered_request_count: 1 });
			const payloadCall = calls.find((call) => call.projection.length === 2 && call.projection.includes("request_payload"));
			expect(payloadCall?.projectionSql).toMatch(/jsonb_agg/i);
			expect(payloadCall?.whereSql).toMatch(/request_id/i);
		});

		it("压缩快照超过字节预算时只返回最新一行，并把剩余请求留给翻页", async () => {
			const baseRow = {
				call_type: "completion",
				api_key: "hash-qiran",
				key_alias: "qiran",
				spend: 0.01,
				total_tokens: 10,
				model: "claude",
				status: "success",
				metadata_status: null,
				error_information: null,
				request_payload: null,
				request_payload_available: true,
				response_payload: null,
				response_payload_available: true,
			};
			// 累积式会话的最近几行各自就有几十 MB：只按条数切窗口仍会把它们全读出来。
			const scanRows = [
				{ request_id: "req-3", startTime: new Date("2026-07-24T10:00:04.000Z"), messages_bytes: 70 * 1024 * 1024 },
				{ request_id: "req-2", startTime: new Date("2026-07-24T10:00:02.000Z"), messages_bytes: 70 * 1024 * 1024 },
				{ request_id: "req-1", startTime: new Date("2026-07-24T10:00:00.000Z"), messages_bytes: 1024 },
			];
			const descriptors = [
				{
					...baseRow,
					request_id: "req-3",
					request_message_count: 200,
					startTime: new Date("2026-07-24T10:00:04.000Z"),
					endTime: new Date("2026-07-24T10:00:05.000Z"),
					response_payload: { choices: [{ message: { role: "assistant", content: "最新一答" } }] },
				},
			];
			const payloads = [
				{
					request_id: "req-3",
					request_payload: [{ role: "user", content: "最新一问" }],
				},
			];
			const { db } = makeMockDb({ responses: [[{ count: 3 }], scanRows, descriptors, [], payloads] });

			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A",
			);

			expect(res.status).toBe(200);
			// 单行 70 MB 已超过 24 MB 预算：窗口只剩最新一行，其余交给 before 翻页。
			expect(res.body.window).toMatchObject({ returned_requests: 1, total_requests: 3, has_more: true, limit: 50 });
			expect(res.body.summary.request_count).toBe(1);
			expect(res.body.data.map((item: { content: string }) => item.content)).toEqual(["最新一问", "最新一答"]);
		});

		it("从相同 Key 和可见用户范围内恢复本地图片，保留原会话计费汇总", async () => {
			const path = "/Users/example/outputs/dog.png";
			const prompt = "一只金毛幼犬";
			const command = `node /skills/run-generate.mjs --prompt '${prompt}' --out ${path}`;
			const baseRow = {
				call_type: "completion",
				api_key: "hash-owner",
				spend: 0.01,
				total_tokens: 10,
				model: "assistant",
				status: "success",
				metadata_status: null,
				error_information: null,
				request_payload: {},
			};
			const rows = [
				{
					...baseRow,
					request_id: "command",
					startTime: new Date("2026-11-03T09:19:14Z"),
					endTime: new Date("2026-11-03T09:19:15Z"),
					response_payload: {
						output: [
							{
								type: "custom_tool_call",
								name: "exec",
								call_id: "generate",
								input: `text(await tools.exec_command({cmd:${JSON.stringify(command)}}));`,
							},
						],
					},
				},
				{
					...baseRow,
					request_id: "output",
					startTime: new Date("2026-11-03T09:19:46Z"),
					endTime: new Date("2026-11-03T09:19:47Z"),
					response_payload: { choices: [{ message: { role: "assistant", content: `![幼犬](${path})` } }] },
				},
			];
			// 图片回填排在在途读取之后，先占住进行中变更指纹与在途行两轮查询。
			const { db, calls } = makeMockDb({
				responses: [
					[{ count: 2 }],
					rows,
					rows,
					[],
					[],
					[],
					[
						{
							requestId: "image",
							response: { data: [{ b64_json: "iVBORw0KGgoAAA" }] },
						},
					],
				],
			});
			const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get(
				"/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A",
			);
			expect(res.status).toBe(200);
			expect(res.body.data.find((event: { request_id: string }) => event.request_id === "output")).toMatchObject({
				content: `![幼犬](${path})`,
				image_sources: { [path]: "data:image/png;base64,iVBORw0KGgoAAA" },
			});
			expect(res.body.summary).toMatchObject({ request_count: 2, total_spend: 0.02, total_tokens: 20 });
			const imageLookup = calls.find((call) => call.projection.includes("requestId"));
			expect(imageLookup?.whereSql).toContain("hash-owner");
			expect(imageLookup?.whereSql).toContain(INTERNAL_USER_AUTH.user_id);
			expect(imageLookup?.whereSql).toContain(prompt);
			expect(imageLookup?.whereSql).toMatch(/startTime.*>=/s);
			expect(imageLookup?.whereSql).toMatch(/endTime.*<=/s);
			expect(imageLookup?.limitN).toBe(2);
		});

		it("把进行中的请求作为叠加层返回，已落库的消息不重复", async () => {
			const settledRow = {
				request_id: "req-1",
				call_type: "completion",
				api_key: "hash-qiran",
				key_alias: "qiran",
				spend: 0.01,
				total_tokens: 10,
				startTime: new Date("2026-07-24T10:00:00.000Z"),
				endTime: new Date("2026-07-24T10:00:01.000Z"),
				model: "claude",
				status: "success",
				metadata_status: null,
				error_information: null,
				request_message_count: 1,
				request_payload: null,
				request_payload_available: true,
				response_payload: { choices: [{ message: { role: "assistant", content: "第一答" } }] },
				response_payload_available: true,
			};
			const activeRow = {
				request_id: "req-2",
				call_type: "completion",
				api_key: "hash-qiran",
				startTime: new Date("2026-07-24T10:00:02.000Z"),
				model: "claude",
				metadata: {
					session_group_key: "s:session-A",
					streaming_execution: {
						response: { choices: [{ message: { role: "assistant", content: "生成中" } }] },
					},
				},
				proxy_server_request: {
					body: {
						messages: [
							{ role: "user", content: "第一问" },
							{ role: "assistant", content: "第一答" },
							{ role: "user", content: "第二问" },
						],
					},
				},
				completion_start_time: null,
				updated_at: new Date("2026-07-24T10:00:03.000Z"),
			};
			const { db } = makeMockDb({
				responses: [
					[{ count: 1 }],
					[settledRow],
					[settledRow],
					[settledRow],
					[],
					[{ request_id: "req-1", request_payload: [{ role: "user", content: "第一问" }] }],
					[{ count: 1, latest: new Date("2026-07-24T10:00:03.000Z") }],
					[activeRow],
				],
			});
			const res = await request(makeAppWithAuth(db, PROXY_ADMIN_AUTH)).get(
				"/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A",
			);

			expect(res.status).toBe(200);
			expect(res.body.data.map((item: { content: string }) => item.content)).toEqual(["第一问", "第一答"]);
			expect(res.body.active_requests).toHaveLength(1);
			expect(res.body.active_requests[0].request_id).toBe("req-2");
			// 进行中请求的请求体带完整历史，叠加层只保留尚未落库的消息与当前输出。
			expect(res.body.active_requests[0].events.map((event: { content: string }) => event.content)).toEqual(["第二问", "生成中"]);
			expect(res.body.summary.in_progress_request_count).toBe(1);
			expect(res.body.summary.request_count).toBe(2);
		});

		it("沿用 Session 可见性边界，非法参数不查询 DB", async () => {
			const { db, calls } = makeMockDb();
			const res = await request(makeAppWithAuth(db, INTERNAL_USER_AUTH)).get(
				"/spend/logs/session/timeline?session_group_type=invalid&session_group_id=session-A",
			);

			expect(res.status).toBe(400);
			expect(calls).toHaveLength(0);
		});

		it("窗口大小或翻页游标非法时返回 400，不静默截断", async () => {
			const { db, calls } = makeMockDb();
			const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);

			for (const query of ["limit=0", "limit=501", "limit=abc", "before=not-a-cursor", "after=not-a-cursor", "direction=sideways"]) {
				const res = await request(app).get(
					`/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A&${query}`,
				);
				expect([query, res.status]).toEqual([query, 400]);
			}
			expect(calls).toHaveLength(0);
		});

		it("同一请求的翻页方向与游标互斥，冲突时返回 400", async () => {
			const { db, calls } = makeMockDb();
			const app = makeAppWithAuth(db, PROXY_ADMIN_AUTH);
			const cursor = Buffer.from(JSON.stringify({ startTime: "2026-01-01T00:00:00.000Z", requestId: "req-1" }), "utf8").toString(
				"base64url",
			);

			for (const query of [
				`before=${cursor}&after=${cursor}`,
				`direction=forward&before=${cursor}`,
				`direction=backward&after=${cursor}`,
			]) {
				const res = await request(app).get(
					`/spend/logs/session/timeline?session_group_type=session_id&session_group_id=session-A&${query}`,
				);
				expect([query, res.status]).toEqual([query, 400]);
			}
			expect(calls).toHaveLength(0);
		});
	});
});

const postgresCompatibilityUrl = process.env.TEST_DATABASE_URL;
const describeWithPostgres = postgresCompatibilityUrl ? describe : describe.skip;

describeWithPostgres("Claude Code session group PostgreSQL compatibility", () => {
	let pool: Pool;

	beforeAll(() => {
		pool = new Pool({ connectionString: postgresCompatibilityUrl });
	});

	afterAll(async () => {
		await pool.end();
	});

	it("PostgreSQL 14 支持 object、历史 serialized object 和任意非法 string 的安全提取", async () => {
		const serializedPattern =
			'"spend_logs_metadata"[[:space:]]*:[[:space:]]*\\{[^{}]*"user_id"[[:space:]]*:[[:space:]]*"[[:space:]]*(user_[A-Za-z0-9_-]+_account_[A-Za-z0-9_-]*_session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})[[:space:]]*"';
		const strictPattern =
			"^user_[A-Za-z0-9_-]+_account_[A-Za-z0-9_-]*_session_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
		const validObject = JSON.stringify({ spend_logs_metadata: { user_id: `  ${CLAUDE_CODE_USER_ID}  ` } });
		const validSerializedObject = JSON.stringify(JSON.stringify({ spend_logs_metadata: { user_id: CLAUDE_CODE_USER_ID } }));
		const invalidSerializedValue = JSON.stringify("legacy-value");

		const result = await pool.query<{ user_id: string | null }>(
			`WITH samples(metadata) AS (VALUES ($1::jsonb), ($2::jsonb), ($3::jsonb)), candidates AS (
				SELECT CASE
					WHEN jsonb_typeof(metadata) = 'object' THEN btrim(metadata #>> '{spend_logs_metadata,user_id}')
					WHEN jsonb_typeof(metadata) = 'string' THEN (regexp_match(metadata #>> '{}', $4, 'i'))[1]
					ELSE NULL
				END AS candidate
				FROM samples
			)
			SELECT CASE WHEN candidate ~* $5 THEN candidate ELSE NULL END AS user_id FROM candidates`,
			[validObject, validSerializedObject, invalidSerializedValue, serializedPattern, strictPattern],
		);

		expect(result.rows).toEqual([{ user_id: CLAUDE_CODE_USER_ID }, { user_id: CLAUDE_CODE_USER_ID }, { user_id: null }]);
	});
});
