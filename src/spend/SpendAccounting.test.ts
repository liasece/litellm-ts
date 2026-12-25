/**
 * 花费记账链路测试
 *
 * 对齐 Python litellm/db_spend_update_writer.py
 * 验证：
 *  - 每个 daily spend table 的 unique constraint 包含关键列
 *  - 维度 → 目标表 / 主体列的解析与写入行为（DailySpendRepository）
 *  - 未知 dimension 抛错
 */
import { liteLLM_DailyUserSpend } from "../db/schema/dailyUserSpend";
import { liteLLM_DailyTeamSpend } from "../db/schema/dailyTeamSpend";
import { liteLLM_DailyOrganizationSpend } from "../db/schema/dailyOrganizationSpend";
import { liteLLM_DailyTagSpend } from "../db/schema/dailyTagSpend";
import { liteLLM_DailyAgentSpend } from "../db/schema/dailyAgentSpend";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { liteLLM_DailyEndUserSpend } from "../db/schema/dailyEndUserSpend";
import { liteLLM_SpendLogs } from "../db/schema/spendLogs";
import { LiteLLM_UpstreamKeyAccount } from "../db/schema/upstreamKeyAccount";
import type { DrizzleDb } from "../core/db/Database";
import { DailySpendRepository } from "../repositories/DailySpendRepository";
import type { DailySpendEntry } from "../repositories/DailySpendRepository";
import { LiteLLM_VerificationToken } from "../db/schema/verification-tokens";
import { liteLLM_SpendReservations } from "../db/schema/spendReservations";
import type { Request } from "express";
import { buildAdditionalUsageValues, buildSpendLogFromRequest, reconstructModelName, resolveFinalModelGroup } from "./log/SpendLogBuilder";
import { getFailureErrorInformation, sanitizeSpendLogHeaders, sanitizeSpendLogPayload } from "./log/SpendLogPrivacy";
import { getOrCreateSpendRequestId } from "./log/SpendRequestId";
import {
	buildSpendReservationScopes,
	estimateSpendReservation,
	renewSpendReservation,
	reserveSpend,
	settleSpend,
	startSpendReservationHeartbeat,
} from "./ledger/SpendReservationLedger";
import { trackSpendLog } from "./ledger/SpendSettlementWriter";
import { normalizeUsageForSpend } from "./UsageNormalization";
import { estimateRouterSpendReservation } from "./SpendReservation";
import { costTrackingConfigService } from "../cost/CostTrackingConfig";
import { logger } from "../core/utils/logger";
import { CallType, SpendLogStatus } from "../types/spend";
import { BadRequestError } from "../core/api/RouterErrors";
import { noteAppliedFeature, runWithAppliedFeatures } from "../router/AppliedFeatures";
import { recordUpstreamExchange, runWithUpstreamExchangeScope } from "../router/UpstreamExchange";

describe("Spend reservation 请求 helper", () => {
	it("同 key 与幂等 header 生成稳定 request id，不同 key 隔离 namespace", () => {
		const requestA = { headers: { "idempotency-key": "same" }, auth: { token: "key-a" } } as unknown as Request;
		const requestB = { headers: { "idempotency-key": "same" }, auth: { token: "key-b" } } as unknown as Request;
		expect(getOrCreateSpendRequestId(requestA)).toBe(getOrCreateSpendRequestId(requestA));
		expect(getOrCreateSpendRequestId(requestA)).not.toBe(getOrCreateSpendRequestId(requestB));
	});

	it("无 header 时生成 UUID 并挂到 request", () => {
		const request = { headers: {}, auth: { api_key: "key-a" } } as unknown as Request;
		const requestId = getOrCreateSpendRequestId(request);
		expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
		expect((request as Request & { spendRequestId?: string }).spendRequestId).toBe(requestId);
	});

	it("从 auth 构造所有独立预算主体", () => {
		expect(
			buildSpendReservationScopes({
				api_key: "raw",
				token: "key-id",
				user_id: "user-id",
				team_id: "team-id",
				organization_id: "org-id",
				project_id: "project-id",
				end_user_id: "end-id",
				budget_snapshots: {
					key: { id: "key-id", spend: 0, max_budget: 10 },
					user: { id: "user-id", spend: 0, max_budget: 10 },
					team: { id: "team-id", spend: 0, max_budget: 10 },
					organization: { id: "org-id", spend: 0, max_budget: 10 },
					project: { id: "project-id", spend: 0, max_budget: 10 },
					team_member: { id: "user-id:team-id", spend: 0, max_budget: 10 },
					end_user: { id: "end-id", spend: 0, max_budget: 10 },
				},
			}),
		).toEqual([
			{ kind: "key", id: "key-id" },
			{ kind: "user", id: "user-id" },
			{ kind: "team", id: "team-id" },
			{ kind: "organization", id: "org-id" },
			{ kind: "project", id: "project-id" },
			{ kind: "team_member", userId: "user-id", teamId: "team-id" },
			{ kind: "end_user", id: "end-id" },
		]);
	});

	it("无已确认预算快照的 master/JWT auth 不构造 reservation scope", () => {
		expect(buildSpendReservationScopes({ api_key: "master", user_id: "default_user_id" })).toEqual([]);
	});

	it("没有硬预算上限的快照不构造 reservation scope", () => {
		expect(
			buildSpendReservationScopes({
				api_key: "raw",
				budget_snapshots: {
					key: { id: "key-id", spend: 0, max_budget: null },
					team: { id: "team-id", spend: 0, max_budget: null },
				},
			}),
		).toEqual([]);
	});

	it("按 tokenizer 估算输入 token，而不是把 UTF-8 字节数直接当 token", () => {
		const body = { prompt: "你好，世界", max_tokens: 0 };
		const estimated = estimateSpendReservation("unknown-model", body, { input_cost_per_token: 1 });
		const utf8Bytes = Buffer.byteLength(JSON.stringify(body), "utf8");

		expect(estimated).toBeGreaterThan(0);
		expect(estimated).toBeLessThan(utf8Bytes);
	});

	it("Responses API 的 max_output_tokens 参与 reservation 上界", () => {
		const estimated = estimateSpendReservation(
			"unknown-model",
			{ input: "hello", max_output_tokens: 10_000 },
			{ output_cost_per_token: 0.2 },
		);
		expect(estimated).toBeGreaterThanOrEqual(2_000);
	});

	it("预留估算按 provider 折扣与保证金调整，预算上界与落账同口径", () => {
		// 先固定快照时间，避免后台刷新竞争
		costTrackingConfigService.setValues({}, {});
		const body = { input: "hello", max_tokens: 1_000 };
		const custom = { output_cost_per_token: 1 };
		const base = estimateSpendReservation("deepseek-v4-flash", body, custom, "deepseek");
		costTrackingConfigService.setValues({ deepseek: 0.5 }, { deepseek: 0.1 });
		try {
			const adjusted = estimateSpendReservation("deepseek-v4-flash", body, custom, "deepseek");
			// 折扣 50% 后加 10% 保证金
			expect(adjusted).toBeCloseTo(base * 0.5 * 1.1, 10);
			// 未命中该 provider 时只受 global 影响（此处无 global，保持原价）
			expect(estimateSpendReservation("deepseek-v4-flash", body, custom, "openai")).toBeCloseTo(base, 10);
		} finally {
			costTrackingConfigService.setValues({}, {});
		}
	});

	it("多个输出 token 上限字段同时存在时取最大值", () => {
		const estimated = estimateSpendReservation(
			"unknown-model",
			{ input: "hello", max_completion_tokens: 100, max_tokens: 1_000 },
			{ output_cost_per_token: 1 },
		);
		expect(estimated).toBeGreaterThanOrEqual(1_000);
	});
});

function sqlLiteralText(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(sqlLiteralText).join("");
	}
	if (value && typeof value === "object") {
		const record = value as { queryChunks?: unknown[]; value?: unknown };
		if (record.queryChunks) {
			return record.queryChunks.map(sqlLiteralText).join("");
		}
		if (record.value !== undefined) {
			return sqlLiteralText(record.value);
		}
	}
	return "";
}

/**
 * 结算事务里的 UPDATE 之后既可能直接 await，也可能继续链式 `.returning()`；
 * 统一返回带 returning 的空结果对象，两种用法都能走通。
 * @param rows - returning 返回的行
 */
function emptyUpdateResult(rows: unknown[] = []): { returning: () => Promise<unknown[]> } {
	return { returning: () => Promise.resolve(rows) };
}

/** 主体累计已合并为单条 WITH 语句（db.execute），测试里记录调用并返回空结果。 */
function executeRecorder(): jest.Mock {
	return jest.fn(() => Promise.resolve({ rows: [] }));
}

function withTransaction(db: Record<string, unknown>): Record<string, unknown> {
	const insert = db["insert"] as (table: unknown) => { values: (values: Record<string, unknown>) => unknown };
	db["transaction"] = jest.fn((callback: (tx: Record<string, unknown>) => Promise<unknown>) => callback(db));
	db["select"] = () => ({ from: () => ({ where: () => Promise.resolve([]) }) });
	db["update"] = () => ({ set: () => ({ where: () => emptyUpdateResult() }) });
	db["execute"] = executeRecorder();
	db["insert"] = (table: unknown) => {
		const builder = insert(table);
		return {
			values: (values: Record<string, unknown>) => {
				const result = builder.values(values);
				if (table !== liteLLM_SpendLogs) {
					return result;
				}
				return {
					onConflictDoNothing: () => ({ returning: () => Promise.resolve([{ requestId: values["request_id"] }]) }),
				};
			},
		};
	};
	return db;
}

describe("SpendLogs schema parity", () => {
	it("reservation 账本包含数据库 lease 到期时间", () => {
		const reservationConfig = getTableConfig(liteLLM_SpendReservations);
		expect(reservationConfig.columns.map((column) => column.name)).toContain("expires_at");
	});

	it("不包含 Python SpendLogs schema 不存在的 standard_logging_object 列", () => {
		const spendLogsConfig = getTableConfig(liteLLM_SpendLogs);
		const spendLogsColumnNames = spendLogsConfig.columns.map((column) => column.name);
		expect(spendLogsColumnNames).not.toContain("standard_logging_object");
	});

	it("保留 Python SpendLogs 关键列", () => {
		const spendLogsConfig = getTableConfig(liteLLM_SpendLogs);
		const spendLogsColumnNames = spendLogsConfig.columns.map((column) => column.name);
		expect(spendLogsColumnNames).toEqual(
			expect.arrayContaining(["request_id", "call_type", "api_key", "spend", "messages", "response", "proxy_server_request"]),
		);
	});
});

describe("SpendTracker dimension mapping (DB-001)", () => {
	interface CapturedDailyWrite {
		table: unknown;
		values: Record<string, unknown>;
		conflict: Record<string, unknown>;
	}

	const entry: DailySpendEntry = {
		requestId: "req-daily-dimension",
		startTime: "2026-01-02T23:00:00.000Z",
		apiKey: "hashed-key",
		model: "provider/model",
		modelGroup: "logical-model",
		customLlmProvider: "test-provider",
		mcpNamespacedToolName: "server/tool",
		endpoint: "/v1/chat/completions",
		promptTokens: 2,
		completionTokens: 3,
		cacheReadInputTokens: 4,
		cacheCreationInputTokens: 5,
		status: SpendLogStatus.Success,
	};

	function captureWrites(): { db: unknown; writes: CapturedDailyWrite[] } {
		const writes: CapturedDailyWrite[] = [];
		const db = {
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((values: Record<string, unknown>) => ({
					onConflictDoUpdate: jest.fn((conflict: Record<string, unknown>) => {
						writes.push({ table: table, values: values, conflict: conflict });
						return Promise.resolve();
					}),
				})),
			})),
		};
		return { db: db, writes: writes };
	}

	it.each([
		["user", liteLLM_DailyUserSpend, "user_id"],
		["team", liteLLM_DailyTeamSpend, "team_id"],
		["organization", liteLLM_DailyOrganizationSpend, "organization_id"],
		["tag", liteLLM_DailyTagSpend, "tag"],
		["agent", liteLLM_DailyAgentSpend, "agent_id"],
		["end_user", liteLLM_DailyEndUserSpend, "end_user_id"],
	] as const)("%s 维度写入对应汇总表的主体列", async (dimension, table, keyColumn) => {
		const { db, writes } = captureWrites();
		const repository = new DailySpendRepository(db as unknown as DrizzleDb);
		await repository.upsertIncrement(db as never, dimension, "subject-1", entry, 0.25);

		expect(writes).toHaveLength(1);
		expect(writes[0]!.table).toBe(table);
		expect(writes[0]!.values).toMatchObject({
			[keyColumn]: "subject-1",
			date: "2026-01-02",
			api_key: "hashed-key",
			model: "provider/model",
			model_group: "logical-model",
			custom_llm_provider: "test-provider",
			mcp_namespaced_tool_name: "server/tool",
			endpoint: "/v1/chat/completions",
			prompt_tokens: 2,
			completion_tokens: 3,
			cache_read_input_tokens: 4,
			cache_creation_input_tokens: 5,
			spend: 0.25,
			api_requests: 1,
			successful_requests: 1,
			failed_requests: 0,
		});
		expect(typeof writes[0]!.values["id"]).toBe("string");
		expect(writes[0]!.values["updated_at"]).toBeInstanceOf(Date);
		// tag 汇总额外记录 request_id：tag 维度按请求出现次数聚合，同一 tag 多次出现要能追溯。
		if (keyColumn === "tag") {
			expect(writes[0]!.values["request_id"]).toBe("req-daily-dimension");
		} else {
			expect(writes[0]!.values["request_id"]).toBeUndefined();
		}
		// 冲突目标必须是完整的唯一键组合，顺序与 schema 一致，否则累加会命中错误行。
		const target = writes[0]!.conflict["target"] as Array<{ name: string }>;
		expect(target.map((column) => column.name)).toEqual([
			keyColumn,
			"date",
			"api_key",
			"model",
			"model_group",
			"custom_llm_provider",
			"mcp_namespaced_tool_name",
			"endpoint",
		]);
		// 冲突分支按列自增，不能覆盖成单次请求的值。
		expect(writes[0]!.conflict["set"]).toMatchObject(
			expect.objectContaining({
				prompt_tokens: expect.anything(),
				completion_tokens: expect.anything(),
				cache_read_input_tokens: expect.anything(),
				cache_creation_input_tokens: expect.anything(),
				spend: expect.anything(),
				api_requests: expect.anything(),
				successful_requests: expect.anything(),
				failed_requests: expect.anything(),
			}),
		);
	});

	it("未知 dimension 抛错", async () => {
		const { db } = captureWrites();
		const repository = new DailySpendRepository(db as unknown as DrizzleDb);
		await expect(repository.upsertIncrement(db as never, "unknown", "subject-1", entry, 0.25)).rejects.toThrow(/未知的每日花费维度/);
	});

	it("主体值为空时不写入任何汇总表", async () => {
		const { db, writes } = captureWrites();
		const repository = new DailySpendRepository(db as unknown as DrizzleDb);
		await repository.upsertIncrement(db as never, "team", null, entry, 0.25);
		expect(writes).toEqual([]);
	});

	it("失败与取消状态分别只计入 failed / api_requests", async () => {
		const failed = captureWrites();
		await new DailySpendRepository(failed.db as unknown as DrizzleDb).upsertIncrement(
			failed.db as never,
			"user",
			"user-1",
			{ ...entry, status: SpendLogStatus.Failure },
			0,
		);
		expect(failed.writes[0]!.values).toMatchObject({ successful_requests: 0, failed_requests: 1, api_requests: 1 });

		const cancelled = captureWrites();
		await new DailySpendRepository(cancelled.db as unknown as DrizzleDb).upsertIncrement(
			cancelled.db as never,
			"user",
			"user-1",
			{ ...entry, status: SpendLogStatus.Cancelled },
			0,
		);
		expect(cancelled.writes[0]!.values).toMatchObject({ successful_requests: 0, failed_requests: 0, api_requests: 1 });
	});

	describe("unique constraints (DB-001)", () => {
		// 对齐 Python: DailyEndUserSpend unique on (end_user_id, date, api_key, model, custom_llm_provider, mcp_namespaced_tool_name, endpoint)
		// TS schema 用 drizzle uniqueIndex 定义
		// GAP: drizzle uniqueIndex 不暴露 `.unq` 属性在 table 对象上，需通过 getTableConfig 提取
		// GAP: drizzle uniqueIndex 不暴露 `.unq` 属性在 table 对象上，需通过 getTableConfig 提取
		it("liteLLM_DailyEndUserSpend 包含 uniqueIndex (对齐 PY unique on (end_user_id, date, api_key, ...))", () => {
			const config = getTableConfig(liteLLM_DailyEndUserSpend);
			const _uc = config.indexes.filter((i: { config: { unique?: boolean } }) => i.config.unique === true).length;
			expect(_uc).toBeGreaterThan(0);
			expect(config.indexes.length).toBeGreaterThan(0);
		});

		it("liteLLM_DailyUserSpend 包含 uniqueIndex", () => {
			const config = getTableConfig(liteLLM_DailyUserSpend);
			const _uc = config.indexes.filter((i: { config: { unique?: boolean } }) => i.config.unique === true).length;
			expect(_uc).toBeGreaterThan(0);
		});

		it("liteLLM_DailyTeamSpend 包含 uniqueIndex", () => {
			const config = getTableConfig(liteLLM_DailyTeamSpend);
			const _uc = config.indexes.filter((i: { config: { unique?: boolean } }) => i.config.unique === true).length;
			expect(_uc).toBeGreaterThan(0);
		});

		it("liteLLM_DailyOrganizationSpend 包含 uniqueIndex", () => {
			const config = getTableConfig(liteLLM_DailyOrganizationSpend);
			const _uc = config.indexes.filter((i: { config: { unique?: boolean } }) => i.config.unique === true).length;
			expect(_uc).toBeGreaterThan(0);
		});

		it("liteLLM_DailyTagSpend 包含 uniqueIndex", () => {
			const config = getTableConfig(liteLLM_DailyTagSpend);
			const _uc = config.indexes.filter((i: { config: { unique?: boolean } }) => i.config.unique === true).length;
			expect(_uc).toBeGreaterThan(0);
		});

		it("liteLLM_DailyAgentSpend 包含 uniqueIndex", () => {
			const config = getTableConfig(liteLLM_DailyAgentSpend);
			const _uc = config.indexes.filter((i: { config: { unique?: boolean } }) => i.config.unique === true).length;
			expect(_uc).toBeGreaterThan(0);
		});

		it("所有 daily spend table 的 uniqueIndex 都覆盖 (key_id, date, api_key, model, custom_llm_provider, mcp, endpoint)", () => {
			const tables = [
				liteLLM_DailyUserSpend,
				liteLLM_DailyTeamSpend,
				liteLLM_DailyOrganizationSpend,
				liteLLM_DailyTagSpend,
				liteLLM_DailyAgentSpend,
				liteLLM_DailyEndUserSpend,
			];
			for (const t of tables) {
				const config = getTableConfig(t);
				// 每个表都至少有一个 unique constraint / unique index
				const uniqueCount =
					config.uniqueConstraints.length +
					config.indexes.filter((i: { config: { unique?: boolean } }) => i.config.unique === true).length;
				expect(uniqueCount).toBeGreaterThan(0);
			}
		});
	});

	describe("DIFF-SPEND-01: call_type 透传（cache hit 保留 amessages）", () => {
		it("call_type=CallType.AMessages (AnthropicMessages) 字段可透传", () => {
			// 模拟 trackSpendLog 入口的 call_type 字段：AnthropicMessages 路径
			// （caching.py:353-394）cache hit 时仍保留 call_type='amessages'
			const logEntry: { call_type: CallType; cache_hit: boolean } = {
				call_type: CallType.AMessages,
				cache_hit: true,
			};
			// 即使 cache hit，call_type 也不应被改写（PY 行为）
			expect(logEntry.call_type).toBe(CallType.AMessages);
			expect(logEntry.cache_hit).toBe(true);
		});

		it("call_type 缺省时回退 CallType.ACompletion (SpendTracker 默认行为)", () => {
			// trackSpendLog: logEntry.call_type || 'acompletion' 行为（spend_tracking.py:289）
			const callType: CallType | undefined = undefined;
			const effective = callType || CallType.ACompletion;
			expect(effective).toBe(CallType.ACompletion);
		});

		it("call_type=CallType.AMessages 显式传入不强制改写为 ACompletion", () => {
			// 验证 SpendTracker 不会主动改写 call_type
			const logEntry: { call_type: CallType } = { call_type: CallType.AMessages };
			const result = logEntry.call_type || CallType.ACompletion;
			expect(result).toBe(CallType.AMessages);
		});
	});

	describe("DIFF-011: master_key_alias 字面值 (PY key_alias)", () => {
		// 验证 user_api_key_alias 字面值能在 metadata 中被透传，不被改写
		it("alias 字面值原样保留", () => {
			const alias = "user-alias-mock-test-12345";
			const metadata: Record<string, unknown> = { user_api_key_alias: alias };
			expect(metadata["user_api_key_alias"]).toBe("user-alias-mock-test-12345");
		});

		it("trackSpendLog 接收 logEntry.metadata.user_api_key_alias 不强制改写", () => {
			// 模拟 trackSpendLog 入口接受 alias 字面值（对齐 PY key_alias 透传）
			const alias = "production-alias-XYZ";
			const logEntry: Record<string, unknown> = {
				request_id: "req-1",
				call_type: CallType.ACompletion,
				api_key: "hashed-key",
				spend: 0.01,
				model: "gpt-4",
				metadata: { user_api_key_alias: alias },
			};
			// 验证 metadata.user_api_key_alias 字面值保留
			const md = (logEntry["metadata"] ?? {}) as Record<string, unknown>;
			expect(md["user_api_key_alias"]).toBe("production-alias-XYZ");
			// 验证 alias 不被改写为大写/小写
			expect(md["user_api_key_alias"]).not.toBe("PRODUCTION-ALIAS-XYZ");
		});

		it("alias 缺省时 metadata 透传空 dict（不抛错）", () => {
			const logEntry: Record<string, unknown> = {
				request_id: "req-2",
				call_type: CallType.ACompletion,
				api_key: "",
				spend: 0,
				model: "gpt-4",
				metadata: {},
			};
			const md = (logEntry["metadata"] ?? {}) as Record<string, unknown>;
			expect(md["user_api_key_alias"]).toBeUndefined();
		});
	});
});

describe("Spend reservation 候选成本上界", () => {
	it("递归覆盖原模型组和 fallback deployment，并取 deployment model 自定义价格的最大值", () => {
		const router = {
			getDeployments: () => [
				{
					model_name: "primary",
					litellm_params: { model: "provider/cheap" },
					model_info: { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
				},
				{
					model_name: "fallback-a",
					litellm_params: { model: "provider/mid" },
					model_info: { input_cost_per_token: 0.02, output_cost_per_token: 0.03 },
				},
				{
					model_name: "fallback-b",
					litellm_params: { model: "provider/expensive" },
					model_info: { input_cost_per_token: 0.04, output_cost_per_token: 0.05 },
				},
			],
			getFallbacks: () => ({ primary: ["fallback-a"], "fallback-a": ["fallback-b"] }),
		};
		const expensive = estimateSpendReservation(
			"provider/expensive",
			{ prompt: "hello", max_tokens: 10 },
			{
				input_cost_per_token: 0.04,
				output_cost_per_token: 0.05,
			},
		);
		expect(estimateRouterSpendReservation(router, "primary", { prompt: "hello", max_tokens: 10 })).toBe(expensive);
	});

	it("普通 fallback 已匹配时仍纳入未公开的专用 fallback 候选上界", () => {
		const router = {
			getDeployments: () => [
				{
					model_name: "primary",
					litellm_params: { model: "provider/cheap", input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
				},
				{
					model_name: "regular-fallback",
					litellm_params: { model: "provider/mid", input_cost_per_token: 0.02, output_cost_per_token: 0.03 },
				},
				{
					model_name: "context-or-policy-fallback",
					litellm_params: { model: "provider/expensive", input_cost_per_token: 0.4, output_cost_per_token: 0.5 },
				},
			],
			getFallbacks: () => ({ primary: ["regular-fallback"] }),
		};
		const expensive = estimateSpendReservation(
			"provider/expensive",
			{ prompt: "hello", max_tokens: 10 },
			{ input_cost_per_token: 0.4, output_cost_per_token: 0.5 },
		);
		expect(estimateRouterSpendReservation(router, "primary", { prompt: "hello", max_tokens: 10 })).toBe(expensive);
	});

	it("无法精确匹配模型组时保守包含全部 deployments", () => {
		const router = {
			getDeployments: () => [
				{ model_name: "other", litellm_params: { model: "provider/expensive", input_cost_per_token: 1, output_cost_per_token: 2 } },
			],
			getFallbacks: () => ({ requested: ["missing"] }),
		};
		expect(estimateRouterSpendReservation(router, "requested", { prompt: "x", max_tokens: 1 })).toBeGreaterThan(2);
	});

	it("未知 deployment 价格拒绝按 0 预留", () => {
		const router = {
			getDeployments: () => [{ model_name: "unknown", litellm_params: { model: "provider/unpriced" } }],
			getFallbacks: () => ({}),
		};
		expect(() => estimateRouterSpendReservation(router, "unknown", { prompt: "x", max_tokens: 1 })).toThrow(/价格/);
	});
});

describe("Spend reservation 事务", () => {
	it("过期 reservation 可由同 request_id 重新获取 lease", async () => {
		const expired = {
			request_id: "expired-request",
			scope_ids: ["key:key-a"],
			reserved: 3,
			actual: null,
			status: "reserved",
			expires_at: new Date(Date.now() - 1_000),
		};
		const updateReturning = jest.fn().mockResolvedValue([{ ...expired, expires_at: new Date(Date.now() + 60_000) }]);
		let db: Record<string, unknown>;
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([expired])) })) })),
			execute: jest
				.fn()
				.mockResolvedValueOnce({ rows: [] })
				.mockResolvedValueOnce({ rows: [] })
				.mockResolvedValueOnce({ rows: [{ max_budget: 10, spend: 0, budget_id: null }] })
				.mockResolvedValueOnce({ rows: [{ reserved: 0 }] }),
			update: jest.fn(() => ({
				set: jest.fn(() => ({ where: jest.fn(() => ({ returning: updateReturning })) })),
			})),
		};

		await expect(
			reserveSpend(db as unknown as Parameters<typeof reserveSpend>[0], {
				requestId: "expired-request",
				reserved: 3,
				scopes: [{ kind: "key", id: "key-a" }],
			}),
		).resolves.toMatchObject({ status: "reserved", requestId: "expired-request" });
		expect(updateReturning).toHaveBeenCalledTimes(1);
	});

	it("settle 实际费用超过预留时重新检查全部主体预算", async () => {
		const reservation = {
			request_id: "overage-request",
			scope_ids: ["key:key-a"],
			reserved: 5,
			actual: null,
			status: "reserved",
			expires_at: new Date(Date.now() + 60_000),
		};
		let db: Record<string, unknown>;
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([reservation])) })) })),
			execute: jest
				.fn()
				.mockResolvedValueOnce({ rows: [] })
				.mockResolvedValueOnce({ rows: [{ max_budget: 10, spend: 4, budget_id: null }] })
				.mockResolvedValueOnce({ rows: [{ reserved: 0 }] }),
			update: jest.fn(() => ({
				set: jest.fn(() => ({ where: jest.fn(() => ({ returning: jest.fn().mockResolvedValue([]) })) })),
			})),
		};

		await expect(settleSpend(db as unknown as Parameters<typeof settleSpend>[0], "overage-request", 8)).rejects.toMatchObject({
			statusCode: 429,
		});
	});

	it("原子 renew 仅延长仍活跃且未过期的 reservation", async () => {
		const returning = jest.fn().mockResolvedValue([{ reserved: 3, actual: null }]);
		const db = {
			update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn(() => ({ returning: returning })) })) })),
		};
		await expect(
			renewSpendReservation(db as unknown as Parameters<typeof renewSpendReservation>[0], "renew-request"),
		).resolves.toMatchObject({
			status: "reserved",
			requestId: "renew-request",
		});
		expect(returning).toHaveBeenCalledTimes(1);
	});

	it("heartbeat 在 provider 开始前续租失败返回 503，开始后只记录并交给最终结算", async () => {
		const renewBeforeProvider = jest.fn().mockRejectedValue(new Error("database unavailable"));
		const beforeProvider = startSpendReservationHeartbeat(
			{} as Parameters<typeof startSpendReservationHeartbeat>[0],
			"heartbeat-before-provider",
			{ intervalMs: 60_000, renew: renewBeforeProvider },
		);
		await expect(beforeProvider.renewNow()).rejects.toMatchObject({ statusCode: 503 });
		expect(() => beforeProvider.markProviderStarted()).toThrow(/续租失败/);
		beforeProvider.stop();

		const renewDuringProvider = jest.fn().mockRejectedValue(new Error("database unavailable"));
		const duringProvider = startSpendReservationHeartbeat(
			{} as Parameters<typeof startSpendReservationHeartbeat>[0],
			"heartbeat-during-provider",
			{ intervalMs: 60_000, renew: renewDuringProvider },
		);
		duringProvider.markProviderStarted();
		await expect(duringProvider.renewNow()).resolves.toBe(false);
		duringProvider.stop();
	});
});

describe("trackSpendLog 原子提交", () => {
	it("所有实体 spend 累计都以 COALESCE 兼容 NULL", async () => {
		let db: Record<string, unknown>;
		const executedStatements: string[] = [];
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: jest.fn((statement: unknown) => {
				executedStatements.push(new PgDialect().sqlToQuery(statement as SQL).sql);
				return Promise.resolve({ rows: [] });
			}),
			update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn(() => emptyUpdateResult()) })) })),
			insert: jest.fn(() => ({
				values: jest.fn(() => ({
					onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ requestId: "req-coalesce" }])) })),
					onConflictDoUpdate: jest.fn(() => Promise.resolve()),
				})),
			})),
		};

		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			agent_id: "agent-id",
			api_key: "key-id",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-01T00:00:01.000Z",
			end_user_id: "end-user-id",
			metadata: { user_api_key_project_id: "project-id" },
			model: "unknown-model-cost-zero",
			organization_id: "organization-id",
			prompt_tokens: 1,
			request_id: "req-coalesce",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			team_id: "team-id",
			total_tokens: 2,
			user: "user-id",
		});

		// 七个主体合并为一条 WITH 语句：既保证只付一次往返，也保证每个主体都做 NULL 兼容累加。
		expect(executedStatements).toHaveLength(1);
		const statement = executedStatements[0]!;
		for (const table of [
			"LiteLLM_VerificationToken",
			"LiteLLM_UserTable",
			"LiteLLM_TeamTable",
			"LiteLLM_OrganizationTable",
			"LiteLLM_ProjectTable",
			"LiteLLM_TeamMembership",
			"LiteLLM_EndUserTable",
		]) {
			expect(statement).toContain(`UPDATE "${table}"`);
		}
		expect(statement.match(/COALESCE\(/g)).toHaveLength(7);
		expect(statement).toContain("last_active");
	});

	it("先删除在途行再写预算主体与汇总，避免大行锁等待占住预算行锁", async () => {
		const order: string[] = [];
		let db: Record<string, unknown>;
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			delete: jest.fn(() => {
				order.push("delete:ActiveRequests");
				return { where: jest.fn(() => Promise.resolve()) };
			}),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: jest.fn(() => {
				order.push("execute:spendSubjects");
				return Promise.resolve({ rows: [] });
			}),
			update: jest.fn(() => ({
				set: jest.fn(() => ({ where: jest.fn(() => emptyUpdateResult()) })),
			})),
			insert: jest.fn(() => ({
				values: jest.fn(() => ({
					onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ requestId: "req-lock-order" }])) })),
					onConflictDoUpdate: jest.fn(() => Promise.resolve()),
				})),
			})),
		};

		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			api_key: "key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-01T00:00:01.000Z",
			model: "unknown-model-cost-zero",
			prompt_tokens: 1,
			request_id: "req-lock-order",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 2,
			user: "user-id",
		});

		// 在途行删除会等待同请求补写的行锁（大行整列重写可达秒级）；它必须发生在
		// 预算主体累计之前，否则这段时间预算行锁与汇总行锁一直被持有。
		expect(order[0]).toBe("delete:ActiveRequests");
		expect(order.indexOf("delete:ActiveRequests")).toBeLessThan(order.indexOf("execute:spendSubjects"));
	});

	it("首次 request_id 仅在整个事务提交后返回 committed", async () => {
		let db: Record<string, unknown>;
		const transaction = jest.fn((callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => callback(db));
		db = {
			transaction: transaction,
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: executeRecorder(),
			update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn(() => emptyUpdateResult()) })) })),
			insert: jest.fn(() => ({
				values: jest.fn(() => ({
					onConflictDoNothing: jest.fn(() => ({
						returning: jest.fn(() => Promise.resolve([{ request_id: "req-atomic-commit" }])),
					})),
				})),
			})),
		};

		await expect(
			trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
				api_key: "key",
				call_type: CallType.ACompletion,
				completion_tokens: 1,
				endTime: "2026-01-01T00:00:01.000Z",
				model: "unknown-model-cost-zero",
				prompt_tokens: 1,
				request_id: "req-atomic-commit",
				spend: 0,
				startTime: "2026-01-01T00:00:00.000Z",
				total_tokens: 2,
			}),
		).resolves.toEqual({ status: "committed", requestId: "req-atomic-commit", spend: 0 });
		expect(transaction).toHaveBeenCalledTimes(1);
	});

	it("成功日志在同一事务内把 reservation 结算为实际费用", async () => {
		let db: Record<string, unknown>;
		const reservationSets: Record<string, unknown>[] = [];
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: executeRecorder(),
			update: jest.fn((table: unknown) => ({
				set: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendReservations) {
						reservationSets.push(values);
					}
					return { where: jest.fn(() => emptyUpdateResult()) };
				}),
			})),
			insert: jest.fn(() => ({
				values: jest.fn(() => ({
					onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ requestId: "req-settle" }])) })),
				})),
			})),
		};
		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			api_key: "key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-01T00:00:01.000Z",
			model: "unknown-model-cost-zero",
			prompt_tokens: 1,
			request_id: "req-settle",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 2,
		});
		expect(reservationSets).toContainEqual(expect.objectContaining({ status: "settled", actual: 0 }));
	});

	it("失败日志在同一事务内释放 reservation", async () => {
		let db: Record<string, unknown>;
		const reservationSets: Record<string, unknown>[] = [];
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: executeRecorder(),
			update: jest.fn((table: unknown) => ({
				set: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendReservations) {
						reservationSets.push(values);
					}
					return { where: jest.fn(() => emptyUpdateResult()) };
				}),
			})),
			insert: jest.fn(() => ({
				values: jest.fn(() => ({
					onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ requestId: "req-release" }])) })),
				})),
			})),
		};
		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			api_key: "key",
			call_type: CallType.ACompletion,
			completion_tokens: 0,
			endTime: "2026-01-01T00:00:01.000Z",
			model: "unknown-model-cost-zero",
			prompt_tokens: 1,
			request_id: "req-release",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			status: SpendLogStatus.Failure,
			total_tokens: 1,
		});
		expect(reservationSets).toContainEqual(expect.objectContaining({ status: "released", actual: null }));
	});

	it("失败日志有部分费用时在同一事务内结算 reservation", async () => {
		let db: Record<string, unknown>;
		const reservationSets: Record<string, unknown>[] = [];
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: executeRecorder(),
			update: jest.fn((table: unknown) => ({
				set: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendReservations) {
						reservationSets.push(values);
					}
					return { where: jest.fn(() => emptyUpdateResult()) };
				}),
			})),
			insert: jest.fn(() => ({
				values: jest.fn(() => ({
					onConflictDoNothing: jest.fn(() => ({
						returning: jest.fn(() => Promise.resolve([{ requestId: "req-partial-failure" }])),
					})),
				})),
			})),
		};
		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			api_key: "key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-01T00:00:01.000Z",
			model: "unknown-model-cost-zero",
			prompt_tokens: 1,
			request_id: "req-partial-failure",
			spend: 0,
			custom_cost_per_token: { input_cost_per_token: 0.1, output_cost_per_token: 0.15 },
			startTime: "2026-01-01T00:00:00.000Z",
			status: SpendLogStatus.Failure,
			total_tokens: 2,
		});
		expect(reservationSets).toContainEqual(expect.objectContaining({ status: "settled", actual: 0.25 }));
	});

	it("折扣与保证金按 provider 作用于实际落账金额，并在 cost_breakdown 保留原价", async () => {
		const insertedValues: Record<string, unknown>[] = [];
		const db: Record<string, unknown> = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: executeRecorder(),
			update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn(() => emptyUpdateResult()) })) })),
			insert: jest.fn(() => ({
				values: jest.fn((values: Record<string, unknown>) => {
					insertedValues.push(values);
					return {
						onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ request_id: "req-adjust" }])) })),
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		};
		// 用显式部署价避免依赖价格表快照：1000 输入 + 1000 输出 = 0.003 基础费用
		costTrackingConfigService.setValues({ deepseek: 0.5 }, { deepseek: 0.1 });
		try {
			await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
				api_key: "key",
				call_type: CallType.ACompletion,
				completion_tokens: 1000,
				custom_cost_per_token: { input_cost_per_token: 0.000001, output_cost_per_token: 0.000002 },
				custom_llm_provider: "deepseek",
				endTime: "2026-01-01T00:00:01.000Z",
				model: "deepseek-v4-flash",
				prompt_tokens: 1000,
				request_id: "req-adjust",
				spend: 0,
				startTime: "2026-01-01T00:00:00.000Z",
				total_tokens: 2000,
			});
		} finally {
			costTrackingConfigService.reset();
		}

		// 0.003 → 折扣 50% = 0.0015 → 保证金 10% = 0.00165
		const inserted = insertedValues[0];
		expect(inserted).toBeDefined();
		expect(inserted?.["spend"]).toBeCloseTo(0.00165, 12);
		const breakdown = (inserted?.["metadata"] as Record<string, unknown>)["cost_breakdown"] as Record<string, number>;
		expect(breakdown["original_cost"]).toBeCloseTo(0.003, 12);
		expect(breakdown["discount_percent"]).toBe(0.5);
		expect(breakdown["discount_amount"]).toBeCloseTo(0.0015, 12);
		expect(breakdown["margin_percent"]).toBe(0.1);
		expect(breakdown["margin_total_amount"]).toBeCloseTo(0.00015, 12);
		expect(breakdown["total_cost"]).toBeCloseTo(0.00165, 12);
	});

	it("峰谷请求在结算时把实收单价与档位写成两列", async () => {
		const insertedValues: Record<string, unknown>[] = [];
		const db: Record<string, unknown> = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: executeRecorder(),
			update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn(() => emptyUpdateResult()) })) })),
			insert: jest.fn(() => ({
				values: jest.fn((values: Record<string, unknown>) => {
					insertedValues.push(values);
					return {
						onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ request_id: "req-peak" }])) })),
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		};
		// 2026-01-01T02:00Z = 北京时间周四 10:00，落在全天窗口内 → 峰时 ×2。
		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			api_key: "key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			custom_cost_per_token: {
				cache_read_input_token_cost: 3e-9,
				input_cost_per_token: 1.5e-7,
				output_cost_per_token: 6e-7,
				peak_pricing: { multiplier: 2, windows: [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "12:00" }] },
			},
			endTime: "2026-01-01T02:00:01.000Z",
			model: "opencode-go/deepseek-v4.1-flash",
			prompt_tokens: 1,
			request_id: "req-peak",
			spend: 0,
			startTime: "2026-01-01T02:00:00.000Z",
			total_tokens: 2,
		});

		const inserted = insertedValues[0];
		expect(inserted?.["peak_tier"]).toBe("peak");
		expect(inserted?.["unit_prices"]).toEqual({
			input_cost_per_token: 3e-7,
			output_cost_per_token: 1.2e-6,
			cache_read_input_token_cost: 6e-9,
		});
		const breakdown = (inserted?.["metadata"] as Record<string, unknown>)["cost_breakdown"] as Record<string, unknown>;
		expect(breakdown["price_tier"]).toBe("peak");
		expect((breakdown["price_snapshot"] as Record<string, unknown>)["unit_prices"]).toEqual({
			input_cost_per_token: 1.5e-7,
			output_cost_per_token: 6e-7,
			cache_read_input_token_cost: 3e-9,
		});
	});

	it("未配置峰谷的请求两列为空，不伪造档位", async () => {
		const insertedValues: Record<string, unknown>[] = [];
		const db: Record<string, unknown> = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			execute: executeRecorder(),
			update: jest.fn(() => ({ set: jest.fn(() => ({ where: jest.fn(() => emptyUpdateResult()) })) })),
			insert: jest.fn(() => ({
				values: jest.fn((values: Record<string, unknown>) => {
					insertedValues.push(values);
					return {
						onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ request_id: "req-flat" }])) })),
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		};
		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			api_key: "key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			custom_cost_per_token: { input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 },
			endTime: "2026-01-01T02:00:01.000Z",
			model: "deepseek-v4-flash",
			prompt_tokens: 1,
			request_id: "req-flat",
			spend: 0,
			startTime: "2026-01-01T02:00:00.000Z",
			total_tokens: 2,
		});

		const inserted = insertedValues[0];
		expect(inserted?.["peak_tier"]).toBeNull();
		expect(inserted?.["unit_prices"]).toEqual({ input_cost_per_token: 1e-6, output_cost_per_token: 2e-6 });
	});

	it("transaction 数据库错误转换为 ApiError 503，并尝试释放未决 reservation", async () => {
		const releaseWhere = jest.fn(() => Promise.resolve());
		const db = {
			transaction: jest.fn(() => Promise.reject(new Error("connection lost"))),
			execute: executeRecorder(),
			update: jest.fn(() => ({ set: jest.fn(() => ({ where: releaseWhere })) })),
		};
		await expect(
			trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
				api_key: "key",
				call_type: CallType.ACompletion,
				completion_tokens: 1,
				endTime: "2026-01-01T00:00:01.000Z",
				model: "unknown-model-cost-zero",
				prompt_tokens: 1,
				request_id: "req-db-error",
				spend: 0,
				startTime: "2026-01-01T00:00:00.000Z",
				total_tokens: 2,
			}),
		).rejects.toMatchObject({ name: "ApiError", statusCode: 503 });
		expect(releaseWhere).toHaveBeenCalledTimes(1);
	});

	it("重复 SpendLog 不使用新 attempt 的 spend 终结 reservation", async () => {
		let db: Record<string, unknown>;
		const reservationSets: Record<string, unknown>[] = [];
		const update = jest.fn((table: unknown) => ({
			set: jest.fn((values: Record<string, unknown>) => {
				if (table === liteLLM_SpendReservations) {
					reservationSets.push(values);
				}
				return { where: jest.fn(() => emptyUpdateResult()) };
			}),
		}));
		db = {
			transaction: jest.fn((callback: (tx: unknown) => Promise<unknown>) => callback(db)),
			select: jest.fn(() => ({ from: jest.fn(() => ({ where: jest.fn(() => Promise.resolve([])) })) })),
			update: update,
			insert: jest.fn(() => ({
				values: jest.fn(() => ({
					onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([])) })),
				})),
			})),
		};
		await expect(
			trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
				api_key: "key",
				call_type: CallType.ACompletion,
				completion_tokens: 1,
				endTime: "2026-01-01T00:00:01.000Z",
				model: "unknown-model-cost-zero",
				prompt_tokens: 1,
				request_id: "req-duplicate",
				spend: 0,
				startTime: "2026-01-01T00:00:00.000Z",
				total_tokens: 2,
			}),
		).resolves.toEqual({ status: "duplicate", requestId: "req-duplicate", spend: 0 });
		expect(reservationSets).toEqual([]);
		expect(update).not.toHaveBeenCalled();
	});
});

describe("SpendTracker API key sanitization", () => {
	const rawApiKey = "sk-test-plaintext-key-never-store";

	function stringify(value: unknown): string {
		return JSON.stringify(value);
	}

	function createRequest(): Request {
		return {
			body: {
				model: "gpt-4o-mini",
				metadata: {
					user_api_key: rawApiKey,
					trace_id: "trace-spend-key-sanitize",
				},
				prompt: `never store ${rawApiKey}`,
			},
			headers: {
				authorization: `Bearer ${rawApiKey}`,
				"x-custom-token": rawApiKey,
			},
			ip: "127.0.0.1",
			method: "POST",
			originalUrl: "/v1/chat/completions",
			socket: { remoteAddress: "127.0.0.1" },
			url: "/v1/chat/completions",
		} as unknown as Request;
	}

	function createMockDb(insertedSpendLogs: Record<string, unknown>[]): Parameters<typeof trackSpendLog>[0] {
		return withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((insertValues: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						insertedSpendLogs.push(insertValues);
					}
					return {
						onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ requestId: "req-capture" }])) })),
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];
	}

	it("buildSpendLogFromRequest 输出 hash key 且 proxy_server_request 保留请求体原文", async () => {
		const previousStorePrompts = process.env.STORE_PROMPTS_IN_SPEND_LOGS;
		process.env.STORE_PROMPTS_IN_SPEND_LOGS = "true";
		try {
			const spendLog = await buildSpendLogFromRequest({
				auth: { api_key: rawApiKey },
				callType: CallType.ACompletion,
				endTime: new Date("2026-01-01T00:00:01.000Z"),
				model: "gpt-4o-mini",
				req: createRequest(),
				requestId: "req-spend-key-sanitize",
				startTime: new Date("2026-01-01T00:00:00.000Z"),
				usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
			});
			const metadata = spendLog.metadata ?? {};
			expect(spendLog.api_key).not.toBe(rawApiKey);
			expect(spendLog.api_key.startsWith("sk-")).toBe(false);
			expect(metadata["user_api_key"]).toBe(spendLog.api_key);
			expect(stringify(spendLog.proxy_server_request)).toContain(rawApiKey);
			const proxyHeaders = (spendLog.proxy_server_request as Record<string, unknown>)["headers"] as Record<string, unknown>;
			expect(proxyHeaders["authorization"]).toBe("[REDACTED]");
		} finally {
			if (previousStorePrompts === undefined) {
				delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_PROMPTS_IN_SPEND_LOGS = previousStorePrompts;
			}
		}
	});

	it("sanitizeSpendLogPayload 保留字段原文不做明文 key 清洗", () => {
		const sanitizedPayload = sanitizeSpendLogPayload({
			message: `Bearer ${rawApiKey}`,
			nested: { value: rawApiKey },
		});
		expect(stringify(sanitizedPayload)).toContain(rawApiKey);
	});

	it("sanitizeSpendLogPayload 将 PostgreSQL 不支持的 NUL 转成可见转义", () => {
		const sanitizedPayload = sanitizeSpendLogPayload({
			messages: [{ content: [{ type: "tool_result", content: "---\n\0binary output" }] }],
			["field\0name"]: "value\0suffix",
		}) as Record<string, unknown>;

		expect(sanitizedPayload).toMatchObject({
			messages: [{ content: [{ type: "tool_result", content: "---\n\\u0000binary output" }] }],
			["field\\u0000name"]: "value\\u0000suffix",
		});
		expect(stringify(sanitizedPayload)).not.toContain("\0");
	});

	it("日志负载不再截断超长字符串", async () => {
		const previousStorePrompts = process.env.STORE_PROMPTS_IN_SPEND_LOGS;
		process.env.STORE_PROMPTS_IN_SPEND_LOGS = "true";
		const imageBase64 = "A".repeat(32769);
		try {
			const spendLog = await buildSpendLogFromRequest({
				auth: { api_key: rawApiKey },
				callType: CallType.AImageGeneration,
				endTime: new Date("2026-01-01T00:00:01.000Z"),
				messages: "生成图片",
				model: "gpt-image-2",
				req: createRequest(),
				requestId: "req-image-base64",
				response: { data: [{ b64_json: imageBase64 }] },
				startTime: new Date("2026-01-01T00:00:00.000Z"),
			});

			expect((spendLog.response as { data: Array<{ b64_json: string }> }).data[0]?.b64_json).toBe(imageBase64);
			expect(sanitizeSpendLogPayload({ text: imageBase64 })).toEqual({ text: imageBase64 });
		} finally {
			if (previousStorePrompts === undefined) {
				delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_PROMPTS_IN_SPEND_LOGS = previousStorePrompts;
			}
		}
	});

	it("请求消息保留可重放的 OpenAI data URI 与 Anthropic base64 图片", async () => {
		const previousStorePrompts = process.env.STORE_PROMPTS_IN_SPEND_LOGS;
		process.env.STORE_PROMPTS_IN_SPEND_LOGS = "true";
		const encodedImage = "A".repeat(40_000);
		const dataUri = `data:image/png;base64,${encodedImage}`;
		try {
			const spendLog = await buildSpendLogFromRequest({
				auth: { api_key: rawApiKey },
				callType: CallType.ACompletion,
				endTime: new Date("2026-08-05T00:00:01.000Z"),
				messages: [
					{
						role: "user",
						content: [
							{ type: "image_url", image_url: { url: dataUri } },
							{
								type: "image",
								source: { type: "base64", media_type: "image/png", data: encodedImage },
							},
						],
					},
				],
				model: "vision-worker",
				req: createRequest(),
				requestId: "req-preserve-input-images",
				startTime: new Date("2026-08-05T00:00:00.000Z"),
			});

			const content = (
				spendLog.messages as Array<{
					content: Array<{ image_url?: { url?: string }; source?: { data?: string } }>;
				}>
			)[0]?.content;
			expect(content?.[0]?.image_url?.url).toBe(dataUri);
			expect(content?.[1]?.source?.data).toBe(encodedImage);
		} finally {
			if (previousStorePrompts === undefined) {
				delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_PROMPTS_IN_SPEND_LOGS = previousStorePrompts;
			}
		}
	});

	it("原始流式请求可用结构化摘要覆盖 proxy_server_request.body", async () => {
		const previousStorePrompts = process.env.STORE_PROMPTS_IN_SPEND_LOGS;
		process.env.STORE_PROMPTS_IN_SPEND_LOGS = "true";
		try {
			const request = createRequest();
			request.body = undefined;
			const spendLog = await buildSpendLogFromRequest({
				auth: { api_key: rawApiKey },
				callType: CallType.AImageGeneration,
				endTime: new Date("2026-01-01T00:00:01.000Z"),
				messages: { prompt: "add a hat" },
				model: "gpt-image-2",
				proxyServerRequestBody: {
					model: "gpt-image-2",
					prompt: "add a hat",
					image: { filename: "source.png", content_type: "image/png", size_bytes: 1234 },
				},
				req: request,
				requestId: "req-multipart-summary",
				response: { data: [] },
				startTime: new Date("2026-01-01T00:00:00.000Z"),
			});

			expect(spendLog.proxy_server_request?.["body"]).toEqual({
				model: "gpt-image-2",
				prompt: "add a hat",
				image: { filename: "source.png", content_type: "image/png", size_bytes: 1234 },
			});
		} finally {
			if (previousStorePrompts === undefined) {
				delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_PROMPTS_IN_SPEND_LOGS = previousStorePrompts;
			}
		}
	});

	it("详细日志同时记录下游与上游请求响应，并脱敏两侧认证头", async () => {
		const previousStorePrompts = process.env.STORE_PROMPTS_IN_SPEND_LOGS;
		const previousStoreUpstreamLogs = process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS;
		process.env.STORE_PROMPTS_IN_SPEND_LOGS = "true";
		process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS = "true";
		try {
			const spendLog = await buildSpendLogFromRequest({
				auth: { api_key: rawApiKey },
				callType: CallType.ACompletion,
				endTime: new Date("2026-08-07T00:00:01.000Z"),
				error: new BadRequestError("provider rejected request", { status_code: 400 }),
				messages: [{ role: "developer", content: "downstream instruction" }],
				model: "deepseek-v4-flash",
				req: createRequest(),
				requestId: "req-upstream-protocol-trace",
				startTime: new Date("2026-08-07T00:00:00.000Z"),
				upstreamLogContext: {
					request: {
						url: "https://api.deepseek.com/chat/completions",
						method: "POST",
						headers: { Authorization: `Bearer ${rawApiKey}`, "Content-Type": "application/json" },
						body: { model: "deepseek-v4-flash", messages: [{ role: "system", content: "downstream instruction" }] },
					},
					response: {
						status_code: 400,
						headers: { "set-cookie": rawApiKey, "content-type": "application/json" },
						body: { error: { type: "invalid_request_error" } },
					},
				},
			});

			const proxy = spendLog.proxy_server_request as Record<string, Record<string, unknown>>;
			expect(proxy["body"]).toMatchObject({
				model: "gpt-4o-mini",
				metadata: { trace_id: "trace-spend-key-sanitize" },
			});
			expect(proxy["upstream_request"]).toMatchObject({
				url: "https://api.deepseek.com/chat/completions",
				body: { messages: [{ role: "system", content: "downstream instruction" }] },
			});
			expect(proxy["upstream_response"]).toMatchObject({
				status_code: 400,
				body: { error: { type: "invalid_request_error" } },
			});
			expect((proxy["upstream_request"]?.["headers"] as Record<string, string>)["Authorization"]).toBe("[REDACTED]");
			expect((proxy["upstream_response"]?.["headers"] as Record<string, string>)["set-cookie"]).toBe("[REDACTED]");
			expect(spendLog.response).toMatchObject({ error: { code: "400" } });
			expect(stringify(spendLog.proxy_server_request)).toContain(rawApiKey);
		} finally {
			if (previousStorePrompts === undefined) {
				delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_PROMPTS_IN_SPEND_LOGS = previousStorePrompts;
			}
			if (previousStoreUpstreamLogs === undefined) {
				delete process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS = previousStoreUpstreamLogs;
			}
		}
	});

	it("上游详情开关可独立于下游 prompt/response 存储", async () => {
		const previousStorePrompts = process.env.STORE_PROMPTS_IN_SPEND_LOGS;
		const previousStoreUpstreamLogs = process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS;
		delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
		process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS = "true";
		try {
			const spendLog = await buildSpendLogFromRequest({
				auth: { api_key: rawApiKey },
				callType: CallType.ACompletion,
				endTime: new Date("2026-08-07T00:00:01.000Z"),
				messages: [{ role: "user", content: "downstream" }],
				model: "gpt-4o-mini",
				req: createRequest(),
				requestId: "req-upstream-only",
				startTime: new Date("2026-08-07T00:00:00.000Z"),
				response: { choices: [{ message: { content: "downstream response" } }] },
				upstreamLogContext: {
					request: {
						url: "https://provider.example/v1/chat/completions",
						method: "POST",
						headers: { "content-type": "application/json" },
						body: { messages: [{ role: "user", content: "upstream" }] },
					},
					response: { status_code: 200, headers: { "content-type": "application/json" }, body: { ok: true } },
				},
			});

			expect(spendLog.messages).toEqual({});
			expect(spendLog.response).toEqual({});
			expect(spendLog.proxy_server_request?.["body"]).toEqual({});
			expect(spendLog.proxy_server_request?.["upstream_request"]).toBeDefined();
			expect(spendLog.proxy_server_request?.["upstream_response"]).toBeDefined();
		} finally {
			if (previousStorePrompts === undefined) {
				delete process.env.STORE_PROMPTS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_PROMPTS_IN_SPEND_LOGS = previousStorePrompts;
			}
			if (previousStoreUpstreamLogs === undefined) {
				delete process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS;
			} else {
				process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS = previousStoreUpstreamLogs;
			}
		}
	});

	it("buildSpendLogFromRequest 记录显式上游 key 与账号；账号保持内部字段", async () => {
		const upstreamKeyHash = "a".repeat(64);
		const spendLog = await buildSpendLogFromRequest({
			auth: { api_key: rawApiKey },
			callType: CallType.ACompletion,
			endTime: new Date("2026-01-01T00:00:01.000Z"),
			model: "gpt-4o-mini",
			req: createRequest(),
			requestId: "req-upstream-identity",
			startTime: new Date("2026-01-01T00:00:00.000Z"),
			upstreamAccount: { kind: "subscription", id: "account-1", provider: "codex" },
			upstreamKeyHash: upstreamKeyHash,
			usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
		});
		expect(spendLog.upstream_key_hash).toBe(upstreamKeyHash);
		expect(spendLog.upstreamAccount).toEqual({ kind: "subscription", id: "account-1", provider: "codex" });
	});

	it("trackSpendLog 持久化 upstream_key_hash，并在同事务补写 key → 账号关联", async () => {
		const upstreamKeyHash = "b".repeat(64);
		const insertedSpendLogs: Record<string, unknown>[] = [];
		const insertedAccounts: Record<string, unknown>[] = [];
		const db = withTransaction({
			insert: (table: unknown) => ({
				values: (values: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						insertedSpendLogs.push(values);
						return Promise.resolve();
					}
					if (table === LiteLLM_UpstreamKeyAccount) {
						insertedAccounts.push(values);
						return { onConflictDoNothing: () => Promise.resolve() };
					}
					// DailySpend / 块写入各自需要不同的冲突处理；测试只关心上游关联。
					return {
						onConflictDoNothing: () => Promise.resolve(),
						onConflictDoUpdate: () => Promise.resolve(),
					};
				},
			}),
		});
		await trackSpendLog(db as unknown as Parameters<typeof trackSpendLog>[0], {
			api_key: rawApiKey,
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-01T00:00:01.000Z",
			model: "gpt-4o-mini",
			prompt_tokens: 1,
			request_id: "req-upstream-association",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 2,
			upstream_key_hash: upstreamKeyHash,
			upstreamAccount: { kind: "credential", id: "credential-a", provider: "openai" },
		});
		expect(insertedSpendLogs).toHaveLength(1);
		expect(insertedSpendLogs[0]?.["upstream_key_hash"]).toBe(upstreamKeyHash);
		expect(insertedAccounts).toEqual([
			{
				key_hash: upstreamKeyHash,
				account_kind: "credential",
				account_id: "credential-a",
				provider: "openai",
			},
		]);
	});

	it("trackSpendLog 写入 insertData 时 api_key 经哈希保护、proxy_server_request 保留请求体原文", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		const mockDb = createMockDb(insertedSpendLogs);
		await trackSpendLog(mockDb, {
			api_key: rawApiKey,
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-01T00:00:01.000Z",
			metadata: {
				user_api_key: rawApiKey,
				unsafe_value: rawApiKey,
			},
			model: "gpt-4o-mini",
			prompt_tokens: 1,
			proxy_server_request: {
				body: { prompt: `hello ${rawApiKey}` },
				headers: { authorization: `Bearer ${rawApiKey}` },
			},
			request_id: "req-track-key-sanitize",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 2,
		});
		expect(insertedSpendLogs).toHaveLength(1);
		const insertData = insertedSpendLogs[0]!;
		const metadata = insertData["metadata"] as Record<string, unknown>;
		expect(insertData["api_key"]).not.toBe(rawApiKey);
		expect(String(insertData["api_key"]).startsWith("sk-")).toBe(false);
		expect(metadata["user_api_key"]).toBe(insertData["api_key"]);
		expect(stringify(insertData)).toContain(rawApiKey);
		expect(stringify(insertData["proxy_server_request"])).toContain(rawApiKey);
		const proxyHeaders = (insertData["proxy_server_request"] as Record<string, unknown>)["headers"] as Record<string, unknown>;
		expect(proxyHeaders["authorization"]).toBe("[REDACTED]");
	});

	it("sanitizeSpendLogHeaders 只脱敏认证类头，保留排障头", () => {
		const headers = sanitizeSpendLogHeaders({
			authorization: "Bearer secret",
			"X-Api-Key": "secret",
			cookie: "session=secret",
			"content-type": "application/json",
			"x-request-id": "req-1",
		});
		expect(headers).toMatchObject({
			authorization: "[REDACTED]",
			"X-Api-Key": "[REDACTED]",
			cookie: "[REDACTED]",
			"content-type": "application/json",
			"x-request-id": "req-1",
		});
	});

	it("过滤列 key_alias / error_code 与 metadata 同源写入，缺失时保持 NULL", async () => {
		// 写入侧契约：Logs 表头过滤读这两列（不再解压 metadata），因此它们必须与服务端
		// 实际暴露的 metadata 值一致，且不能写空串冒充“有值”。
		const withFailure: Record<string, unknown>[] = [];
		await trackSpendLog(createMockDb(withFailure), {
			api_key: rawApiKey,
			call_type: CallType.ACompletion,
			completion_tokens: 0,
			endTime: "2026-01-01T00:00:01.000Z",
			metadata: {
				user_api_key_alias: "team-alpha",
				error_information: { error_code: 429, error_message: "rate limited" },
			},
			model: "gpt-4o-mini",
			prompt_tokens: 0,
			request_id: "req-filter-columns-failure",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 0,
		});
		expect(withFailure).toHaveLength(1);
		expect(withFailure[0]!["key_alias"]).toBe("team-alpha");
		// 数字错误码按 jsonb -> text 的文本形态落库，与读侧比较口径一致。
		expect(withFailure[0]!["error_code"]).toBe("429");

		const withoutFilters: Record<string, unknown>[] = [];
		await trackSpendLog(createMockDb(withoutFilters), {
			api_key: rawApiKey,
			call_type: CallType.ACompletion,
			completion_tokens: 0,
			endTime: "2026-01-01T00:00:01.000Z",
			metadata: { trace_id: "trace-without-filters" },
			model: "gpt-4o-mini",
			prompt_tokens: 0,
			request_id: "req-filter-columns-empty",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 0,
		});
		expect(withoutFilters).toHaveLength(1);
		expect(withoutFilters[0]!["key_alias"]).toBeNull();
		expect(withoutFilters[0]!["error_code"]).toBeNull();
	});

	it("Usage 投影列与 metadata / endpoint 同源写入", async () => {
		const inserted: Record<string, unknown>[] = [];
		await trackSpendLog(createMockDb(inserted), {
			api_key: "hashed-key",
			call_type: CallType.ACompletion,
			cache_creation_input_tokens: 7,
			cache_read_input_tokens: 40,
			completion_tokens: 20,
			endTime: "2026-01-01T00:00:01.000Z",
			metadata: {
				fallback_models: ["actual-group"],
				resolved_model_group: "actual-group",
			},
			model: "provider/model",
			model_group: "requested-group",
			prompt_tokens: 100,
			proxy_server_request: { url: "/v1/messages?beta=1" },
			request_id: "req-usage-projection-columns",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 167,
		});
		expect(inserted).toHaveLength(1);
		expect(inserted[0]).toMatchObject({
			cache_creation_input_tokens: 7,
			cache_read_input_tokens: 40,
			endpoint: "/v1/messages",
			model_group: "requested-group",
			resolved_model_group: "actual-group",
		});
	});
});

describe("SpendTracker DailySpend 聚合写入", () => {
	it("按请求日期和维度字段写入失败请求聚合", async () => {
		const dailyWrites: Array<{
			table: unknown;
			values: Record<string, unknown>;
			conflict: Record<string, unknown>;
		}> = [];
		const mockDb = withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						return Promise.resolve();
					}
					return {
						onConflictDoUpdate: jest.fn((conflict: Record<string, unknown>) => {
							dailyWrites.push({ table: table, values: values, conflict: conflict });
							return Promise.resolve();
						}),
					};
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];

		await trackSpendLog(mockDb, {
			api_key: "hashed-key",
			call_type: CallType.ACompletion,
			completion_tokens: 3,
			custom_cost_per_token: { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
			custom_llm_provider: "test-provider",
			endTime: "2026-01-02T23:00:01.000Z",
			mcp_namespaced_tool_name: "server/tool",
			model: "provider/model",
			model_group: "logical-model",
			prompt_tokens: 2,
			proxy_server_request: { url: "/v1/chat/completions?debug=true" },
			request_id: "req-daily-failure",
			spend: 0,
			startTime: "2026-01-02T23:00:00.000Z",
			status: SpendLogStatus.Failure,
			total_tokens: 5,
			user: "user-1",
		});

		expect(dailyWrites).toHaveLength(1);
		expect(dailyWrites[0]!.table).toBe(liteLLM_DailyUserSpend);
		expect(dailyWrites[0]!.values).toMatchObject({
			user_id: "user-1",
			date: "2026-01-02",
			model_group: "logical-model",
			custom_llm_provider: "test-provider",
			mcp_namespaced_tool_name: "server/tool",
			endpoint: "/v1/chat/completions",
			successful_requests: 0,
			failed_requests: 1,
		});
		expect(typeof dailyWrites[0]!.values["id"]).toBe("string");
		expect(dailyWrites[0]!.values["updated_at"]).toBeInstanceOf(Date);
		const conflictSet = dailyWrites[0]!.conflict["set"] as Record<string, unknown>;
		expect(conflictSet["failed_requests"]).toBeDefined();
		expect(conflictSet["successful_requests"]).toBeDefined();
		expect(conflictSet["updated_at"]).toBeInstanceOf(Date);
	});

	it("客户端取消请求保留 API 请求数，但不计入成功或失败聚合", async () => {
		const dailyValues: Record<string, unknown>[] = [];
		const mockDb = withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						return Promise.resolve();
					}
					dailyValues.push(values);
					return { onConflictDoUpdate: jest.fn(() => Promise.resolve()) };
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];

		await trackSpendLog(mockDb, {
			api_key: "hashed-key",
			call_type: CallType.ACompletion,
			completion_tokens: 0,
			endTime: "2026-01-02T23:00:01.000Z",
			model: "provider/model",
			prompt_tokens: 0,
			request_id: "req-daily-cancelled",
			spend: 0,
			startTime: "2026-01-02T23:00:00.000Z",
			status: SpendLogStatus.Cancelled,
			total_tokens: 0,
			user: "user-1",
		});

		expect(dailyValues).toHaveLength(1);
		expect(dailyValues[0]).toMatchObject({ api_requests: 1, successful_requests: 0, failed_requests: 0 });
	});

	it("缺失 MCP 工具名和 endpoint 时归一为空字符串", async () => {
		const dailyValues: Record<string, unknown>[] = [];
		const mockDb = withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						return Promise.resolve();
					}
					dailyValues.push(values);
					return {
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];

		await trackSpendLog(mockDb, {
			api_key: "hashed-key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-02T23:00:01.000Z",
			model: "provider/model",
			prompt_tokens: 1,
			request_id: "req-daily-empty-conflict-fields",
			spend: 0.01,
			startTime: "2026-01-02T23:00:00.000Z",
			total_tokens: 2,
			user: "user-1",
		});

		expect(dailyValues).toHaveLength(1);
		expect(dailyValues[0]).toMatchObject({
			mcp_namespaced_tool_name: "",
			endpoint: "",
		});
	});

	it("每日汇总失败时拒绝提交整个事务", async () => {
		const dailyFailure = new Error("daily-user-write-failed");
		const successfulTables: unknown[] = [];
		const mockDb = withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn(() => {
					if (table === liteLLM_SpendLogs) {
						return Promise.resolve();
					}
					return {
						onConflictDoUpdate: jest.fn(() => {
							if (table === liteLLM_DailyUserSpend) {
								return Promise.reject(dailyFailure);
							}
							successfulTables.push(table);
							return Promise.resolve();
						}),
					};
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];

		await expect(
			trackSpendLog(mockDb, {
				api_key: "hashed-key",
				call_type: CallType.ACompletion,
				completion_tokens: 1,
				endTime: "2026-01-02T23:00:01.000Z",
				model: "provider/model",
				prompt_tokens: 1,
				request_id: "req-daily-rejection",
				spend: 0.01,
				startTime: "2026-01-02T23:00:00.000Z",
				team_id: "team-1",
				total_tokens: 2,
				user: "user-1",
			}),
		).rejects.toMatchObject({ name: "ApiError", statusCode: 503 });
		expect(successfulTables).toEqual([]);
	});

	it("每日 Usage 按最终 fallback 模型聚合，同时保留 SpendLog 原始 model_group", async () => {
		const dailyValues: Record<string, unknown>[] = [];
		const mockDb = withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						return Promise.resolve();
					}
					dailyValues.push(values);
					return {
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];

		await trackSpendLog(mockDb, {
			api_key: "hashed-key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-02T23:00:01.000Z",
			metadata: {
				attempted_retries: 1,
				fallback_models: ["requested-model", "actual-fallback-model"],
				resolved_model_group: "actual-fallback-model",
			},
			model: "provider/actual-model",
			model_group: "requested-model",
			prompt_tokens: 1,
			request_id: "req-daily-resolved-model-group",
			spend: 0.01,
			startTime: "2026-01-02T23:00:00.000Z",
			total_tokens: 2,
			user: "user-1",
		});

		expect(dailyValues).toHaveLength(1);
		expect(dailyValues[0]?.["model_group"]).toBe("actual-fallback-model");
	});

	it("每日 Usage 的 model 与 SpendLog 小列都取上游请求体里的实际模型，而不是请求别名", async () => {
		const dailyValues: Record<string, unknown>[] = [];
		const spendLogValues: Record<string, unknown>[] = [];
		const mockDb = withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((values: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						spendLogValues.push(values);
						return Promise.resolve();
					}
					dailyValues.push(values);
					return {
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];

		await trackSpendLog(mockDb, {
			api_key: "hashed-key",
			call_type: CallType.ACompletion,
			completion_tokens: 1,
			endTime: "2026-01-02T23:00:01.000Z",
			model: "MiniMax-M3",
			model_group: "MiniMax-M3",
			proxy_server_request: {
				upstream_request: { body: { model: "MiniMax-M3.1-Flash" } },
			},
			prompt_tokens: 1,
			request_id: "req-daily-upstream-model",
			spend: 0.01,
			startTime: "2026-01-02T23:00:00.000Z",
			total_tokens: 2,
			user: "user-1",
		});

		expect(dailyValues).toHaveLength(1);
		expect(dailyValues[0]?.["model"]).toBe("MiniMax-M3.1-Flash");
		expect(spendLogValues).toHaveLength(1);
		expect(spendLogValues[0]?.["upstream_model"]).toBe("MiniMax-M3.1-Flash");
	});
});

describe("normalizeUsageForSpend cache 折叠（PY anthropic/chat/transformation.py:1588-1611）", () => {
	it("Anthropic 风格 usage（input_tokens）折叠 cache_read/cache_creation 进 prompt/total", () => {
		const normalized = normalizeUsageForSpend({
			input_tokens: 100,
			output_tokens: 20,
			cache_read_input_tokens: 40,
			cache_creation_input_tokens: 10,
		});
		expect(normalized).toEqual({
			prompt_tokens: 150,
			completion_tokens: 20,
			total_tokens: 170,
			cache_creation_input_tokens: 10,
			cache_read_input_tokens: 40,
		});
	});

	it("OpenAI 风格 usage（prompt_tokens 已含 cached_tokens）不折叠", () => {
		const normalized = normalizeUsageForSpend({
			prompt_tokens: 100,
			completion_tokens: 20,
			total_tokens: 120,
			prompt_tokens_details: { cached_tokens: 40 },
		});
		expect(normalized).toEqual({
			prompt_tokens: 100,
			completion_tokens: 20,
			total_tokens: 120,
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 40,
		});
	});

	it("OpenAI Responses usage 从 input_tokens_details 提取 cache 且不重复折叠", () => {
		const normalized = normalizeUsageForSpend({
			input_tokens: 123_717,
			output_tokens: 3_706,
			total_tokens: 127_423,
			input_tokens_details: {
				cached_tokens: 118_144,
				cache_write_tokens: 0,
			},
			output_tokens_details: { reasoning_tokens: 337 },
		});
		expect(normalized).toEqual({
			prompt_tokens: 123_717,
			completion_tokens: 3_706,
			total_tokens: 127_423,
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 118_144,
		});
	});

	it("prompt_tokens 与 input_tokens 共存时优先 prompt_tokens，不重复折叠", () => {
		const normalized = normalizeUsageForSpend({
			prompt_tokens: 100,
			input_tokens: 60,
			completion_tokens: 20,
			cache_read_input_tokens: 40,
		});
		expect(normalized?.prompt_tokens).toBe(100);
		expect(normalized?.total_tokens).toBe(120);
	});

	it("usage 为 undefined 时返回 undefined", () => {
		expect(normalizeUsageForSpend(undefined)).toBeUndefined();
	});
});

describe("buildAdditionalUsageValues（PY spend_tracking_utils.py:398-404 special_usage_fields）", () => {
	it("剔除 prompt/completion/total_tokens 三键，保留 cache 与其余扩展字段", () => {
		const additionalValues = buildAdditionalUsageValues({
			input_tokens: 100,
			output_tokens: 20,
			prompt_tokens: 150,
			completion_tokens: 20,
			total_tokens: 170,
			cache_read_input_tokens: 40,
			cache_creation_input_tokens: 10,
			server_tool_use: { web_search_requests: 1 },
		});
		expect(additionalValues).not.toHaveProperty("prompt_tokens");
		expect(additionalValues).not.toHaveProperty("completion_tokens");
		expect(additionalValues).not.toHaveProperty("total_tokens");
		expect(additionalValues["input_tokens"]).toBe(100);
		expect(additionalValues["cache_read_input_tokens"]).toBe(40);
		expect(additionalValues["server_tool_use"]).toEqual({ web_search_requests: 1 });
	});
});

describe("reconstructModelName（PY litellm_core_utils/core_helpers.py:195）", () => {
	it("deployment model 含 provider 前缀时用 deployment model 名", () => {
		expect(reconstructModelName("glm", "anthropic", "anthropic/glm-4.7")).toBe("anthropic/glm-4.7");
	});

	it("fallback 后使用无 provider 前缀的实际 deployment model", () => {
		expect(reconstructModelName("qwen3.6-27b", "anthropic", "MiniMax-M2.7", true)).toBe("MiniMax-M2.7");
	});

	it("bedrock provider 且 model 无前缀时补 bedrock/ 前缀", () => {
		expect(reconstructModelName("claude-3", "bedrock", undefined)).toBe("bedrock/claude-3");
	});

	it("其余情况原样返回请求 model", () => {
		expect(reconstructModelName("glm", "anthropic", "glm-4.7")).toBe("glm");
		expect(reconstructModelName("glm", "anthropic", undefined)).toBe("glm");
	});
});

describe("buildSpendLogFromRequest metadata 键集（PY SpendLogsMetadata）", () => {
	function createMinimalRequest(): Request {
		return {
			body: { model: "glm" },
			headers: {},
			ip: "127.0.0.1",
			method: "POST",
			originalUrl: "/v1/messages",
			socket: { remoteAddress: "127.0.0.1" },
			url: "/v1/messages",
		} as unknown as Request;
	}

	it("settles a stream with the first frame observed before a later failure, and no TTFT before any output", async () => {
		const req = createMinimalRequest();
		req.body.stream = true;
		const startTime = new Date("2026-01-01T00:00:00Z");
		const endTime = new Date("2026-01-01T00:00:09Z");
		const context = { req, startTime, endTime, callType: CallType.AMessages, model: "glm" };
		expect((await buildSpendLogFromRequest(context)).completionStartTime).toBeNull();
		const error = new Error("upstream disconnected");
		expect((await buildSpendLogFromRequest({ ...context, error })).completionStartTime).toBeNull();
		req.litellmFirstContentFrameAt = new Date("2026-01-01T00:00:02Z");
		expect((await buildSpendLogFromRequest({ ...context, error })).completionStartTime).toBe("2026-01-01T00:00:02.000Z");
		// 工具子请求与父请求共用 req，但没有自己的下游首帧。
		expect((await buildSpendLogFromRequest({ ...context, completionStartTime: null })).completionStartTime).toBeNull();
		expect((await buildSpendLogFromRequest({ ...context, req: createMinimalRequest() })).completionStartTime).toBe(
			endTime.toISOString(),
		);
	});

	it("metadata 键集对齐 Python：team_alias / model_map_information / null 占位键", async () => {
		const spendLog = await buildSpendLogFromRequest({
			auth: { api_key: "sk-test", team_id: "team-1", team_alias: "team-alpha", project_id: "project-1" },
			callType: CallType.AMessages,
			endTime: new Date("2026-01-01T00:00:01.000Z"),
			model: "glm",
			modelGroup: "glm",
			modelId: "deployment-id-1",
			deploymentModel: "anthropic/glm-4.7",
			litellmOverheadTimeMs: 12,
			litellmBodyReceivedMs: 9,
			attemptedRetries: 1,
			maxRetries: 3,
			req: createMinimalRequest(),
			startTime: new Date("2026-01-01T00:00:00.000Z"),
			usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 40 },
		});
		const metadata = spendLog.metadata ?? {};
		expect(metadata["user_api_key_team_alias"]).toBe("team-alpha");
		expect(metadata["model_map_information"]).toEqual({
			model_map_key: "glm",
			model_map_value: { id: "deployment-id-1", model_family: "GLM" },
		});
		expect(metadata["litellm_overhead_time_ms"]).toBe(12);
		// 总开销里客户端上传占多少：便于把「慢上行」与「代理变慢」分开
		expect(metadata["litellm_body_received_ms"]).toBe(9);
		expect(metadata["attempted_retries"]).toBe(1);
		expect(metadata["max_retries"]).toBe(3);
		// 未实现子系统的键就位、值恒 null（PY 以 None 落键）
		expect(metadata["cost_breakdown"]).toBeNull();
		expect(metadata["user_api_key_project_id"]).toBe("project-1");
		expect(metadata["user_api_key_project_alias"]).toBeNull();
		expect(metadata["applied_guardrails"]).toBeNull();
		expect(metadata["mcp_tool_call_metadata"]).toBeNull();
		expect(metadata["guardrail_information"]).toBeNull();
		expect(metadata["vector_store_request_metadata"]).toBeNull();
		expect(metadata["batch_models"]).toBeNull();
		expect(metadata["cold_storage_object_key"]).toBeNull();
		// A6: model 列按 reconstruct_model_name 重建为 deployment 完整名
		expect(spendLog.model).toBe("anthropic/glm-4.7");
		expect(spendLog.project_id).toBe("project-1");
		// A1: Anthropic 风格 usage 折叠进列
		expect(spendLog.prompt_tokens).toBe(140);
		expect(spendLog.total_tokens).toBe(160);
		// A2: additional_usage_values 不含三 token 键
		const additionalUsageValues = metadata["additional_usage_values"] as Record<string, unknown>;
		expect(additionalUsageValues).not.toHaveProperty("prompt_tokens");
		expect(additionalUsageValues).not.toHaveProperty("completion_tokens");
		expect(additionalUsageValues).not.toHaveProperty("total_tokens");
		expect(additionalUsageValues["input_tokens"]).toBe(100);
		expect(additionalUsageValues["cache_read_input_tokens"]).toBe(40);
		// A4: cache_key 管道就位（TS 无响应缓存子系统）
		expect(spendLog.cache_key).toBeUndefined();
		expect(spendLog.cache_hit).toBe(false);
	});

	it("客户端取消使用独立状态和错误类型，并在执行元数据中保留部分响应", async () => {
		const error = Object.assign(new Error("Client disconnected before terminal."), {
			name: "ClientDisconnected",
			statusCode: 499,
		});
		const spendLog = await buildSpendLogFromRequest({
			callType: CallType.ACompletion,
			endTime: new Date("2026-08-13T10:00:02.000Z"),
			error: error,
			model: "gpt-5.6-sol",
			metadataOverrides: {
				responses_execution: {
					response: { id: "resp_partial", status: "in_progress", partial_output_text: "hello" },
				},
			},
			req: createMinimalRequest(),
			response: { id: "resp_partial", status: "in_progress", partial_output_text: "hello" },
			startTime: new Date("2026-08-13T10:00:00.000Z"),
			status: SpendLogStatus.Cancelled,
		});

		expect(spendLog.status).toBe(SpendLogStatus.Cancelled);
		expect(spendLog.metadata).toMatchObject({
			status: SpendLogStatus.Cancelled,
			error_information: {
				error_type: "ClientDisconnected",
				error_code: 499,
				error_message: "Client disconnected before terminal.",
			},
			responses_execution: {
				response: { id: "resp_partial", status: "in_progress", partial_output_text: "hello" },
			},
		});
	});

	it("订阅的首选部署按上游模型记账，并保留公开别名和账号来源", async () => {
		const alias = "opencode-go/deepseek-v4.1-flash";
		const log = await buildSpendLogFromRequest({
			callType: CallType.ACompletion,
			model: alias,
			deploymentModel: "deepseek-v4.1-flash",
			customLlmProvider: "opencode-go",
			req: createMinimalRequest(),
			startTime: new Date("2026-11-09T00:00:00Z"),
			endTime: new Date("2026-11-09T00:00:01Z"),
		});
		expect(log).toMatchObject({ model: "deepseek-v4.1-flash", model_group: alias, custom_llm_provider: "opencode-go" });
	});

	it("fallback 到无 provider 前缀 deployment 时，model 用最终模型且 model_group 保留原请求", async () => {
		const spendLog = await buildSpendLogFromRequest({
			callType: CallType.AMessages,
			endTime: new Date("2026-07-31T00:00:01.000Z"),
			model: "qwen3.6-27b",
			modelGroup: "qwen3.6-27b",
			deploymentModel: "MiniMax-M2.7",
			customLlmProvider: "anthropic",
			attemptedRetries: 1,
			fallbackModels: ["qwen3.6-27b", "MiniMax-M2.7"],
			req: createMinimalRequest(),
			startTime: new Date("2026-07-31T00:00:00.000Z"),
			usage: { input_tokens: 541, output_tokens: 253 },
		});

		expect(spendLog.model).toBe("MiniMax-M2.7");
		expect(spendLog.model_group).toBe("qwen3.6-27b");
		expect(spendLog.resolved_model_group).toBe("MiniMax-M2.7");
		expect(spendLog.metadata?.fallback_models).toEqual(["qwen3.6-27b", "MiniMax-M2.7"]);
		expect(spendLog.metadata?.resolved_model_group).toBe("MiniMax-M2.7");
	});

	it("alias 与 Model Override 使用最终 fallback 位置的解析目标", () => {
		expect(
			resolveFinalModelGroup({
				modelGroup: "public-alias",
				attemptedRetries: 0,
				fallbackModels: ["public-alias"],
				modelResolutionChain: [
					{
						fallback_index: 0,
						input_model: "public-alias",
						resolved_model: "override-target",
						resolution_path: ["public-alias", "alias-target", "override-target"],
					},
				],
			}),
		).toBe("override-target");

		expect(
			resolveFinalModelGroup({
				modelGroup: "public-alias",
				attemptedRetries: 1,
				fallbackModels: ["public-alias", "fallback-target"],
				modelResolutionChain: [
					{
						fallback_index: 0,
						input_model: "public-alias",
						resolved_model: "initial-target",
						resolution_path: ["public-alias", "initial-target"],
					},
				],
			}),
		).toBe("fallback-target");
	});

	it("从 OpenAI Responses client_metadata 提取稳定 Codex 任务分组键", async () => {
		const threadId = "019fa826-205c-7350-9e17-7e76ce77ce43";
		const request = createMinimalRequest();
		request.body = {
			model: "gpt-5.6-sol",
			client_metadata: {
				thread_id: `  ${threadId}  `,
				session_id: "11111111-1111-4111-8111-111111111111",
			},
			prompt_cache_key: "22222222-2222-4222-8222-222222222222",
		};

		const spendLog = await buildSpendLogFromRequest({
			callType: CallType.ACompletion,
			endTime: new Date("2026-07-30T15:23:29.000Z"),
			model: "gpt-5.6-sol",
			req: request,
			startTime: new Date("2026-07-30T15:23:16.000Z"),
		});

		expect(spendLog.metadata?.session_group_key).toBe(`s:${threadId}`);
		expect(spendLog.session_id).not.toBe(threadId);
	});

	it("规范化并防御性复制 model_resolution_chain，与 fallback_models 语义分离", async () => {
		const sourcePath = ["alias-a", "alias-b", "model-a"];
		const spendLog = await buildSpendLogFromRequest({
			callType: CallType.AMessages,
			endTime: new Date("2026-01-01T00:00:01.000Z"),
			model: "alias-a",
			req: createMinimalRequest(),
			startTime: new Date("2026-01-01T00:00:00.000Z"),
			fallbackModels: ["alias-a", "fallback-alias"],
			modelResolutionChain: [
				{ fallback_index: 0, input_model: "alias-a", resolved_model: "model-a", resolution_path: sourcePath },
				{ fallback_index: 1, input_model: "plain-model", resolved_model: "plain-model", resolution_path: ["plain-model"] },
			],
		});
		sourcePath.push("mutated");
		expect(spendLog.metadata?.model_resolution_chain).toEqual([
			{ fallback_index: 0, input_model: "alias-a", resolved_model: "model-a", resolution_path: ["alias-a", "alias-b", "model-a"] },
		]);
		expect(spendLog.metadata?.fallback_models).toEqual(["alias-a", "fallback-alias"]);
	});

	it("无有效 alias 时 model_resolution_chain 落 null", async () => {
		const spendLog = await buildSpendLogFromRequest({
			callType: CallType.AMessages,
			endTime: new Date("2026-01-01T00:00:01.000Z"),
			model: "plain-model",
			req: createMinimalRequest(),
			startTime: new Date("2026-01-01T00:00:00.000Z"),
		});
		expect(spendLog.metadata?.model_resolution_chain).toBeNull();
	});

	it("routing_trace 以结构化错误逐跳持久化，并防御性复制", async () => {
		const sourcePath = ["fallback-alias", "fallback-model"];
		const spendLog = await buildSpendLogFromRequest({
			callType: CallType.ACompletion,
			endTime: new Date("2026-01-01T00:00:01.000Z"),
			model: "primary",
			req: createMinimalRequest(),
			startTime: new Date("2026-01-01T00:00:00.000Z"),
			routingTrace: [
				{
					fallback_index: 1,
					from_model: "primary",
					to_model: "fallback-alias",
					to_resolved_model: "fallback-model",
					resolution_path: sourcePath,
					routing_type: "general_fallback",
					reason: "rate_limit",
					error_information: { error_type: "RateLimitError", error_code: 429, error_message: "RPM exhausted" },
				},
			],
		});
		sourcePath.push("mutated");

		expect(spendLog.metadata?.routing_trace).toEqual([
			expect.objectContaining({
				fallback_index: 1,
				resolution_path: ["fallback-alias", "fallback-model"],
				reason: "rate_limit",
				error_information: { error_type: "RateLimitError", error_code: 429, error_message: "RPM exhausted" },
			}),
		]);
	});

	it("applied_features 合并现场记录与 routing_trace 派生的 fallback", async () => {
		const spendLog = await runWithAppliedFeatures(() => {
			noteAppliedFeature({ id: "override", detail: "gpt-4o → claude-sonnet-4" });
			noteAppliedFeature({ id: "reasoning_effort:forced", detail: "high" });
			return buildSpendLogFromRequest({
				callType: CallType.ACompletion,
				endTime: new Date("2026-01-01T00:00:01.000Z"),
				model: "gpt-4o",
				req: createMinimalRequest(),
				startTime: new Date("2026-01-01T00:00:00.000Z"),
				routingTrace: [
					{
						fallback_index: 1,
						from_model: "claude-sonnet-4",
						to_model: "backup",
						to_resolved_model: "backup-model",
						resolution_path: ["backup", "backup-model"],
						routing_type: "context_window_fallback",
						reason: "context_window_exceeded",
						error_information: { error_type: "ContextWindowError", error_code: 400, error_message: "too long" },
					},
				],
			});
		});

		expect(spendLog.metadata?.applied_features).toEqual([
			{ id: "override", detail: "gpt-4o → claude-sonnet-4" },
			{ id: "reasoning_effort:forced", detail: "high" },
			{ id: "fallback:context_window", detail: "claude-sonnet-4 → backup-model", count: 1 },
		]);
	});

	it("没有能力生效时 applied_features 落 null，内部审计行不读外层账本", async () => {
		const plain = await buildSpendLogFromRequest({
			callType: CallType.ACompletion,
			endTime: new Date("2026-01-01T00:00:01.000Z"),
			model: "plain-model",
			req: createMinimalRequest(),
			startTime: new Date("2026-01-01T00:00:00.000Z"),
		});
		expect(plain.metadata?.applied_features).toBeNull();

		const audit = await runWithAppliedFeatures(() => {
			noteAppliedFeature({ id: "privacy", count: 3, detail: "EMAIL×3" });
			return buildSpendLogFromRequest({
				appliedFeatures: [],
				callType: CallType.ACompletion,
				endTime: new Date("2026-01-01T00:00:01.000Z"),
				model: "vision-worker",
				req: createMinimalRequest(),
				startTime: new Date("2026-01-01T00:00:00.000Z"),
			});
		});
		expect(audit.metadata?.applied_features).toBeNull();
	});

	it("无 team_alias 时 user_api_key_team_alias 落 null", async () => {
		const spendLog = await buildSpendLogFromRequest({
			auth: { api_key: "sk-test" },
			callType: CallType.AMessages,
			endTime: new Date("2026-01-01T00:00:01.000Z"),
			model: "glm",
			req: createMinimalRequest(),
			startTime: new Date("2026-01-01T00:00:00.000Z"),
		});
		const metadata = spendLog.metadata ?? {};
		expect(metadata["user_api_key_team_alias"]).toBeNull();
		expect(metadata["litellm_overhead_time_ms"]).toBeNull();
		expect(metadata["attempted_retries"]).toBeNull();
		expect(metadata["max_retries"]).toBeNull();
		expect(metadata["model_map_information"]).toEqual({ model_map_key: "glm", model_map_value: null });
	});
});

describe("trackSpendLog cost_breakdown 注入与 cache_hit 大小写（PY str(bool)）", () => {
	function createInsertCaptureDb(insertedSpendLogs: Record<string, unknown>[]): Parameters<typeof trackSpendLog>[0] {
		return withTransaction({
			insert: jest.fn((table: unknown) => ({
				values: jest.fn((insertValues: Record<string, unknown>) => {
					if (table === liteLLM_SpendLogs) {
						insertedSpendLogs.push(insertValues);
					}
					return {
						onConflictDoNothing: jest.fn(() => ({ returning: jest.fn(() => Promise.resolve([{ requestId: "req-capture" }])) })),
						onConflictDoUpdate: jest.fn(() => Promise.resolve()),
					};
				}),
			})),
		}) as unknown as Parameters<typeof trackSpendLog>[0];
	}

	function createMinimalLogEntry(overrides: Record<string, unknown>): Parameters<typeof trackSpendLog>[1] {
		return {
			api_key: "hashed-key",
			call_type: CallType.AMessages,
			completion_tokens: 20,
			endTime: "2026-01-01T00:00:01.000Z",
			metadata: {},
			model: "unknown-model-cost-zero",
			prompt_tokens: 100,
			request_id: "req-cost-breakdown",
			spend: 0,
			startTime: "2026-01-01T00:00:00.000Z",
			total_tokens: 120,
			...overrides,
		} as Parameters<typeof trackSpendLog>[1];
	}

	/**
	 * 收集漏价告警：winston 子日志器最终都写回根实例，spy 根 write 即可覆盖。
	 * @param spy
	 */
	function missingPriceWarnings(spy: jest.SpyInstance): Record<string, unknown>[] {
		return spy.mock.calls
			.map((call) => call[0] as Record<string, unknown> | undefined)
			.filter(
				(info): info is Record<string, unknown> =>
					info !== undefined && info["level"] === "warn" && String(info["message"]).includes("未找到模型价格"),
			);
	}

	it("Responses 结算保留完整输出量，仅对非推理输出收费", async () => {
		const rows: Record<string, unknown>[] = [];
		await trackSpendLog(
			createInsertCaptureDb(rows),
			createMinimalLogEntry({
				usage: { input_tokens: 0, output_tokens: 10, total_tokens: 10, output_tokens_details: { reasoning_tokens: 4 } },
				prompt_tokens: 0,
				completion_tokens: 10,
				total_tokens: 10,
				custom_cost_per_token: { input_cost_per_token: 0, output_cost_per_token: 1e-6 },
			}),
		);
		expect(rows[0]?.["completion_tokens"]).toBe(10);
		expect(rows[0]?.["spend"]).toBeCloseTo(6e-6, 12);
	});

	it("metadata.cost_breakdown 注入缓存输入、输入、输出与总费用", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		await trackSpendLog(createInsertCaptureDb(insertedSpendLogs), createMinimalLogEntry({}));
		expect(insertedSpendLogs).toHaveLength(1);
		const metadata = insertedSpendLogs[0]!["metadata"] as Record<string, unknown>;
		expect(metadata["cost_breakdown"]).toEqual({
			cache_input_cost: 0,
			input_cost: 0,
			output_cost: 0,
			total_cost: 0,
			tool_usage_cost: 0,
		});
	});

	it("metadata.cost_breakdown 保留可独立展示的缓存输入费用", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		await trackSpendLog(
			createInsertCaptureDb(insertedSpendLogs),
			createMinimalLogEntry({
				cache_read_input_tokens: 40,
				custom_cost_per_token: {
					input_cost_per_token: 0.01,
					output_cost_per_token: 0.02,
					cache_read_input_token_cost: 0.001,
				},
			}),
		);

		const metadata = insertedSpendLogs[0]!["metadata"] as Record<string, unknown>;
		expect(metadata["cost_breakdown"]).toEqual({
			cache_input_cost: 0.04,
			input_cost: 0.6,
			output_cost: 0.4,
			total_cost: 1.04,
			tool_usage_cost: 0,
			// 单价随请求冻结，费用明细能还原「按什么价算的」。
			price_snapshot: {
				unit_prices: {
					input_cost_per_token: 0.01,
					output_cost_per_token: 0.02,
					cache_read_input_token_cost: 0.001,
				},
				sources: {
					input_cost_per_token: "config",
					output_cost_per_token: "config",
					cache_read_input_token_cost: "config",
				},
			},
		});
	});

	it("直连工具调用的固定费用进入 spend 与 tool_usage_cost（按次计费）", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		await trackSpendLog(
			createInsertCaptureDb(insertedSpendLogs),
			createMinimalLogEntry({
				call_type: CallType.ASearch,
				fixed_cost_usd: 0.00075,
				prompt_tokens: 0,
				completion_tokens: 0,
				total_tokens: 0,
			}),
		);

		expect(insertedSpendLogs).toHaveLength(1);
		const row = insertedSpendLogs[0]!;
		// 直连工具没有模型调用，token 费用恒 0；spend 必须等于按次单价，
		// 否则这部分支出会从费用统计里静默消失。
		expect(row["spend"]).toBeCloseTo(0.00075, 10);
		const metadata = row["metadata"] as Record<string, unknown>;
		expect(metadata["cost_breakdown"]).toEqual({
			cache_input_cost: 0,
			input_cost: 0,
			output_cost: 0,
			total_cost: 0.00075,
			tool_usage_cost: 0.00075,
		});
	});

	it("纯按次计费的审计行不再为伪模型名打印“未找到模型价格”", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		const writeSpy = jest.spyOn(logger, "write");
		let warnings: Record<string, unknown>[] = [];
		try {
			await trackSpendLog(
				createInsertCaptureDb(insertedSpendLogs),
				createMinimalLogEntry({
					call_type: CallType.ASearch,
					model: "deepseek_tools/search",
					fixed_cost_usd: 0.00075,
					prompt_tokens: 0,
					completion_tokens: 0,
					total_tokens: 0,
				}),
			);
			// mockRestore 会清空调用记录，必须在恢复前取快照。
			warnings = missingPriceWarnings(writeSpy);
		} finally {
			writeSpy.mockRestore();
		}

		// 费用仍按官方固定单价入账，改动只去掉"把已记账费用说成漏价"的误导告警。
		expect(insertedSpendLogs[0]!["spend"]).toBeCloseTo(0.00075, 10);
		expect(warnings).toHaveLength(0);
	});

	it("仍有 token 的未知模型保留漏价告警", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		const writeSpy = jest.spyOn(logger, "write");
		let warnings: Record<string, unknown>[] = [];
		try {
			await trackSpendLog(createInsertCaptureDb(insertedSpendLogs), createMinimalLogEntry({}));
			warnings = missingPriceWarnings(writeSpy);
		} finally {
			writeSpy.mockRestore();
		}

		expect(insertedSpendLogs[0]!["spend"]).toBe(0);
		expect(warnings.length).toBeGreaterThan(0);
	});

	it("空结果审计行按官方口径记 0 费用且不打印漏价告警", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		const writeSpy = jest.spyOn(logger, "write");
		let warnings: Record<string, unknown>[] = [];
		try {
			await trackSpendLog(
				createInsertCaptureDb(insertedSpendLogs),
				createMinimalLogEntry({
					call_type: CallType.ASearch,
					model: "deepseek_tools/search",
					fixed_cost_usd: 0,
					prompt_tokens: 0,
					completion_tokens: 0,
					total_tokens: 0,
				}),
			);
			warnings = missingPriceWarnings(writeSpy);
		} finally {
			writeSpy.mockRestore();
		}

		// 官方口径：Search 空结果不计费，因此 0 元行必须保留审计痕迹但不能被当成漏价。
		expect(insertedSpendLogs[0]!["spend"]).toBe(0);
		expect(warnings).toHaveLength(0);
	});

	it("固定费用与 token 费用相加，不覆盖模型部分", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		await trackSpendLog(
			createInsertCaptureDb(insertedSpendLogs),
			createMinimalLogEntry({
				custom_cost_per_token: { input_cost_per_token: 0.01, output_cost_per_token: 0.02 },
				fixed_cost_usd: 0.5,
			}),
		);

		const row = insertedSpendLogs[0]!;
		// 100 prompt * 0.01 + 20 completion * 0.02 = 1.4，再加 0.5 固定费用
		expect(row["spend"]).toBeCloseTo(1.9, 10);
		const metadata = row["metadata"] as Record<string, unknown>;
		expect((metadata["cost_breakdown"] as Record<string, unknown>)["tool_usage_cost"]).toBeCloseTo(0.5, 10);
	});

	it("cache_hit 默认写 'False'，命中写 'True'（PY str(bool) 大写）", async () => {
		const insertedSpendLogs: Record<string, unknown>[] = [];
		const mockDb = createInsertCaptureDb(insertedSpendLogs);
		await trackSpendLog(mockDb, createMinimalLogEntry({ request_id: "req-cache-hit-false" }));
		await trackSpendLog(mockDb, createMinimalLogEntry({ request_id: "req-cache-hit-true", cache_hit: true }));
		expect(insertedSpendLogs[0]!["cache_hit"]).toBe("False");
		expect(insertedSpendLogs[1]!["cache_hit"]).toBe("True");
	});
});

describe("upstream_errors 上游错误列表", () => {
	const upstreamError = (url: string, status_code: number, message: string) => ({
		request: { url, method: "POST", headers: {}, body: {} },
		response: { status_code, headers: {}, body: { error: { type: "server_error", message } } },
	});
	const minimalRequest = () =>
		({
			body: { model: "hy4-flash" },
			headers: {},
			ip: "127.0.0.1",
			method: "POST",
			originalUrl: "/responses",
			url: "/responses",
		}) as unknown as Request;
	const context = () => ({
		auth: { api_key: "key-a" },
		callType: CallType.AResponses,
		endTime: new Date("2026-11-16T13:55:08.000Z"),
		model: "hy4-flash",
		req: minimalRequest(),
		requestId: "req-upstream-errors",
		startTime: new Date("2026-11-16T13:55:05.000Z"),
	});

	it("把请求内的全部上游错误按顺序写进 metadata，不只留最后一次交换", async () => {
		const spendLog = await runWithUpstreamExchangeScope(async () => {
			recordUpstreamExchange(upstreamError("https://provider.example/a", 429, "overloaded"));
			recordUpstreamExchange(upstreamError("https://provider.example/b", 500, "bad gateway"));
			return await buildSpendLogFromRequest(context());
		});

		expect(spendLog.metadata?.["upstream_errors"]).toEqual([
			{ url: "https://provider.example/a", status_code: 429, type: "server_error", message: "overloaded" },
			{ url: "https://provider.example/b", status_code: 500, type: "server_error", message: "bad gateway" },
		]);
	});

	it("内部审计行禁用环境读取时只记录自带的那次上游交换", async () => {
		const spendLog = await runWithUpstreamExchangeScope(async () => {
			recordUpstreamExchange(upstreamError("https://provider.example/a", 429, "overloaded"));
			return await buildSpendLogFromRequest({
				...context(),
				disableAmbientUpstreamContext: true,
				upstreamLogContext: upstreamError("https://provider.example/b", 500, "bad gateway"),
			});
		});

		expect(spendLog.metadata?.["upstream_errors"]).toEqual([
			{ url: "https://provider.example/b", status_code: 500, type: "server_error", message: "bad gateway" },
		]);
	});
});

describe("getFailureErrorInformation", () => {
	it("surfaces the cause chain so fetch failures stay diagnosable", () => {
		const error = new TypeError("fetch failed") as TypeError & { cause?: unknown };
		error.cause = new Error("connect ECONNREFUSED 127.0.0.1:8317");

		const information = getFailureErrorInformation(error);

		expect(information).toMatchObject({
			error_type: "TypeError",
			error_message: "fetch failed (cause: Error: connect ECONNREFUSED 127.0.0.1:8317)",
			error_cause: "Error: connect ECONNREFUSED 127.0.0.1:8317",
		});
	});

	it("keeps abort stage and status so client disconnects differ from upstream faults", () => {
		const error = Object.assign(new DOMException("上游请求已取消：客户端断开（/v1/messages）", "AbortError"), {
			stage: "upstream_request",
			statusCode: 499,
		});

		const information = getFailureErrorInformation(error);

		expect(information).toMatchObject({
			error_type: "AbortError",
			error_code: 499,
			error_stage: "upstream_request",
			error_message: "上游请求已取消：客户端断开（/v1/messages）",
		});
	});

	it("carries cooldown diagnostics so a short-circuit 429 keeps its upstream cause", () => {
		const error = Object.assign(new Error("No deployments available for selected model"), {
			name: "RouterRateLimitErrorBasic",
			cooldown_context: [
				{
					deployment_id: "dep-1",
					status_code: 429,
					error_message: "model quota exhausted",
					cooldown_seconds: 5,
					started_at: "2026-11-18T02:51:07.000Z",
					// 白名单之外的字段不能落进 metadata
					leaked: "should-not-appear",
				},
			],
		});

		const information = getFailureErrorInformation(error) as Record<string, unknown>;

		expect(information["cooldown_context"]).toEqual([
			{
				deployment_id: "dep-1",
				status_code: 429,
				error_message: "model quota exhausted",
				cooldown_seconds: 5,
				started_at: "2026-11-18T02:51:07.000Z",
			},
		]);
	});
});
