import { normalizeUsageTokens } from "../core/utils/usage";
import { invalidateAuthCacheForSpendSubjects } from "../auth/AuthRepositoryCache";
import { resolveModelFamily } from "../shared/ModelFamily";
import { isSubscriptionProvider } from "../subscriptions/SubscriptionProviders";
import { performance } from "node:perf_hooks";
import { llmTokensTotal, spendWriteDuration, spendWriteFailuresTotal } from "../observability/MetricCatalog";
import { currentRequestTrace } from "../observability/RequestTrace";
import { projectSpendMetadata, validateSpendMetadataFields } from "./SpendMetadataFields";
/**
 * 花费追踪器
 *
 * 记录每次 API 调用的费用：
 * 1. 插入 LiteLLM_SpendLogs 表
 * 2. 更新 DailySpend 相关表（User/Team/Organization/Tag/Agent）
 * 3. 在响应中注入 x-litellm-response-cost 头
 */

import { createHash, randomUUID } from "node:crypto";
import type { Request } from "express";
import { get_encoding } from "tiktoken";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type * as schema from "../db/schema";
import {
	ACTIVE_REQUEST_BLOCK_BUDGET_BYTES,
	type SpendLogBlockRecord,
	collectSpendLogBlocks,
	encodeActiveRequestPayload,
	prepareSpendLogProxyForStorage,
	rememberSpendLogBlocks,
	selectMissingSpendLogBlocks,
	redactSpendLogHeaders,
	shouldDeduplicateSpendLogBlocks,
	stripSpendLogInternalBodyFields,
	spendLogBlockBytes,
	writeSpendLogBlocks,
} from "./SpendLogBlocks";
import { activeRequestRepositoryFor } from "../repositories/ActiveRequestRepository";
import { dailySpendRepositoryFor } from "../repositories/DailySpendRepository";
import type { DailySpendEntry } from "../repositories/DailySpendRepository";
import { spendLogRepositoryFor } from "../repositories/SpendLogRepository";
import type { SpendLogInsertValues } from "../repositories/SpendLogRepository";
import { parseReservationScopeKey, reservationScopeKey, spendReservationRepositoryFor } from "../repositories/SpendReservationRepository";
import { spendSettlementRepositoryFor } from "../repositories/SpendSettlementRepository";
import { upstreamKeyAccountRepositoryFor } from "../repositories/UpstreamKeyAccountRepository";
import { ApiError } from "../core/api/ApiError";
import { mapToApiError } from "../core/api/ErrorResponseMapper";
import { dbConfigProvider } from "../core/config/DbConfigProvider";
import type {
	SpendLog,
	SpendLogBuildContext,
	SpendLogsMetadata,
	SpendLogTrackResult,
	SpendReservationInput,
	SpendReservationResult,
	SpendReservationScope,
} from "../types/spend";
import { CallType, SpendLogStatus } from "../types/spend";
import {
	describeUpstreamError,
	getRecordedUpstreamErrors,
	getRecordedUpstreamExchange,
	getRecordedUpstreamIdentity,
} from "../router/UpstreamExchange";
import type { UpstreamIdentity } from "../router/UpstreamKeyIdentity";
import type { ModelResponse, ModelResponseStream, Usage } from "../types/openai";
import { costPerToken, resolvePeakMultiplier } from "../cost/CostCalculator";
import { buildPriceSnapshot, chargedUnitPrices } from "./PriceSnapshot";
import { adjustCost, costTrackingConfigService, resolveCostProvider } from "../cost/CostTrackingConfig";
import { createModuleLogger } from "../core/utils/logger";
import { hashApiKey } from "../core/utils/crypto";
import { getConfig } from "../core/config";
import type { UserAPIKeyAuth } from "../types/auth";
import type { CustomCostPerToken, PeakPricingConfig } from "../cost/CostCalculator";
import { normalizeRoutingTrace } from "../router/ModelResolutionTrace";
import { mergeAppliedFeatures, snapshotAppliedFeatures } from "../router/AppliedFeatures";
import { resolveRequestSessionGroupKey } from "./sessionIdentity";
import { publishSpendLogChange } from "./spendLogChangeFeed";

/** 记账耗时超过该值即认为「响应后的尾巴」偏长（毫秒）。 */
const SLOW_SPEND_WRITE_MS = 1_500;

const logger = createModuleLogger("SpendTracker");

// ========== Master Key 保护 ==========

/**
 * GAP: PY `disable_adding_master_key_hash_to_db` — 进程级配置。
 * 持有 master key（明文）+ disable flag；写入 SpendLogs.api_key 前会检查：
 *   - 如果请求 api_key 等于 master key 明文 → 默认转写哈希；
 *     当 disable=true 时跳过写入（返回 null）。
 *   - 普通 api_key 不受影响（继续写入原值——通常调用方已传入哈希形式）。
 *
 * 用法：服务启动时调用 `configureMasterKeyProtection(masterKey, disable)`。
 */
let _masterKeyPlaintext: string | undefined;
let _disableAddingMasterKeyHashToDb = false;

/**
 * 配置 master key 保护策略。仅在服务启动时调用一次。
 * @param masterKey - master key 明文（可选；未配置时不做特殊处理）
 * @param disableAddingHash - 是否禁止把 master key 哈希写入 DB
 */
export function configureMasterKeyProtection(masterKey: string | undefined, disableAddingHash: boolean): void {
	_masterKeyPlaintext = masterKey;
	_disableAddingMasterKeyHashToDb = disableAddingHash;
}

/**
 * GAP 9: PY `disable_adding_master_key_hash_to_db=True` 时把 api_key 改为
 * `"litellm_proxy_master_key"` 别名而非 null（spend_tracking_utils.py:55-69），
 * 这样下游 SQL 查询（如 SELECT * WHERE api_key='litellm_proxy_master_key'）
 * 仍能识别 master key 行；之前 TS 用 null 写入 "" 会让 SQL 行为不一致。
 */
const MASTER_KEY_ALIAS = "litellm_proxy_master_key";

/**
 * 根据保护策略转换 api_key 字段值用于 DB 写入。
 * @param rawApiKey - SpendLog.api_key 原始值
 * @returns 应写入 DB 的值：原值 / 哈希 / master key 别名（"litellm_proxy_master_key"）
 */
function _protectApiKeyForDb(rawApiKey: string): string {
	let configMasterKey: string | undefined;
	let configDisableAddingMasterKeyHashToDb = false;
	try {
		const config = getConfig();
		configMasterKey = config.generalSettings.master_key;
		configDisableAddingMasterKeyHashToDb = config.generalSettings.disable_adding_master_key_hash_to_db === true;
	} catch {
		configMasterKey = process.env.LITELLM_MASTER_KEY;
	}
	const masterKeyPlaintext = _masterKeyPlaintext ?? configMasterKey;
	const disableAddingMasterKeyHashToDb = _disableAddingMasterKeyHashToDb || configDisableAddingMasterKeyHashToDb;
	if (masterKeyPlaintext && rawApiKey === masterKeyPlaintext) {
		if (disableAddingMasterKeyHashToDb) {
			// GAP 9: PY 用 `MASTER_KEY_ALIAS` 字符串别名（"litellm_proxy_master_key"）
			// 代替 null，让下游 SQL 查询行为一致（spend_tracking_utils.py:55-69）。
			return MASTER_KEY_ALIAS;
		}
		// 默认写入哈希而非明文（避免明文 master key 入库）
		return hashApiKey(rawApiKey);
	}
	if (rawApiKey.startsWith("sk-")) {
		return hashApiKey(rawApiKey);
	}
	return rawApiKey;
}

// ========== 辅助函数 ==========

/**
 * 从 SpendLog 的代理请求 URL 提取不含查询参数的端点。
 * @param log
 */
function getDailySpendEndpoint(log: SpendLog): string | null {
	const requestUrl = log.proxy_server_request?.["url"];
	if (typeof requestUrl !== "string" || requestUrl.length === 0) {
		return null;
	}
	return requestUrl.split("?", 1)[0] ?? null;
}

/**
 * 尝试从 model 字段中提取 provider 前缀
 * 如 "deepseek/deepseek-v4-flash/xxx" → "deepseek"
 * @param model
 */
function extractProvider(model: string): string {
	const parts = model.split("/");
	if (parts.length >= 2) {
		return parts[0]!;
	}
	return "";
}

/**
 * 解析 SpendLog 最终实际执行的公共模型组。
 *
 * 日汇总和原始 SpendLogs 必须使用同一套解析顺序，否则 Usage 在本地时区路径
 * 与 UTC 路径之间会出现模型组不一致。`model_group` 仍是客户端原始请求值。
 * @param log - 花费日志条目
 */
function resolveSpendLogModelGroup(log: SpendLog): string | null {
	const model = log.model || "";
	return (
		log.resolved_model_group ??
		resolveFinalModelGroup({
			modelGroup: log.model_group ?? model,
			attemptedRetries: log.metadata?.["attempted_retries"],
			fallbackModels: log.metadata?.["fallback_models"],
			modelResolutionChain: log.metadata?.["model_resolution_chain"],
			resolvedModelGroup: log.metadata?.["resolved_model_group"],
		}) ??
		null
	);
}

/** 结算事务句柄：日汇总与主体累计都必须在这个事务里完成。 */
type SpendLedgerTransaction = Parameters<Parameters<NodePgDatabase<typeof schema>["transaction"]>[0]>[0];

/**
 * 从落库的 proxy 负载里取实际上游模型，而不是客户端请求名。
 *
 * `SpendLogs.model` 在 alias 指向同名部署、或供应商在发请求前改写 model 时仍可能保留
 * 请求别名；上游请求体里的 model 是发出时的事实快照，日汇总与 Usage 的模型维度都用它。
 * 没有记录上游正文时退回执行模型列。
 * @param proxyServerRequest - 实际写入 SpendLogs 的 proxy 负载（可能已做块编码）
 * @param fallbackModel - 上游正文缺失时的执行模型列
 * @returns 实际上游模型名；都为空时返回空串
 */
function resolveUpstreamModel(proxyServerRequest: unknown, fallbackModel: string): string {
	const upstreamRequest =
		typeof proxyServerRequest === "object" && proxyServerRequest !== null
			? (proxyServerRequest as Record<string, unknown>)["upstream_request"]
			: undefined;
	const upstreamBody =
		typeof upstreamRequest === "object" && upstreamRequest !== null ? (upstreamRequest as Record<string, unknown>)["body"] : undefined;
	const upstreamModel =
		typeof upstreamBody === "object" && upstreamBody !== null ? (upstreamBody as Record<string, unknown>)["model"] : undefined;
	if (typeof upstreamModel === "string" && upstreamModel.trim().length > 0) {
		return upstreamModel.trim();
	}
	return fallbackModel.trim();
}

function resolveDailySpendModel(log: SpendLog): string {
	return resolveUpstreamModel(log.proxy_server_request, log.model || "");
}

/**
 * 构造日汇总写入所需的请求事实。
 *
 * 这里只做「从 SpendLog 取值 + 归一默认值」，维度的表名/键列解析与 upsert SQL 都在
 * DailySpendRepository：调用方不再需要知道某个维度对应哪张表、哪一列是主体。
 * @param log - 花费日志条目
 * @returns 日汇总仓库的入参
 */
function buildDailySpendEntry(log: SpendLog): DailySpendEntry {
	const model = resolveDailySpendModel(log);
	return {
		requestId: log.request_id,
		startTime: log.startTime,
		apiKey: _protectApiKeyForDb(log.api_key),
		model: model,
		modelGroup: resolveSpendLogModelGroup(log),
		customLlmProvider: log.custom_llm_provider ?? extractProvider(model),
		mcpNamespacedToolName: log.mcp_namespaced_tool_name ?? "",
		endpoint: getDailySpendEndpoint(log),
		promptTokens: log.prompt_tokens,
		completionTokens: log.completion_tokens,
		cacheReadInputTokens: log.cache_read_input_tokens ?? 0,
		cacheCreationInputTokens: log.cache_creation_input_tokens ?? 0,
		status: log.status ?? SpendLogStatus.Success,
	};
}

/**
 * 更新一条每日花费汇总记录（upsert），维度解析见 DailySpendRepository。
 * @param tx - 结算事务句柄
 * @param dimension - 维度名
 * @param keyValue - 该维度的主体值；为空表示本次请求不属于该维度
 * @param log - 花费日志条目
 * @param spend - 本次实际费用
 */
async function upsertDailySpend(
	tx: SpendLedgerTransaction,
	dimension: string,
	keyValue: string | null | undefined,
	log: SpendLog,
	spend: number,
): Promise<void> {
	if (keyValue === null || keyValue === undefined) {
		return;
	}
	await dailySpendRepositoryFor(tx as unknown as NodePgDatabase<typeof schema>).upsertIncrement(
		tx,
		dimension,
		keyValue,
		buildDailySpendEntry(log),
		spend,
	);
}

/**
 * 首次 SpendLog 插入后，在同一事务中累计所有主体账务。
 *
 * 主体清单与一条 `WITH` 语句的拼装都在 SpendSettlementRepository：业务侧只描述
 * 「这一笔花费属于谁」，不感知跨表 UPDATE 的语句形态。
 * @param tx - 结算事务句柄
 * @param log - 花费日志条目
 * @param spend - 本次实际费用
 */
async function updateSpendSubjects(tx: SpendLedgerTransaction, log: SpendLog, spend: number): Promise<void> {
	const metadataProjectId = log.metadata?.["user_api_key_project_id"];
	const projectId = log.project_id ?? (typeof metadataProjectId === "string" ? metadataProjectId : undefined);
	await spendSettlementRepositoryFor(tx as unknown as NodePgDatabase<typeof schema>).accumulateSubjectSpend(tx, {
		token: _protectApiKeyForDb(log.api_key),
		spend: spend,
		userId: log.user,
		teamId: log.team_id,
		organizationId: log.organization_id,
		projectId: projectId,
		endUserId: log.end_user_id,
	});
}

/**
 * PostgreSQL text/jsonb 无法存储 NUL；日志副本用可见转义保留其位置。
 *
 * 这是存储编码而不是脱敏：jsonb 里出现 NUL 会让插入直接失败，必须保留。
 * @param value - 待写入数据库的字符串
 */
function sanitizePostgresString(value: string): string {
	return value.replaceAll("\0", "\\u0000");
}

/**
 * 从 metadata 提取冗余过滤列的文本值。
 *
 * 列值与 metadata 中对应字段同一来源，避免表头过滤（读列）与列表展示（读 metadata）
 * 给出不一致的结果；数字型错误码按 `->>` 的文本形态落库。
 * @param value - metadata 里的原始字段值
 */
function filterColumnText(value: unknown): string | null {
	if (typeof value === "string") {
		return value;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return String(value);
	}
	return null;
}

/**
 * 递归清理 SpendLogs JSON 负载。
 *
 * 只做 PostgreSQL 存储必需的处理（NUL 转义），不再截断：脱敏由独立的脱敏子系统
 * 负责，日志侧保留原文才能让 `messages` 与 `proxy_server_request.body.messages`
 * 得到完全相同的块，跨副本的内容寻址去重才成立。
 * @param value - 待写入 SpendLogs 的任意 JSON 值
 */
function sanitizeSpendLogPayloadValue(value: unknown): unknown {
	if (value === null || value === undefined) {
		return value;
	}
	if (typeof value === "string") {
		return sanitizePostgresString(value);
	}
	if (Array.isArray(value)) {
		return value.map((arrayValue) => sanitizeSpendLogPayloadValue(arrayValue));
	}
	if (typeof value === "object") {
		const sourceRecord = value as Record<string, unknown>;
		const sanitizedRecord: Record<string, unknown> = {};
		for (const [fieldName, fieldValue] of Object.entries(sourceRecord)) {
			sanitizedRecord[sanitizePostgresString(fieldName)] = sanitizeSpendLogPayloadValue(fieldValue);
		}
		return sanitizedRecord;
	}
	return value;
}

/**
 * 清理写入 SpendLogs 的请求负载。
 * @param value - 原始值
 */
export function sanitizeSpendLogPayload(value: unknown): unknown {
	return sanitizeSpendLogPayloadValue(value);
}

/**
 * 清理响应负载。日志侧不再截断，图片等长内容原样保留。
 * @param value - 原始值
 */
export function sanitizeSpendLogResponsePayload(value: unknown): unknown {
	return sanitizeSpendLogPayloadValue(value);
}

/**
 * 清理请求消息。与请求体走同一套处理，保证两处内容一致、可命中同一个块。
 * @param value - 原始值
 */
export function sanitizeSpendLogMessagesPayload(value: unknown): unknown {
	return sanitizeSpendLogPayloadValue(value);
}

/**
 * 清理在途日志（ActiveRequests）负载：与最终 SpendLog 同规格。
 * @param value - 待写入 ActiveRequests 的任意 JSON 值
 */
export function sanitizeActiveRequestPayload(value: unknown): unknown {
	return sanitizeSpendLogPayloadValue(value);
}

/**
 * 清理 proxy_server_request.headers。
 *
 * 认证头只保留键名、值替换为占位符：日志详情是 dashboard 的常规读取面，不能让
 * Authorization / x-api-key / cookie 原样进入可查询数据。其他头继续保留供排障。
 * @param headers - Express req.headers
 */
export function sanitizeSpendLogHeaders(headers: Record<string, unknown>): Record<string, unknown> {
	const sanitized: Record<string, unknown> = {};
	for (const [headerName, headerValue] of Object.entries(headers)) {
		sanitized[headerName] = sanitizeSpendLogPayload(headerValue);
	}
	return redactSpendLogHeaders(sanitized) as Record<string, unknown>;
}

/**
 * Python 默认关闭 prompt/response/body 存储，仅显式配置或环境变量开启。
 * 配置优先级（对齐 PY spend_tracking_utils._should_store_prompts_and_responses_in_spend_logs）：
 * DB general_settings（LiteLLM_Config 表，WebUI 设置项）> yaml general_settings > env。
 */
export async function shouldStorePromptsAndResponsesInSpendLogs(): Promise<boolean> {
	if (process.env.STORE_PROMPTS_IN_SPEND_LOGS === "true") {
		return true;
	}
	try {
		const dbGeneral = await dbConfigProvider.getParam("general_settings");
		if ("store_prompts_in_spend_logs" in dbGeneral) {
			return dbGeneral["store_prompts_in_spend_logs"] === true || dbGeneral["store_prompts_in_spend_logs"] === "true";
		}
		return getConfig().generalSettings.store_prompts_in_spend_logs === true;
	} catch {
		return false;
	}
}

/**
 * Provider 上游请求/响应详情独立于下游 prompt/response 存储开关。
 * DB general_settings（WebUI 设置项）> yaml general_settings > env。
 */
export async function shouldStoreUpstreamLogsInSpendLogs(): Promise<boolean> {
	if (process.env.STORE_UPSTREAM_LOGS_IN_SPEND_LOGS === "true") {
		return true;
	}
	try {
		const dbGeneral = await dbConfigProvider.getParam("general_settings");
		if ("store_upstream_logs_in_spend_logs" in dbGeneral) {
			return dbGeneral["store_upstream_logs_in_spend_logs"] === true || dbGeneral["store_upstream_logs_in_spend_logs"] === "true";
		}
		return getConfig().generalSettings.store_upstream_logs_in_spend_logs === true;
	} catch {
		return false;
	}
}

/**
 * 从请求中提取 requester IP，优先代理转发头。
 * @param req - Express 请求对象
 */
export function getRequesterIpAddress(req: Request): string | undefined {
	const forwardedFor = req.headers["x-forwarded-for"];
	if (typeof forwardedFor === "string" && forwardedFor.length > 0) {
		return forwardedFor.split(",")[0]?.trim();
	}
	const realIp = req.headers["x-real-ip"];
	if (typeof realIp === "string" && realIp.length > 0) {
		return realIp;
	}
	return req.ip ?? req.socket.remoteAddress;
}

/**
 * 失败日志写入 metadata.error_information 的稳定形状。
 * @param error - 捕获到的请求错误
 */
export function getFailureErrorInformation(error: unknown): Record<string, unknown> {
	const errorLike = toErrorLike(error);
	if (errorLike === undefined) {
		return {
			error_message: String(error),
			error_type: "Error",
		};
	}
	const statusCode = errorLike.statusCode ?? errorLike.status;
	const code = typeof errorLike.code === "number" || typeof errorLike.code === "string" ? errorLike.code : undefined;
	// fetch/undici 的真实原因常在 cause 里（如 "fetch failed" → "connect ECONNREFUSED"），
	// 只落 error.message 会让日志无法定位，故展开 cause 链并单独保留字段。
	const cause = describeErrorCause(errorLike.cause);
	const cooldownContext = projectCooldownContext(errorLike.cooldown_context);
	return {
		error_message: cause === undefined ? errorLike.message : `${errorLike.message} (cause: ${cause})`,
		error_type: errorLike.name,
		error_code: typeof statusCode === "number" || typeof statusCode === "string" ? statusCode : code,
		...(cause === undefined ? {} : { error_cause: cause }),
		// error_stage 缺省补 "proxy"：只有上游请求中止这类路径才会显式打 stage，
		// 其余失败若留空，就无法把"客户端取消 / 上游连接中断 / 流解析失败"区分开
		// （生产曾累计 4,530 条 abort 全部无 stage）。
		error_stage: typeof errorLike.stage === "string" ? errorLike.stage : "proxy",
		// 冷却短路没有上游尝试，真正原因在冷却条目里；随失败日志带出交给 Logs 详情展示。
		...(cooldownContext.length === 0 ? {} : { cooldown_context: cooldownContext }),
	};
}

/** 冷却诊断条目在日志里的稳定形状（与 RouterErrors.CooldownDiagnostic 同构）。 */
export interface CooldownContextEntry {
	/** 冷却中的 deployment 标识 */
	deployment_id: string;
	/** 触发冷却的上游状态码 */
	status_code: number;
	/** 触发冷却的错误原文 */
	error_message: string;
	/** 配置的冷却时长（秒） */
	cooldown_seconds: number;
	/** 冷却开始时间（ISO 8601） */
	started_at: string;
}

/**
 * 只保留冷却诊断的白名单字段，避免任意错误对象把额外内容写进 spend metadata。
 * @param value - 错误对象上的 cooldown_context
 */
function projectCooldownContext(value: unknown): CooldownContextEntry[] {
	if (!Array.isArray(value)) {
		return [];
	}
	const entries: CooldownContextEntry[] = [];
	for (const raw of value) {
		if (typeof raw !== "object" || raw === null) {
			continue;
		}
		const item = raw as Record<string, unknown>;
		if (typeof item["deployment_id"] !== "string" || typeof item["error_message"] !== "string") {
			continue;
		}
		entries.push({
			deployment_id: item["deployment_id"],
			status_code: typeof item["status_code"] === "number" ? item["status_code"] : 0,
			error_message: item["error_message"],
			cooldown_seconds: typeof item["cooldown_seconds"] === "number" ? item["cooldown_seconds"] : 0,
			started_at: typeof item["started_at"] === "string" ? item["started_at"] : "",
		});
	}
	return entries;
}

/** 可写入 failure metadata 的错误形状（Error 与 DOMException 的公共投影）。 */
interface ErrorLike {
	readonly name: string;
	readonly message: string;
	readonly statusCode?: unknown;
	readonly status?: unknown;
	readonly code?: unknown;
	readonly stage?: unknown;
	readonly cause?: unknown;
	/** 冷却短路时随错误携带的诊断（见 RouterErrors.CooldownDiagnostic） */
	readonly cooldown_context?: unknown;
}

/**
 * 归一化任意抛出对象：DOMException 在 Node 中不是 Error 实例，取消类错误
 * 只有按结构读取 name/message 才能保住 error_type 与文案。
 * @param error - 捕获到的错误
 */
function toErrorLike(error: unknown): ErrorLike | undefined {
	if (error instanceof Error) {
		const extra = error as Error & Partial<ErrorLike>;
		return {
			name: error.name,
			message: error.message,
			statusCode: extra.statusCode,
			status: extra.status,
			code: extra.code,
			stage: extra.stage,
			cause: extra.cause,
			cooldown_context: extra.cooldown_context,
		};
	}
	if (typeof error !== "object" || error === null) {
		return undefined;
	}
	const candidate = error as { name?: unknown; message?: unknown } & Partial<ErrorLike>;
	if (typeof candidate.message !== "string") {
		return undefined;
	}
	return {
		name: typeof candidate.name === "string" && candidate.name.length > 0 ? candidate.name : "Error",
		message: candidate.message,
		statusCode: candidate.statusCode,
		status: candidate.status,
		code: candidate.code,
		stage: candidate.stage,
		cause: candidate.cause,
		cooldown_context: candidate.cooldown_context,
	};
}

/**
 * 展开错误 cause 链为单行描述（最多 3 层），避免日志只剩一句笼统错误。
 * @param cause - Error.cause 或任意抛出的原因
 * @param depth - 当前递归深度
 */
function describeErrorCause(cause: unknown, depth = 0): string | undefined {
	if (cause === undefined || cause === null || depth >= 3) {
		return undefined;
	}
	if (cause instanceof Error) {
		const nested = describeErrorCause((cause as { cause?: unknown }).cause, depth + 1);
		const current = `${cause.name}: ${cause.message}`;
		return nested === undefined ? current : `${current} -> ${nested}`;
	}
	if (typeof cause === "string") {
		return cause;
	}
	if (typeof cause === "number" || typeof cause === "boolean" || typeof cause === "bigint") {
		return String(cause);
	}
	return undefined;
}

/**
 * 把捕获到的上游地址与状态码补进失败信息，Logs 页面可直接定位失败的上游。
 * @param failureInformation - 写入 metadata.error_information 的对象
 * @param context - 本次请求捕获的上游上下文
 */
function attachUpstreamFailureContext(
	failureInformation: Record<string, unknown>,
	context: { request: { url: string }; response?: { status_code: number } } | undefined,
): void {
	if (context === undefined) {
		return;
	}
	failureInformation.upstream_url = context.request.url;
	if (context.response !== undefined) {
		failureInformation.upstream_status = context.response.status_code;
	}
}

/**
 * 为活跃记录与最终 SpendLog 返回同一个请求级 session_id。
 * @param req
 */
function getOrCreateSpendSessionId(req: Request): string {
	if (req.spendSessionId) {
		return req.spendSessionId;
	}
	const requestBody = req.body as Record<string, unknown> | undefined;
	const metadata = requestBody?.metadata as Record<string, unknown> | undefined;
	const traceId = metadata?.trace_id ?? requestBody?.trace_id;
	if (typeof traceId === "string" && traceId.length > 0) {
		req.spendSessionId = traceId;
		return req.spendSessionId;
	}
	const litellmTraceId = metadata?.litellm_trace_id ?? requestBody?.litellm_trace_id;
	if (typeof litellmTraceId === "string" && litellmTraceId.length > 0) {
		req.spendSessionId = litellmTraceId;
		return req.spendSessionId;
	}
	req.spendSessionId = randomUUID();
	return req.spendSessionId;
}

/**
 * 顶层 SpendLog session_id 仍是请求级 UUID。客户端声明的稳定任务 ID 才是会话分组依据，
 * 具体来源与优先级见 sessionIdentity。
 * @param req
 */
function getCanonicalSessionGroupKey(req: Request): string | undefined {
	return resolveRequestSessionGroupKey(req);
}

/**
 * session_id 对齐 Python：trace_id > litellm_trace_id > UUID。
 * @param ctx - SpendLog 构建上下文
 */
export function getSessionIdForSpendLog(ctx: SpendLogBuildContext): string {
	return getOrCreateSpendSessionId(ctx.req);
}

/**
 * 构建 Python proxy_server_request JSON 形状。
 * @param ctx - SpendLog 构建上下文
 */
export async function buildProxyServerRequest(ctx: SpendLogBuildContext): Promise<Record<string, unknown>> {
	const shouldStoreBody = await shouldStorePromptsAndResponsesInSpendLogs();
	const shouldStoreUpstreamLogs = await shouldStoreUpstreamLogsInSpendLogs();
	const requestBody = ctx.proxyServerRequestBody === undefined ? ctx.req.body : ctx.proxyServerRequestBody;
	const requestShape: Record<string, unknown> = {
		url: ctx.proxyServerRequestUrl ?? ctx.req.originalUrl ?? ctx.req.url,
		method: ctx.req.method,
		headers: sanitizeSpendLogHeaders(ctx.req.headers as Record<string, unknown>),
		body: shouldStoreBody ? stripSpendLogInternalBodyFields(sanitizeSpendLogPayload(requestBody)) : {},
		arrival_time: ctx.startTime.toISOString(),
	};
	// 上游详情以请求作用域通道为准：端点显式传入时用传入值，否则读取传输层记录的真实交换。
	// 这样任何中间层重建结果对象都不会让日志丢上游详情。
	const upstreamLogContext =
		ctx.upstreamLogContext ?? (ctx.disableAmbientUpstreamContext === true ? undefined : getRecordedUpstreamExchange());
	if (shouldStoreUpstreamLogs && upstreamLogContext) {
		const upstreamRequest = sanitizeSpendLogPayload({
			...upstreamLogContext.request,
			headers: sanitizeSpendLogHeaders(upstreamLogContext.request.headers),
		});
		requestShape["upstream_request"] = stripSpendLogInternalBodyFields(upstreamRequest);
		if (upstreamLogContext.response) {
			requestShape["upstream_response"] = sanitizeSpendLogResponsePayload({
				...upstreamLogContext.response,
				headers: sanitizeSpendLogHeaders(upstreamLogContext.response.headers),
			});
		}
	}
	return requestShape;
}

function getAuthApiKeyForSpendLog(ctx: SpendLogBuildContext): string {
	const authToken = ctx.auth?.token;
	if (authToken && authToken.length > 0) {
		return authToken;
	}
	return _protectApiKeyForDb(ctx.auth?.api_key ?? "");
}

/**
 * PY special_usage_fields（spend_tracking_utils.py:397）：这三个 token 字段已落于
 * SpendLogs 顶层列，additional_usage_values 只保留 usage 的其余扩展字段。
 */
const SPECIAL_USAGE_FIELDS: ReadonlySet<string> = new Set(["completion_tokens", "prompt_tokens", "total_tokens"]);

/**
 * 构建 metadata.additional_usage_values：usage 脱敏副本剔除
 * prompt_tokens / completion_tokens / total_tokens（对齐 PY spend_tracking_utils.py:398-404）。
 * @param usage - 原始 usage 对象
 */
export function buildAdditionalUsageValues(usage: Record<string, unknown>): Record<string, unknown> {
	const sanitizedUsage = sanitizeSpendLogPayload(usage) as Record<string, unknown>;
	const additionalValues: Record<string, unknown> = {};
	for (const [fieldName, fieldValue] of Object.entries(sanitizedUsage)) {
		if (!SPECIAL_USAGE_FIELDS.has(fieldName)) {
			additionalValues[fieldName] = fieldValue;
		}
	}
	return additionalValues;
}

/**
 * Bedrock provider 字面量（PY reconstruct_model_name 只对 bedrock 补前缀，
 * litellm/litellm_core_utils/core_helpers.py:206-209）。
 */
const BEDROCK_PROVIDER_NAME = "bedrock";

/**
 * 重建 SpendLogs.model 列的完整模型名（对齐 PY reconstruct_model_name）：
 * - 订阅部署使用上游模型 ID，账号来源单独记录在 custom_llm_provider
 * - 实际执行 deployment 的 litellm_params.model 含 "/" → 用它（保留原始 provider 前缀）
 * - 发生 fallback 时，即使 deployment model 不含 "/" 也必须用实际 deployment；
 *   否则会把最终请求错误归因并计费到原始 model group
 * - 否则 bedrock provider 且 model 无前缀 → 补 "bedrock/" 前缀
 * - 其余原样返回请求 model
 * @param model - 客户端请求的逻辑模型名
 * @param customLlmProvider - 实际执行 deployment 的 provider
 * @param deploymentModel - 实际执行 deployment 的 litellm_params.model
 * @param fallbackOccurred - 是否已经从原请求模型 fallback 到其他模型
 */
export function reconstructModelName(
	model: string,
	customLlmProvider: string | undefined,
	deploymentModel: string | undefined,
	fallbackOccurred = false,
): string {
	if (deploymentModel && (isSubscriptionProvider(customLlmProvider) || deploymentModel.includes("/") || fallbackOccurred)) {
		return deploymentModel;
	}
	if (customLlmProvider === BEDROCK_PROVIDER_NAME && model.length > 0 && !model.includes("/")) {
		return `${customLlmProvider}/${model}`;
	}
	return model;
}

function normalizeModelResolutionChain(ctx: SpendLogBuildContext): SpendLogsMetadata["model_resolution_chain"] {
	try {
		const entries = ctx.modelResolutionChain;
		if (!Array.isArray(entries)) {
			return null;
		}
		const normalized = entries.flatMap((entry) => {
			if (
				!entry ||
				!Number.isInteger(entry.fallback_index) ||
				entry.fallback_index < 0 ||
				typeof entry.input_model !== "string" ||
				typeof entry.resolved_model !== "string" ||
				!Array.isArray(entry.resolution_path) ||
				entry.resolution_path.length <= 1 ||
				!entry.resolution_path.every((node: unknown) => typeof node === "string")
			) {
				return [];
			}
			return [{ ...entry, resolution_path: [...entry.resolution_path] }];
		});
		return normalized.length > 0 ? normalized : null;
	} catch {
		return null;
	}
}

interface FinalModelGroupResolutionInput {
	readonly modelGroup?: unknown;
	readonly attemptedRetries?: unknown;
	readonly fallbackModels?: unknown;
	readonly modelResolutionChain?: unknown;
	readonly resolvedModelGroup?: unknown;
}

/**
 * 解析一次请求最终实际执行的公共模型组。
 *
 * 最终 fallback 位置上的 alias / Model Override 解析结果优先；该位置没有 alias
 * 轨迹时使用 fallback 链的最终模型。SpendLogs.model_group 仍保留原始请求值，
 * 只有每日 Usage 聚合使用此结果。
 * @param input
 */
export function resolveFinalModelGroup(input: FinalModelGroupResolutionInput): string | undefined {
	if (typeof input.resolvedModelGroup === "string" && input.resolvedModelGroup.length > 0) {
		return input.resolvedModelGroup;
	}
	const fallbackModels = Array.isArray(input.fallbackModels)
		? input.fallbackModels.filter((model): model is string => typeof model === "string" && model.length > 0)
		: [];
	const attemptedRetries =
		typeof input.attemptedRetries === "number" && Number.isInteger(input.attemptedRetries) && input.attemptedRetries >= 0
			? input.attemptedRetries
			: Math.max(fallbackModels.length - 1, 0);
	if (Array.isArray(input.modelResolutionChain)) {
		for (let index = input.modelResolutionChain.length - 1; index >= 0; index--) {
			const entry = input.modelResolutionChain[index];
			if (
				typeof entry === "object" &&
				entry !== null &&
				(entry as { fallback_index?: unknown }).fallback_index === attemptedRetries &&
				typeof (entry as { resolved_model?: unknown }).resolved_model === "string" &&
				(entry as { resolved_model: string }).resolved_model.length > 0
			) {
				return (entry as { resolved_model: string }).resolved_model;
			}
		}
	}
	return (
		fallbackModels[attemptedRetries] ?? fallbackModels.at(-1) ?? (typeof input.modelGroup === "string" ? input.modelGroup : undefined)
	);
}

/**
 * Keep the public routing name and the actual model family identical in live and settled log metadata.
 * @param modelGroup - Requested public model group.
 * @param modelId - Selected deployment ID, if available.
 * @param deploymentModel - Upstream ID configured on that deployment.
 * @param upstreamBody - Transformed request at dispatch, including any provider model rewrite.
 */
export function buildSpendModelMapInformation(
	modelGroup: string,
	modelId: string | undefined,
	deploymentModel: string | undefined,
	upstreamBody: unknown,
) {
	const bodyModel = upstreamBody && typeof upstreamBody === "object" && "model" in upstreamBody ? upstreamBody.model : undefined;
	const executed = typeof bodyModel === "string" && bodyModel.trim() ? bodyModel.trim() : deploymentModel;
	return {
		model_map_key: modelGroup,
		model_map_value:
			modelId || executed
				? { ...(modelId ? { id: modelId } : {}), ...(executed ? { model_family: resolveModelFamily(executed) ?? null } : {}) }
				: null,
	};
}

/**
 * 构建 Python SpendLogs metadata JSON。
 * @param ctx - SpendLog 构建上下文
 */
export function buildSpendLogsMetadata(ctx: SpendLogBuildContext): SpendLogsMetadata {
	const auth = ctx.auth;
	const requestBody = ctx.req.body as Record<string, unknown> | undefined;
	const requestMetadata = requestBody?.metadata;
	const usageObject = ctx.usage;
	const normalizedUsage = normalizeUsageForSpend(usageObject);
	const usageWithNormalizedCacheFields =
		usageObject && normalizedUsage
			? {
					...usageObject,
					cache_creation_input_tokens: normalizedUsage.cache_creation_input_tokens,
					cache_read_input_tokens: normalizedUsage.cache_read_input_tokens,
				}
			: usageObject;
	const failureInformation = ctx.error ? getFailureErrorInformation(ctx.error) : undefined;
	if (failureInformation !== undefined) {
		attachUpstreamFailureContext(failureInformation, ctx.upstreamLogContext);
	}
	const requesterIpAddress = getRequesterIpAddress(ctx.req);
	const modelResolutionChain = normalizeModelResolutionChain(ctx);
	const routingTrace = normalizeRoutingTrace(ctx.routingTrace);
	// 主请求读请求作用域的累积错误；内部审计行显式禁用环境读取，只能用自带的那次交换。
	const upstreamErrors =
		ctx.disableAmbientUpstreamContext === true
			? ctx.upstreamLogContext
				? [describeUpstreamError(ctx.upstreamLogContext)].filter((error) => error !== undefined)
				: []
			: getRecordedUpstreamErrors();
	// fallback 不单独埋点（routing_trace 是唯一事实源），其余能力由各改写点记进账本；
	// 内部调用的审计行显式传空集合，避免把外层主请求的能力记到旁路调用上。
	const appliedFeatures = mergeAppliedFeatures(ctx.appliedFeatures ?? snapshotAppliedFeatures(), routingTrace);
	return {
		session_group_key: getCanonicalSessionGroupKey(ctx.req),
		user_api_key: getAuthApiKeyForSpendLog(ctx),
		user_api_key_alias: auth?.key_alias,
		user_api_key_team_id: auth?.team_id,
		user_api_key_team_alias: auth?.team_alias ?? null,
		user_api_key_org_id: auth?.organization_id,
		user_api_key_user_id: auth?.user_id,
		// PY SpendLogsMetadata 键集对齐：项目/guardrail/MCP/vector-store/batch 子系统
		// 未实现，键就位值恒 null（PY 同样以 None 落键）
		user_api_key_project_id: auth?.project_id ?? null,
		user_api_key_project_alias: null,
		spend_logs_metadata:
			typeof requestMetadata === "object" && requestMetadata !== null
				? (sanitizeSpendLogPayload(requestMetadata) as Record<string, unknown>)
				: undefined,
		requester_ip_address: requesterIpAddress,
		additional_usage_values: usageWithNormalizedCacheFields ? buildAdditionalUsageValues(usageWithNormalizedCacheFields) : undefined,
		applied_guardrails: null,
		mcp_tool_call_metadata: null,
		guardrail_information: null,
		vector_store_request_metadata: null,
		batch_models: null,
		cold_storage_object_key: null,
		// PY StandardLoggingModelInformation：model_map_key=路由模型组，model_map_value=deployment ModelInfo
		model_map_information: buildSpendModelMapInformation(
			ctx.modelGroup ?? ctx.model,
			ctx.modelId,
			ctx.deploymentModel,
			ctx.upstreamLogContext?.request.body,
		),
		litellm_overhead_time_ms: ctx.litellmOverheadTimeMs ?? null,
		litellm_body_received_ms: ctx.litellmBodyReceivedMs ?? null,
		attempted_retries: ctx.attemptedRetries ?? null,
		max_retries: ctx.maxRetries ?? null,
		fallback_models: ctx.fallbackModels ?? null,
		model_resolution_chain: modelResolutionChain,
		routing_trace: routingTrace.length > 0 ? routingTrace : null,
		upstream_errors: upstreamErrors.length > 0 ? upstreamErrors : null,
		applied_features: appliedFeatures ?? null,
		resolved_model_group:
			resolveFinalModelGroup({
				modelGroup: ctx.modelGroup ?? ctx.model,
				attemptedRetries: ctx.attemptedRetries,
				fallbackModels: ctx.fallbackModels,
				modelResolutionChain: modelResolutionChain,
			}) ?? null,
		// cost_breakdown 由 trackSpendLog 算完 cost 后注入（构建时 cost 尚未计算）
		cost_breakdown: null,
		status: ctx.status ?? (ctx.error ? SpendLogStatus.Failure : SpendLogStatus.Success),
		// PY spend_tracking_utils._get_spend_logs_metadata: proxy_server_request=None——
		// 完整 proxy_server_request（含大 body）仅存顶层列，不重复嵌入 metadata
		// （列表端点 metadata 全量返回，嵌入会让单行达数 MB）
		proxy_server_request: null,
		error_information: failureInformation,
		usage_object: usageObject ? (sanitizeSpendLogPayload(usageObject) as Record<string, unknown>) : undefined,
		...(ctx.metadataOverrides ?? {}),
	};
}

/**
 * 解析本次 SpendLog 要记录的上游身份。
 *
 * 优先级：显式 ctx（内部审计）→ 显式传入的 upstreamLogContext → 请求作用域。
 * 一旦显式传了 context，就不能再回退到外层环境：能力审计行必须只记录自己
 * 那次内部调用的身份，否则会把主请求的 key 写进审计。
 * @param ctx - SpendLog 构建上下文
 * @param upstreamLogContext - 已选定的上游交换上下文
 */
function resolveSpendUpstreamIdentity(
	ctx: SpendLogBuildContext,
	upstreamLogContext: SpendLogBuildContext["upstreamLogContext"],
): UpstreamIdentity | undefined {
	if (ctx.upstreamKeyHash !== undefined || ctx.upstreamAccount !== undefined) {
		return ctx.upstreamKeyHash === undefined || ctx.upstreamKeyHash === null
			? undefined
			: {
					keyHash: ctx.upstreamKeyHash,
					...(ctx.upstreamAccount === undefined ? {} : { account: ctx.upstreamAccount }),
				};
	}
	if (upstreamLogContext !== undefined) {
		return upstreamLogContext.upstreamKeyHash === undefined
			? undefined
			: {
					keyHash: upstreamLogContext.upstreamKeyHash,
					...(upstreamLogContext.upstreamAccount === undefined ? {} : { account: upstreamLogContext.upstreamAccount }),
				};
	}
	if (ctx.disableAmbientUpstreamContext === true) {
		return undefined;
	}
	return getRecordedUpstreamIdentity();
}

/**
 * 用单一入口从请求上下文构造 SpendLog，减少端点手写字段漂移。
 * @param ctx - SpendLog 构建上下文
 */
export async function buildSpendLogFromRequest(ctx: SpendLogBuildContext): Promise<SpendLog> {
	const upstreamLogContext =
		ctx.upstreamLogContext ?? (ctx.disableAmbientUpstreamContext === true ? undefined : getRecordedUpstreamExchange());
	const failed = ctx.error !== undefined || ctx.status === SpendLogStatus.Failure || ctx.status === SpendLogStatus.Cancelled;
	const spendInfo = failed ? upstreamLogContext?.spendInfo : undefined;
	// A failed fallback has no successful Router result. Attribute it from the
	// last real exchange, never from the last planned (possibly unavailable) route.
	if (spendInfo) {
		ctx = {
			...ctx,
			modelId: spendInfo.modelId,
			customLlmProvider: spendInfo.customLlmProvider,
			apiBase: spendInfo.apiBase,
			deploymentModel: spendInfo.deploymentModel,
			customCostPerToken: spendInfo.customCostPerToken,
		};
	}
	ctx = { ...ctx, upstreamLogContext: upstreamLogContext };
	const upstreamIdentity = resolveSpendUpstreamIdentity(ctx, upstreamLogContext);
	const usage = normalizeUsageForSpend(ctx.usage);
	const status = ctx.status ?? (ctx.error ? SpendLogStatus.Failure : SpendLogStatus.Success);
	const shouldStoreBody = await shouldStorePromptsAndResponsesInSpendLogs();
	const metadata = buildSpendLogsMetadata(ctx);
	const requestDurationMs = Math.max(0, ctx.endTime.getTime() - ctx.startTime.getTime());
	// Only a successful one-shot response can use completion as its first delivery.
	// Failures and empty streams keep NULL; a failure after output keeps the observed first frame.
	const completionStartTime =
		ctx.completionStartTime !== undefined
			? ctx.completionStartTime
			: (ctx.req.litellmFirstContentFrameAt ??
				(status === SpendLogStatus.Success && ctx.req.body?.stream !== true ? ctx.endTime : null));
	const downstreamResponse = ctx.response ?? (ctx.error ? mapToApiError(ctx.error).toErrorBody() : undefined);
	return {
		request_id: ctx.requestId ?? randomUUID(),
		call_type: ctx.callType,
		api_key: getAuthApiKeyForSpendLog(ctx),
		spend: 0,
		...(ctx.fixedCostUsd === undefined ? {} : { fixed_cost_usd: ctx.fixedCostUsd }),
		total_tokens: usage?.total_tokens ?? 0,
		prompt_tokens: usage?.prompt_tokens ?? 0,
		completion_tokens: usage?.completion_tokens ?? 0,
		startTime: ctx.startTime.toISOString(),
		endTime: ctx.endTime.toISOString(),
		completionStartTime: completionStartTime?.toISOString() ?? null,
		// model 记录实际执行模型，model_group 记录客户端请求的公开名称。
		model: reconstructModelName(
			ctx.model,
			ctx.customLlmProvider,
			ctx.deploymentModel,
			spendInfo !== undefined || (ctx.attemptedRetries ?? 0) > 0,
		),
		// model_group 必须始终有值：请求在选部署前就失败（如客户端提前断开）时
		// ctx.modelGroup 为空，会让失败行无法按模型归组（生产 901 条失败里有 246 条如此）。
		// 回退到请求原始 model —— 它在路由解析前就已确定，一定能拿到。
		model_group: ctx.modelGroup ?? ctx.model,
		resolved_model_group: metadata.resolved_model_group ?? undefined,
		model_id: ctx.modelId,
		custom_llm_provider: ctx.customLlmProvider,
		api_base: ctx.apiBase,
		upstream_key_hash: upstreamIdentity?.keyHash ?? null,
		upstreamAccount: upstreamIdentity?.account,
		user: ctx.auth?.user_id,
		team_id: ctx.auth?.team_id,
		key_alias: ctx.auth?.key_alias,
		// A4: TS 无响应缓存子系统，cache_key/cache_hit 管道就位（恒 null/false）
		cache_key: ctx.cacheKey,
		cache_hit: ctx.cacheHit ?? false,
		metadata: metadata as unknown as Record<string, unknown>,
		requester_ip_address: metadata.requester_ip_address,
		messages: shouldStoreBody ? sanitizeSpendLogMessagesPayload(ctx.messages) : {},
		response: shouldStoreBody ? sanitizeSpendLogResponsePayload(downstreamResponse) : {},
		// 顶层列存完整 proxy_server_request（含 body）；metadata 内恒 null（对齐 Python），
		// 详情端点 /spend/logs/ui/:request_id 从本列读取。
		proxy_server_request: await buildProxyServerRequest(ctx),
		session_id: getSessionIdForSpendLog(ctx),
		request_duration_ms: requestDurationMs,
		status: status,
		organization_id: ctx.auth?.organization_id,
		project_id: ctx.auth?.project_id,
		tags: ctx.requestTags,
		request_tags: ctx.requestTags,
		end_user_id: ctx.auth?.end_user_id,
		cache_creation_input_tokens: usage?.cache_creation_input_tokens,
		cache_read_input_tokens: usage?.cache_read_input_tokens,
		usage: ctx.usage,
		model_cost_map: ctx.modelCostMap,
		custom_cost_per_token: ctx.customCostPerToken,
		error_information: metadata.error_information,
	};
}

const DEFAULT_RESERVATION_COMPLETION_TOKENS = 4096;
/**
 * 快速路径的字节/token 估算比。
 *
 * cl100k_base 在英文与代码上约 3.5~4 字节一个 token，中文约 2 字节。快速路径只在预算
 * 余量超过「1 字节 = 1 token」的严格上界时才启用，因此这里偏小的比值最多把金额压低
 * 数倍，仍被上界与余量共同兜住；不能用它替代预算紧张时的精确分词。
 */
const RESERVATION_BYTES_PER_TOKEN = 3.5;
let reservationTokenizer: ReturnType<typeof get_encoding> | undefined;

/**
 * 获取请求级稳定账务 ID；客户端幂等键始终按认证 key 命名空间隔离。
 * @param req
 */
/**
 * 请求是否由客户端指定了 request_id。
 *
 * 客户端指定的 id 需要幂等判重（重复提交必须拒绝）；服务端自生成的 UUID 不可能重复，
 * 调用方据此决定在途登记要不要挡在首个上游请求之前。
 * @param req - 当前 Express 请求
 */
export function hasClientSuppliedRequestId(req: Request): boolean {
	const headerValue = req.headers["x-request-id"] ?? req.headers["idempotency-key"];
	const stableHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	return typeof stableHeader === "string" && stableHeader.length > 0;
}

/**
 * 取得（必要时生成）本次请求的记账 ID。
 * @param req - 当前 Express 请求
 * @returns 与 SpendLog、在途登记共用的 request_id
 */
export function getOrCreateSpendRequestId(req: Request): string {
	if (req.spendRequestId) {
		return req.spendRequestId;
	}
	const headerValue = req.headers["x-request-id"] ?? req.headers["idempotency-key"];
	const stableHeader = Array.isArray(headerValue) ? headerValue[0] : headerValue;
	if (typeof stableHeader === "string" && stableHeader.length > 0) {
		const authNamespace = req.auth?.token ?? req.auth?.api_key ?? "anonymous";
		req.spendRequestId = createHash("sha256").update(authNamespace).update("\0").update(stableHeader).digest("hex");
	} else {
		req.spendRequestId = randomUUID();
	}
	return req.spendRequestId;
}

const ACTIVE_REQUEST_LEASE_MS = 15 * 60 * 1_000;

/** 创建活跃请求列表行所需的轻量上下文。 */
export interface ActiveRequestInput {
	/** 当前 Express 请求。 */
	readonly req: Request;
	/** 与最终 SpendLog 共用的请求 ID。 */
	readonly requestId: string;
	/** 客户端请求的逻辑模型名。 */
	readonly model: string;
	/** LiteLLM 调用类型。 */
	readonly callType: CallType;
	/** 请求开始时间；缺省为登记时间。 */
	readonly startTime?: Date;
	/** 已解析的请求体；缺省回退到 req.body。 */
	readonly requestBody?: Record<string, unknown>;
	/**
	 * 是否把请求正文推迟到登记成功之后补写。
	 *
	 * 登记行本身只有几百字节，正文要按内容寻址先判存再插入（真实请求 150 个块、一次十几毫秒的
	 * 查询加一次大插入）。客户端自带 request_id 时，登记是重复请求的唯一拦截点，必须等它落库
	 * 才能放行上游，此时正文没必要跟着一起等：先把行插进去，正文随后补写即可。
	 */
	readonly deferBody?: boolean;
}

/** 登记结果：正文没随行落库时返回待补写的内容。 */
export interface ActiveRequestRegistration {
	/** 待补写的 `proxy_server_request.body`（已脱敏）；缺省表示正文已随行落库。 */
	readonly pendingBody?: Record<string, unknown>;
}

/**
 * 构造活跃请求行的 proxy_server_request（对齐 buildProxyServerRequest 的基础结构，
 * 不含 upstream 信息；在途请求为短生命周期行，body 不随存储开关门控）。
 * @param input
 */
function buildActiveRequestProxyServerRequest(input: ActiveRequestInput): Record<string, unknown> {
	const requestBody = input.requestBody ?? input.req.body ?? {};
	return {
		...buildActiveRequestBaseRequest(input),
		body: sanitizeActiveRequestPayload(requestBody),
	};
}

/**
 * 在途行里与正文无关的那部分字段。
 *
 * 正文推迟补写时，行先带着这部分落库：详情页在正文补上之前就能看到 URL、方法与到达时间，
 * 而不是显示一条空记录。
 * @param input
 */
function buildActiveRequestBaseRequest(input: ActiveRequestInput): Record<string, unknown> {
	return {
		url: input.req.originalUrl ?? input.req.url,
		method: input.req.method,
		headers: sanitizeSpendLogHeaders(input.req.headers as Record<string, unknown>),
		arrival_time: (input.startTime ?? new Date()).toISOString(),
	};
}

/**
 * 在途行的初始 metadata：注册那一刻就已经确定、后续不会再变的归属信息。
 *
 * 这些键与最终 SpendLog 的 metadata 同名同形，因此进行中的行在详情页里能直接显示
 * key/team 归属与会话分组；`session_group_key` 让进行中的请求落到与结束后一致的会话。
 * @param req - 当前请求
 */
function buildActiveRequestMetadata(req: Request): Record<string, unknown> {
	const auth = req.auth;
	const metadata: Record<string, unknown> = {
		status: "in_progress",
		user_api_key_alias: auth?.key_alias ?? null,
		user_api_key_team_alias: auth?.team_alias ?? null,
		user_api_key_org_id: auth?.organization_id ?? null,
		user_api_key_project_id: auth?.project_id ?? null,
	};
	const sessionGroupKey = getCanonicalSessionGroupKey(req);
	if (sessionGroupKey !== undefined) {
		metadata["session_group_key"] = sessionGroupKey;
	}
	return metadata;
}

/**
 * 在调用 Provider 前登记活跃请求。request_id 同时与最终 SpendLogs 保持全局幂等。
 * @param db
 * @param input
 */
export async function registerActiveRequest(
	db: NodePgDatabase<typeof schema>,
	input: ActiveRequestInput,
): Promise<ActiveRequestRegistration> {
	const auth = input.req.auth;
	if (!auth) {
		return {};
	}
	const now = new Date();
	const apiKey = auth.token ?? _protectApiKeyForDb(auth.api_key || "");
	const expiresAt = new Date(now.getTime() + ACTIVE_REQUEST_LEASE_MS);
	const rawProxyServerRequest = buildActiveRequestProxyServerRequest(input);
	const deduplicateBlocks = await shouldDeduplicateSpendLogBlocks();
	// 正文推迟补写的前提是它最终会走内容寻址；关闭去重时正文本来就是内联的整包，
	// 先插行再补写等于把同一份大正文写两遍，所以那种配置下保持原样。
	const deferBody = input.deferBody === true && deduplicateBlocks;
	let proxyServerRequest: unknown = deferBody ? buildActiveRequestBaseRequest(input) : rawProxyServerRequest;
	let pendingBody: Record<string, unknown> | undefined;
	let blocksToInsert: readonly SpendLogBlockRecord[] = [];
	try {
		// 在途行正文走内容寻址：注册时落块，行里只留 22 字符的引用。
		// 否则整包请求体（实测最大 45 MB）会留在行里，后续每次上游补写都要重写整列。
		if (deduplicateBlocks && deferBody) {
			// 正文留给调用方在上游放行之后补写：这里只把行插进去，重复拦截不受影响。
			pendingBody = { body: rawProxyServerRequest.body };
		} else if (deduplicateBlocks) {
			const encoding = encodeActiveRequestPayload(rawProxyServerRequest);
			// 极端体量（超过预算的请求体）保留内联：不把一次上游调用前的写入拖成多段大插入。
			if (spendLogBlockBytes(encoding.blocks) > ACTIVE_REQUEST_BLOCK_BUDGET_BYTES) {
				logger.warn("在途请求正文超过引用化预算，保留内联", {
					requestId: input.requestId,
					bytes: spendLogBlockBytes(encoding.blocks),
				});
			} else {
				proxyServerRequest = encoding.proxyServerRequest;
				blocksToInsert = await selectMissingSpendLogBlocks(db, encoding.blocks);
			}
		}
		/**
		 * 写入块与登记行。
		 * @param executor - 事务句柄；没有块可写时直接传 db
		 */
		const writeActiveRequest = async (executor: Parameters<typeof writeSpendLogBlocks>[0]): Promise<void> => {
			// 块与行同事务：回滚时不留下无主的块，提交后进行中的详情页即可组装正文。
			await writeSpendLogBlocks(executor, blocksToInsert);
			// 一次往返完成「已结算判存 + 过期行接管 + 登记」：
			// - 已结算的 request_id 不再登记（历史 SpendLog 已代表这次 attempt 的归属）；
			// - 同 id 的在途行只有租约过期才允许被本次请求接管，未过期说明并发重复；
			// - 判存失败与冲突都返回 false，调用方统一按重复 request_id 拒绝。
			const registered = await activeRequestRepositoryFor(db).register(executor, {
				requestId: input.requestId,
				callType: input.callType,
				apiKey: apiKey,
				model: input.model,
				startTime: input.startTime,
				userId: auth.user_id,
				teamId: auth.team_id,
				organizationId: auth.organization_id,
				endUserId: auth.end_user_id,
				requesterIpAddress: getRequesterIpAddress(input.req),
				sessionId: getOrCreateSpendSessionId(input.req),
				metadata: buildActiveRequestMetadata(input.req),
				proxyServerRequest: (proxyServerRequest ?? {}) as Record<string, unknown>,
				expiresAt: expiresAt,
				now: now,
			});
			if (!registered) {
				throw ApiError.conflict(`重复的 request_id: ${input.requestId}`);
			}
		};
		if (blocksToInsert.length === 0) {
			// 没有块要写时不必开事务：单条语句本身原子，省掉 BEGIN/COMMIT 两次往返。
			await writeActiveRequest(db);
		} else {
			await db.transaction(async (tx) => await writeActiveRequest(tx));
		}
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("活跃请求记录数据库暂不可用");
	}
	rememberSpendLogBlocks(blocksToInsert);
	publishSpendLogChange();
	return pendingBody === undefined ? {} : { pendingBody: pendingBody };
}

/**
 * 延长仍在执行的活跃请求租约。
 * @param db
 * @param requestId
 */
export async function renewActiveRequest(db: NodePgDatabase<typeof schema>, requestId: string): Promise<boolean> {
	const now = new Date();
	return await activeRequestRepositoryFor(db).renewLease(db, requestId, new Date(now.getTime() + ACTIVE_REQUEST_LEASE_MS), now);
}

/** checkpoint metadata 的顶层 key 枚举。 */
export type ActiveRequestCheckpointKey = "responses_execution" | "streaming_execution";

/**
 * Persist a bounded execution checkpoint without making observability writes
 * part of the provider success path. The final SpendLog transaction still owns
 * accounting; this journal only preserves already observed request state for
 * diagnostics and restart recovery.
 *
 * 流式过程中详情页读的是进程内存里的实时快照（LiveResponseRegistry），不再每 400ms
 * 整体重写 jsonb；这里只在流结束时写一次，用于崩溃恢复与「刚结束、还没结算」的短暂窗口。
 * @param db
 * @param requestId
 * @param checkpoint
 * @param key - metadata 顶层 key；CLIProxy 用 responses_execution，普通流式用 streaming_execution
 */
export async function checkpointActiveRequest(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
	checkpoint: unknown,
	key: ActiveRequestCheckpointKey = "responses_execution",
): Promise<boolean> {
	const now = new Date();
	const sanitizedCheckpoint = sanitizeActiveRequestPayload(checkpoint);
	// 列表只展示注册时确定的行字段；流式 checkpoint 只属于详情页，不触发列表刷新，
	// 否则持续流式期间会退化成每 500ms 全量拉取一次列表。
	return await activeRequestRepositoryFor(db).writeCheckpoint(db, requestId, sanitizedCheckpoint, key, now);
}

/**
 * 删除不再执行的活跃请求行。
 * @param db
 * @param requestId
 */
export async function removeActiveRequest(db: NodePgDatabase<typeof schema>, requestId: string): Promise<void> {
	await activeRequestRepositoryFor(db).deleteById(db, requestId);
	publishSpendLogChange();
}

/**
 * 活跃请求租约心跳；失败只影响实时展示，不阻断 Provider 请求。
 * @param db
 * @param requestId
 * @param options
 */
export function startActiveRequestHeartbeat(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
	options: { intervalMs?: number } = {},
): SpendReservationHeartbeat {
	const intervalMs = options.intervalMs ?? Math.floor(ACTIVE_REQUEST_LEASE_MS / 3);
	let stopped = false;
	const renew = async (): Promise<boolean> => {
		if (stopped) {
			return false;
		}
		try {
			return await renewActiveRequest(db, requestId);
		} catch (error) {
			logger.warn("活跃请求续租失败", { error: error, requestId: requestId });
			return false;
		}
	};
	const timer = setInterval(() => void renew(), intervalMs);
	timer.unref?.();
	return {
		markProviderStarted: (): void => undefined,
		renewNow: renew,
		stop: (): void => {
			if (stopped) {
				return;
			}
			stopped = true;
			clearInterval(timer);
		},
	};
}

/**
 * 从认证上下文构造所有适用且独立核算的预算主体。
 * @param auth
 */
export function buildSpendReservationScopes(auth: UserAPIKeyAuth): SpendReservationScope[] {
	const snapshots = auth.budget_snapshots;
	if (!snapshots) {
		return [];
	}
	const scopes: SpendReservationScope[] = [];
	if (snapshots.key?.max_budget != null && Number.isFinite(snapshots.key.max_budget)) {
		scopes.push({ kind: "key", id: snapshots.key.id });
	}
	if (snapshots.user?.max_budget != null && Number.isFinite(snapshots.user.max_budget)) {
		scopes.push({ kind: "user", id: snapshots.user.id });
	}
	if (snapshots.team?.max_budget != null && Number.isFinite(snapshots.team.max_budget)) {
		scopes.push({ kind: "team", id: snapshots.team.id });
	}
	if (snapshots.organization?.max_budget != null && Number.isFinite(snapshots.organization.max_budget)) {
		scopes.push({ kind: "organization", id: snapshots.organization.id });
	}
	if (snapshots.project?.max_budget != null && Number.isFinite(snapshots.project.max_budget)) {
		scopes.push({ kind: "project", id: snapshots.project.id });
	}
	if (snapshots.team_member?.max_budget != null && Number.isFinite(snapshots.team_member.max_budget)) {
		const separator = snapshots.team_member.id.indexOf(":");
		const userId = auth.user_id ?? snapshots.team_member.id.slice(0, separator);
		const teamId = auth.team_id ?? snapshots.team_member.id.slice(separator + 1);
		if (separator > 0 && userId && teamId) {
			scopes.push({ kind: "team_member", userId: userId, teamId: teamId });
		}
	}
	if (snapshots.end_user?.max_budget != null && Number.isFinite(snapshots.end_user.max_budget)) {
		scopes.push({ kind: "end_user", id: snapshots.end_user.id });
	}
	return scopes;
}

/** 预留估算用的请求体度量结果。 */
export interface ReservationPromptMetrics {
	/**
	 * JSON 序列化后的 UTF-8 字节数，用作 token 的严格上界。
	 *
	 * token 会切分同一段字节流且每个 token 至少占 1 字节，因此字节数不会小于 token 数；
	 * 用 UTF-16 字符数则会被 emoji 之类的代理对打破（1 个字符可对应 2~3 个 token）。
	 */
	readonly jsonBytes: number;
	/** 输入 token 数；未分词时为按字符比估算的近似值 */
	readonly promptTokens: number;
	/** 是否真的做了分词（false 表示近似值） */
	readonly exact: boolean;
}

/**
 * 度量请求体一次：先 stringify，再按需分词。
 *
 * 同一请求必然被 Router 逐个候选 deployment 估算多次，而一次 180KB 请求体的
 * `stringify + cl100k 编码` 约 50ms；重复分词会把预算预留放大到秒级并直接抬高 TTFT。
 * 因此调用方应当在循环外度量一次，再把 `promptTokens` 传下去。
 * @param requestBody - 请求体
 * @param options - `skipTokenization` 为真时只做字符数统计（预算充裕的快速路径）
 */
export function measureReservationPrompt(
	requestBody: Record<string, unknown>,
	options: { skipTokenization?: boolean } = {},
): ReservationPromptMetrics {
	const json = JSON.stringify(requestBody);
	const jsonBytes = Buffer.byteLength(json, "utf8");
	if (options.skipTokenization === true) {
		return { jsonBytes: jsonBytes, promptTokens: Math.ceil(jsonBytes / RESERVATION_BYTES_PER_TOKEN), exact: false };
	}
	reservationTokenizer ??= get_encoding("cl100k_base");
	return { jsonBytes: jsonBytes, promptTokens: reservationTokenizer.encode(json).length, exact: true };
}

/**
 * 取请求声明的输出上限；未声明时按默认预留额度。
 * @param requestBody - 请求体
 */
export function reservationCompletionTokens(requestBody: Record<string, unknown>): number {
	const configuredLimits = [requestBody["max_completion_tokens"], requestBody["max_output_tokens"], requestBody["max_tokens"]].filter(
		(value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0,
	);
	return configuredLimits.length > 0 ? Math.ceil(Math.max(...configuredLimits)) : DEFAULT_RESERVATION_COMPLETION_TOKENS;
}

/**
 * 用已知的输入 token 数估算预留费用；不重新分词。
 * 费用口径与落账一致：先按 provider 折扣、再加保证金（默认空配置不影响金额）。
 * @param model
 * @param promptTokens - 输入 token 数
 * @param requestBody - 请求体（只用于读取输出上限）
 * @param customCost
 * @param provider - 实际执行 deployment 的 provider；缺省从模型名解析
 */
export function estimateSpendFromPromptTokens(
	model: string,
	promptTokens: number,
	requestBody: Record<string, unknown>,
	customCost?: CustomCostPerToken,
	provider?: string,
): number {
	const completionTokens = reservationCompletionTokens(requestBody);
	const baseCost = costPerToken(model, promptTokens, completionTokens, 0, 0, {
		customCostPerToken: customCost,
		provider: provider,
	}).totalCost;
	const estimate = adjustCost(baseCost, resolveCostProvider(provider, model), costTrackingConfigService.getSnapshot()).total;
	return Number.isFinite(estimate) ? Math.max(0, estimate) : 0;
}

/**
 * 估算请求最大费用；输入使用 cl100k_base tokenizer，输出使用请求声明的最大 token 数。
 * 费用口径与落账一致：先按 provider 折扣、再加保证金（默认空配置不影响金额）。
 * @param model
 * @param requestBody
 * @param customCost
 * @param provider - 实际执行 deployment 的 provider；缺省从模型名解析
 * @param promptTokens - 已算好的输入 token 数；省略时在本函数内分词
 */
export function estimateSpendReservation(
	model: string,
	requestBody: Record<string, unknown>,
	customCost?: CustomCostPerToken,
	provider?: string,
	promptTokens?: number,
): number {
	const tokens = promptTokens ?? measureReservationPrompt(requestBody).promptTokens;
	return estimateSpendFromPromptTokens(model, tokens, requestBody, customCost, provider);
}

const SPEND_RESERVATION_LEASE_MS = 15 * 60 * 1_000;

function reservationLeaseExpiresAt(): Date {
	return new Date(Date.now() + SPEND_RESERVATION_LEASE_MS);
}

/** 单请求 reservation 租约续期控制器；不持有跨请求共享状态。 */
export interface SpendReservationHeartbeat {
	/** 在调用 provider 前标记执行开始；若此前续租失败则同步抛出 503。 */
	markProviderStarted(): void;
	/** 显式执行一次续租，供测试和长时间 provider 前处理使用。 */
	renewNow(): Promise<boolean>;
	/** 停止定时续租。 */
	stop(): void;
}

/**
 * 原子延长仍活跃且未过期的 reservation 租约。
 * @param db
 * @param requestId
 */
export async function renewSpendReservation(db: NodePgDatabase<typeof schema>, requestId: string): Promise<SpendReservationResult> {
	if (!requestId) {
		throw ApiError.badRequest("requestId 必填");
	}
	try {
		const row = await spendReservationRepositoryFor(db).renewLease(db, requestId, reservationLeaseExpiresAt(), new Date());
		if (!row) {
			throw ApiError.unavailable(`费用预留租约已失效: ${requestId}`);
		}
		return { status: "reserved", requestId: requestId, reserved: row.reserved, actual: row.actual };
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用预留续租数据库暂不可用");
	}
}

/**
 * 启动无共享 Map 的单请求 reservation heartbeat。
 * provider 开始前的续租失败会阻止调用；provider 执行中的失败只记录，最终由结算事务重检预算。
 * @param db
 * @param requestId
 * @param options
 */
export function startSpendReservationHeartbeat(
	db: NodePgDatabase<typeof schema>,
	requestId: string,
	options: { intervalMs?: number; renew?: () => Promise<unknown> } = {},
): SpendReservationHeartbeat {
	const intervalMs = options.intervalMs ?? Math.floor(SPEND_RESERVATION_LEASE_MS / 3);
	const renew = options.renew ?? (() => renewSpendReservation(db, requestId));
	let providerStarted = false;
	let stopped = false;
	let preProviderFailure: ApiError | undefined;
	let inFlight: Promise<boolean> | undefined;

	const runRenew = (explicit: boolean): Promise<boolean> => {
		if (stopped) {
			return Promise.resolve(false);
		}
		if (inFlight) {
			return inFlight;
		}
		inFlight = renew()
			.then(() => true)
			.catch((error: unknown) => {
				logger.error("Spend reservation 续租失败", { error: error, providerStarted: providerStarted, requestId: requestId });
				if (!providerStarted) {
					preProviderFailure = ApiError.unavailable(`费用预留续租失败: ${requestId}`);
					if (explicit) {
						throw preProviderFailure;
					}
				}
				return false;
			})
			.finally(() => {
				inFlight = undefined;
			});
		return inFlight;
	};

	const timer = setInterval(() => {
		void runRenew(false);
	}, intervalMs);
	timer.unref();

	return {
		markProviderStarted: function (): void {
			if (preProviderFailure) {
				throw preProviderFailure;
			}
			providerStarted = true;
		},
		renewNow: function (): Promise<boolean> {
			return runRenew(true);
		},
		stop: function (): void {
			stopped = true;
			clearInterval(timer);
		},
	};
}

/**
 * 跨实例安全预留请求费用。每个 scope 取得 PostgreSQL advisory transaction lock，
 * 因而同一预算主体的余额校验与 ledger 写入不会并发穿透。
 *
 * 「历史流水判存 → 过期租约接管 / 新预留」都发生在调用方的同一个事务里；余额校验先于
 * 本轮预留写入，`SUM` 用 request_id 排除自己，因此过期接管不会把自己的旧预留算两遍。
 * @param db - Drizzle 数据库实例
 * @param input - 预留请求
 */
export async function reserveSpend(db: NodePgDatabase<typeof schema>, input: SpendReservationInput): Promise<SpendReservationResult> {
	if (!input.requestId || !Number.isFinite(input.reserved) || input.reserved < 0 || input.scopes.length === 0) {
		throw ApiError.badRequest("requestId 必填，reserved 必须为非负数且至少指定一个预算主体");
	}
	const repository = spendReservationRepositoryFor(db);
	try {
		return await db.transaction(async (tx) => {
			const historicalSpend = await spendLogRepositoryFor(db).findSpendByRequestId(tx, input.requestId);
			if (historicalSpend !== null) {
				return {
					status: "duplicate" as const,
					requestId: input.requestId,
					reserved: 0,
					actual: historicalSpend,
				};
			}
			const existing = await repository.findByRequestId(tx, input.requestId);
			const scopeIds = [...new Set(input.scopes.map(reservationScopeKey))].sort();
			if (existing) {
				if (existing.status !== "reserved" || existing.expires_at.getTime() > Date.now()) {
					return {
						status: "duplicate",
						requestId: input.requestId,
						reserved: existing.reserved,
						actual: existing.actual,
					};
				}
				await repository.assertFits(tx, input.scopes, input.reserved, input.requestId);
				const renewed = await repository.resumeExpired(tx, {
					requestId: input.requestId,
					scopeIds: scopeIds,
					reserved: input.reserved,
					expiresAt: reservationLeaseExpiresAt(),
					now: new Date(),
				});
				if (renewed) {
					return { status: "reserved", requestId: input.requestId, reserved: renewed.reserved, actual: renewed.actual };
				}
				const concurrent = await repository.findByRequestId(tx, input.requestId);
				return {
					status: "duplicate",
					requestId: input.requestId,
					reserved: concurrent?.reserved ?? input.reserved,
					actual: concurrent?.actual ?? null,
				};
			}
			await repository.assertFits(tx, input.scopes, input.reserved);
			const inserted = await repository.insertReserved(tx, {
				requestId: input.requestId,
				scopeIds: scopeIds,
				reserved: input.reserved,
				expiresAt: reservationLeaseExpiresAt(),
			});
			if (!inserted) {
				const concurrent = await repository.findByRequestId(tx, input.requestId);
				return {
					status: "duplicate",
					requestId: input.requestId,
					reserved: concurrent?.reserved ?? input.reserved,
					actual: concurrent?.actual ?? null,
				};
			}
			return { status: "reserved", requestId: input.requestId, reserved: input.reserved, actual: null };
		});
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用预留数据库暂不可用");
	}
}

/**
 * 幂等释放未结算预留。
 *
 * 释放前先删除同 id 的在途行：「先释放预留、后删行」的中间态如果被观测到，详情页会展示
 * 一个既没有预留、也不会再结算的请求。
 * @param db - Drizzle 数据库实例
 * @param requestId - 请求 ID
 */
export async function releaseSpend(db: NodePgDatabase<typeof schema>, requestId: string): Promise<SpendReservationResult> {
	if (!requestId) {
		throw ApiError.badRequest("requestId 必填");
	}
	const repository = spendReservationRepositoryFor(db);
	try {
		return await db.transaction(async (tx) => {
			const removedActive = await activeRequestRepositoryFor(db).deleteReturning(tx, requestId);
			const rows = await repository.markReleased(tx, requestId, new Date());
			const row = rows[0];
			if (row) {
				return { status: "released", requestId: requestId, reserved: row.reserved, actual: row.actual };
			}
			const existing = await repository.findByRequestId(tx, requestId);
			if (!existing) {
				if (removedActive) {
					return { status: "released", requestId: requestId, reserved: 0, actual: null };
				}
				throw ApiError.badRequest(`预留不存在: ${requestId}`);
			}
			return {
				status: existing.status === "settled" ? "settled" : "released",
				requestId: requestId,
				reserved: existing.reserved,
				actual: existing.actual,
			};
		});
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用释放数据库暂不可用");
	}
}

/**
 * 幂等结算预留；实际 spend 由随后唯一的 SpendLog 事务累计。
 *
 * 结算前重检余额：预留金额只是上界，实际费用可能更高，必须确认实际值仍放得下，否则
 * 这条请求会绕过开始时的预算保护。
 * @param db - Drizzle 数据库实例
 * @param requestId - 请求 ID
 * @param actual - 实际费用
 */
export async function settleSpend(db: NodePgDatabase<typeof schema>, requestId: string, actual: number): Promise<SpendReservationResult> {
	if (!requestId || !Number.isFinite(actual) || actual < 0) {
		throw ApiError.badRequest("requestId 必填且 actual 必须为非负数");
	}
	const repository = spendReservationRepositoryFor(db);
	try {
		return await db.transaction(async (tx) => {
			const existing = await repository.findByRequestId(tx, requestId);
			if (!existing) {
				throw ApiError.badRequest(`预留不存在: ${requestId}`);
			}
			if (existing.status !== "reserved") {
				return {
					status: existing.status === "released" ? "released" : "settled",
					requestId: requestId,
					reserved: existing.reserved,
					actual: existing.actual,
				};
			}
			await repository.assertFits(tx, existing.scope_ids.map(parseReservationScopeKey), actual, requestId);
			const rows = await repository.markSettled(tx, requestId, actual, new Date());
			const row = rows[0];
			if (row) {
				return { status: "settled", requestId: requestId, reserved: row.reserved, actual: row.actual };
			}
			const concurrent = await repository.findByRequestId(tx, requestId);
			if (!concurrent) {
				throw ApiError.badRequest(`预留不存在: ${requestId}`);
			}
			return {
				status: concurrent.status === "released" ? "released" : "settled",
				requestId: requestId,
				reserved: concurrent.reserved,
				actual: concurrent.actual,
			};
		});
	} catch (error) {
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("费用结算数据库暂不可用");
	}
}

// ========== 公开 API ==========

/**
 * GAP: PY `_transform_response_api_usage_to_chat_usage` (cost_calculator.py:1147-1196)
 * 把 Anthropic/Responses API 的 `input_tokens` / `output_tokens` 字段统一转换到
 * Chat completions 的 `prompt_tokens` / `completion_tokens` 视图，并兜底 cache 字段。
 * TS 之前两端点各自转换 — 现集中到本入口，trackSpendLog / calculateAndSetCost 调用时统一。
 *
 * 接受任意 usage 形状（`prompt_tokens|input_tokens|completion_tokens|output_tokens|
 *   cache_creation_input_tokens|cache_read_input_tokens|prompt_tokens_details|input_tokens_details`）并返回
 * 归一后的字段。返回 undefined 表示无可识别字段（避免误报 0 spend）。
 * @param usage
 */
export function normalizeUsageForSpend(usage: Record<string, unknown> | undefined): ReturnType<typeof normalizeUsageTokens> {
	return normalizeUsageTokens(usage);
}

/**
 * 记录一条花费日志
 *
 * 写入 LiteLLM_SpendLogs 表并更新所有相关 DailySpend 表。
 * GAP: 在入口对 SpendLog 进行 usage 归一（prompt_tokens/input_tokens 等），
 * 集中处理 Anthropic vs Chat completions usage 字段差异，避免端点散落转换。
 * Python StandardLoggingPayload 是中间结构，用于派生 metadata、messages、response、
 * proxy_server_request、token/cost/session/status 等 SpendLogs 列，不作为 DB 列持久化。
 * @param db - Drizzle 数据库实例
 * @param logEntry - 花费日志条目
 */
export async function trackSpendLog(db: NodePgDatabase<typeof schema>, logEntry: SpendLog): Promise<SpendLogTrackResult> {
	const startedAt = performance.now();
	try {
		const result = await trackSpendLogMeasured(db, logEntry);
		recordSpendOutcome(logEntry, performance.now() - startedAt, true, result.status !== "duplicate");
		return result;
	} catch (error) {
		recordSpendOutcome(logEntry, performance.now() - startedAt, false, false);
		throw error;
	}
}

/**
 * 记账落库的真实实现；由 trackSpendLog 包一层计时，避免在业务代码里重复埋点。
 * @param db - Drizzle 数据库实例
 * @param logEntry - 花费日志条目
 */
async function trackSpendLogMeasured(db: NodePgDatabase<typeof schema>, logEntry: SpendLog): Promise<SpendLogTrackResult> {
	// GAP: 入口统一 usage 归一，对齐 PY _transform_response_api_usage_to_chat_usage
	const normalized = normalizeUsageForSpend({
		prompt_tokens: logEntry.prompt_tokens,

		completion_tokens: logEntry.completion_tokens,

		total_tokens: logEntry.total_tokens,

		cache_creation_input_tokens: logEntry.cache_creation_input_tokens,

		cache_read_input_tokens: logEntry.cache_read_input_tokens,
	});
	const promptTokens = normalized?.prompt_tokens ?? logEntry.prompt_tokens;
	const completionTokens = normalized?.completion_tokens ?? logEntry.completion_tokens;
	const totalTokens = normalized?.total_tokens ?? logEntry.total_tokens;
	const cacheCreationTokens = normalized?.cache_creation_input_tokens ?? logEntry.cache_creation_input_tokens ?? 0;
	const cacheReadTokens = normalized?.cache_read_input_tokens ?? logEntry.cache_read_input_tokens ?? 0;
	const resolvedModelGroup = resolveSpendLogModelGroup(logEntry);
	// 按次计费的直连工具调用（如 DeepSeek Search / Fetch）不产生模型调用，token 费用恒 0；
	// 其固定单价并入 spend，并单独记入 cost_breakdown.tool_usage_cost，
	// 保证费用统计与 Logs 页能看到这部分支出。
	const fixedCost = typeof logEntry.fixed_cost_usd === "number" && logEntry.fixed_cost_usd > 0 ? logEntry.fixed_cost_usd : 0;
	// 这类审计行的模型是内部伪模型名（deepseek_tools/search），计价口径是"每次请求的固定单价"，
	// 不存在 token 单价可查。再走 token 价格表只会得到"未找到模型价格 … 按 0 计费"，
	// 把已经记进 tool_usage_cost 的费用说成漏价，并在生产刷出每小时数十条噪音。
	// fixed_cost_usd 有值即代表该行按次计费（含空结果这种官方免费的 0 元行），token 费用恒 0。
	const perRequestChargeOnly =
		typeof logEntry.fixed_cost_usd === "number" && promptTokens + completionTokens + cacheCreationTokens + cacheReadTokens === 0;

	// GAP (COST-001): costPerToken 现在对未知模型返回 0,0,0 静默（对齐 PY）。
	// 不再 try/catch：spend 默认为 0，未知模型日志会由 costPerToken 内部 logger.warn 留痕。
	// DIFF-COST-01/02: 透传 model_cost_map 让 costPerToken 在 service_tier=flex/priority
	// 时联动 model_cost_map[model]?.input_cost_per_token_${tier} 字段。
	const modelCostMapEntry = logEntry.model_cost_map;
	// DIFF-003: 从 SpendLog.usage 透传 reasoning_tokens（如果存在）到 costPerToken。
	// 对齐 PY cost_calculator.py:2093-2098 — completion_tokens -= reasoning_tokens。
	const usageRecord = logEntry.usage;
	const completionDetails =
		(usageRecord?.["completion_tokens_details"] as Record<string, unknown> | undefined) ??
		logEntry.completion_tokens_details ??
		undefined;
	const reasoningTokens =
		typeof completionDetails?.["reasoning_tokens"] === "number" ? (completionDetails["reasoning_tokens"] as number) : 0;
	// 纯按次计费的行既没有 token，也没有可查的 token 单价（见上方 perRequestChargeOnly），
	// 直接取零，避免为每次搜索/抓取打印一次"未找到模型价格"。
	const tokenCost = perRequestChargeOnly
		? { cacheInputCost: 0, inputCost: 0, outputCost: 0, totalCost: 0 }
		: costPerToken(logEntry.model, promptTokens, completionTokens, cacheCreationTokens, cacheReadTokens, {
				// 批次 9: 实际执行 deployment 的 model_info/litellm_params 自定义价格优先于内置价格表
				customCostPerToken: logEntry.custom_cost_per_token,
				provider: logEntry.custom_llm_provider ?? undefined,
				modelCostMap: modelCostMapEntry as never,
				reasoningTokens: reasoningTokens,
				// 峰谷：以请求开始时刻判定，避免长请求跨越峰谷边界后计费漂移
				at: new Date(logEntry.startTime),
			});
	const { cacheInputCost, inputCost, outputCost } = tokenCost;
	// 费用折扣/保证金：按实际执行 provider 生效（销毁前先在 CostTrackingConfig 校验）。
	// 默认空配置时 total 与 tokenCost.totalCost 完全相同，不改变任何既有账务。
	const costAdjustment = adjustCost(
		tokenCost.totalCost,
		resolveCostProvider(logEntry.custom_llm_provider, logEntry.model),
		costTrackingConfigService.getSnapshot(),
	);
	const spend = costAdjustment.total + fixedCost;
	const requestStartTime = new Date(logEntry.startTime);
	const requestEndTime = new Date(logEntry.endTime);
	const requestDurationMs = logEntry.request_duration_ms ?? Math.max(0, requestEndTime.getTime() - requestStartTime.getTime());
	const protectedApiKey = _protectApiKeyForDb(logEntry.api_key || "");
	const sanitizedProxyServerRequest = prepareSpendLogProxyForStorage(
		sanitizeSpendLogPayload(logEntry.proxy_server_request ?? {}),
	) as Record<string, unknown>;
	// 内容寻址去重：把消息数组换成块引用，正文只落一份块表。
	// 关闭开关时保持优化前的整段 JSONB 存储，两种编码可以逐行混存。
	const blockEncoding = (await shouldDeduplicateSpendLogBlocks())
		? collectSpendLogBlocks({
				messages: logEntry.messages ?? {},
				proxyServerRequest: sanitizedProxyServerRequest,
				response: logEntry.response,
			})
		: null;
	const storedProxyServerRequest = (blockEncoding?.proxyServerRequest ?? sanitizedProxyServerRequest) as Record<string, unknown>;
	// 写前判存：跨轮次重发的历史消息块绝大多数已存在，先过滤掉，只把真正新增的块送进事务。
	const blocksToInsert = blockEncoding === null ? [] : await selectMissingSpendLogBlocks(db, blockEncoding.blocks);
	const sourceMetadata = logEntry.metadata ?? {};
	const sanitizedMetadata = sanitizeSpendLogPayload(sourceMetadata) as Record<string, unknown>;
	const sourceUserApiKey = sourceMetadata["user_api_key"];
	if (typeof sourceUserApiKey === "string") {
		sanitizedMetadata["user_api_key"] = _protectApiKeyForDb(sourceUserApiKey);
	}
	// 峰谷：记录本次适用的价格档位，便于在 Logs 页核对是按峰时还是空闲价计费
	const peakPricing = (logEntry.custom_cost_per_token as { peak_pricing?: PeakPricingConfig } | undefined)?.peak_pricing;
	// 单价在请求发生时冻结：上游调价、配置修改都不会改写历史行的「当时单价」。
	// 快照同时记录每个字段的来源（配置/上游/价目表/默认），界面据此判断是否需要提示上游信息；
	// 只有真的用了上游价的行才显示上游图标，避免到处挂一个「上游有信息」的按钮。
	const peakMultiplier = resolvePeakMultiplier(peakPricing, new Date(logEntry.startTime));
	const priceSnapshot = buildPriceSnapshot(tokenCost.prices, logEntry.custom_cost_per_token, peakMultiplier);
	// 实收单价与峰谷档位另存两列：metadata 在 TOAST 上且可能被内容控制裁剪，账单事实不该
	// 只有一个可被裁掉的位置。列里是乘过倍率的实收价，基础价与倍率仍在快照里。
	const chargedPrices = chargedUnitPrices(priceSnapshot);
	// PY CostBreakdown（types/utils.py:2771）：cost 计算完成后注入 metadata.cost_breakdown。
	// tool_usage_cost 记录按次计费的直连工具调用固定费用（无此类调用时为 0）。
	// 折扣/保证金仅在命中配置时出现，便于 Logs 页核对"原价 → 折后 → 加价"。
	const hasCostAdjustment = costAdjustment.discountAmount !== 0 || costAdjustment.marginAmount !== 0;
	sanitizedMetadata["cost_breakdown"] = {
		cache_input_cost: cacheInputCost,
		input_cost: inputCost,
		output_cost: outputCost,
		total_cost: spend,
		tool_usage_cost: fixedCost,
		...(priceSnapshot === undefined ? {} : { price_snapshot: priceSnapshot }),
		...(peakPricing === undefined ? {} : { price_tier: peakMultiplier > 1 ? "peak" : "off_peak", price_multiplier: peakMultiplier }),
		...(hasCostAdjustment
			? {
					original_cost: tokenCost.totalCost,
					discount_percent: costAdjustment.discountPercent,
					discount_amount: costAdjustment.discountAmount,
					margin_percent: costAdjustment.marginPercent,
					margin_fixed_amount: costAdjustment.marginFixedAmount,
					margin_total_amount: costAdjustment.marginAmount,
				}
			: {}),
	};

	const metadataSettings = await dbConfigProvider.getEffectiveParam("general_settings");
	const errorInfo = sanitizedMetadata["error_information"] as Record<string, unknown> | undefined;
	const persistedMetadata = projectSpendMetadata(
		{
			...sanitizedMetadata,
			litellm_call_id: logEntry.request_id,
			...(errorInfo
				? {
						normalized_error: {
							error_class: errorInfo["error_class"] ?? errorInfo["error_type"] ?? "provider_error",
							error_code: errorInfo["error_code"] ?? null,
						},
					}
				: {}),
		},
		validateSpendMetadataFields(metadataSettings["spend_logs_metadata_fields"]),
	);
	const insertData: SpendLogInsertValues = {
		request_id: logEntry.request_id,
		call_type: logEntry.call_type || CallType.ACompletion,
		// GAP 9: master key 保护 — 直接明文 master key 转哈希，或在 disable_adding=true 时
		// 写 `"litellm_proxy_master_key"` 别名（对齐 PY spend_tracking_utils.py:55-69）。
		api_key: protectedApiKey,
		spend: spend,
		total_tokens: totalTokens,
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		startTime: requestStartTime,
		endTime: requestEndTime,
		completionStartTime: logEntry.completionStartTime ? new Date(logEntry.completionStartTime) : null,
		model: logEntry.model || "",
		model_group: logEntry.model_group || "",
		// 与日汇总同源的上游事实；Usage/Speed 聚合读这一列，避免逐行解压 proxy JSON。
		// 从实际落库的 proxy（可能已被块编码）取 model，而不是未加工的 logEntry。
		upstream_model: resolveUpstreamModel(storedProxyServerRequest, logEntry.model || ""),
		resolved_model_group: resolvedModelGroup,
		model_id: logEntry.model_id ?? null,
		custom_llm_provider: logEntry.custom_llm_provider ?? extractProvider(logEntry.model),
		api_base: logEntry.api_base ?? null,
		upstream_key_hash: logEntry.upstream_key_hash ?? null,
		user: logEntry.user || "",
		team_id: logEntry.team_id ?? null,
		organization_id: logEntry.organization_id ?? null,

		end_user: logEntry.end_user_id ?? null,

		cache_key: logEntry.cache_key ?? null,
		cache_read_input_tokens: cacheReadTokens,
		cache_creation_input_tokens: cacheCreationTokens,
		// 账单事实的标量投影（见 drizzle/0023）：实收单价与峰谷档位按请求开始时刻冻结。
		unit_prices: chargedPrices ?? null,
		peak_tier: priceSnapshot?.peak?.tier ?? null,

		// PY SpendLogsPayload.cache_hit = str(cache_hit)（spend_tracking_utils.py:432）——
		// Python str(bool) 首字母大写，写 "True"/"False"
		cache_hit: logEntry.cache_hit ? "True" : "False",
		requester_ip_address: logEntry.requester_ip_address ?? null,
		proxy_server_request: storedProxyServerRequest,
		metadata: persistedMetadata,
		// 表头过滤用的冗余列：与 metadata 同源，读取侧据此避免为过滤解压整份 metadata。
		key_alias: filterColumnText(persistedMetadata["user_api_key_alias"]),
		error_code: filterColumnText(errorInfo?.["error_code"]),
		response: blockEncoding === null ? (logEntry.response ?? {}) : (blockEncoding.response ?? {}),
		messages: blockEncoding?.messages ?? logEntry.messages ?? {},

		session_id: logEntry.session_id ?? randomUUID(),
		request_duration_ms: requestDurationMs,
		status: logEntry.status ?? SpendLogStatus.Success,
		request_tags: (logEntry.request_tags ?? logEntry.tags ?? []) as unknown as Record<string, unknown>[],

		agent_id: logEntry.agent_id ?? null,
		mcp_namespaced_tool_name: logEntry.mcp_namespaced_tool_name ?? null,
		endpoint: getDailySpendEndpoint(logEntry) ?? "",
	};

	const reservationStatus = (logEntry.status ?? SpendLogStatus.Success) === SpendLogStatus.Success || spend > 0 ? "settled" : "released";
	let result: SpendLogTrackResult;
	try {
		result = await db.transaction(async (tx) => {
			// 在途行删除放在事务最前：它可能被同一请求的补写阻塞（大行整列重写在途时可达秒级），
			// 放在预算锁与每日汇总更新之后会把这条链路的行锁持有时长一起放大，串行化同 key/user
			// 的全部记账。前置后这次等待不再持有任何预算/汇总行锁。
			await activeRequestRepositoryFor(db).deleteIfSupported(tx, logEntry.request_id);
			// 关联表与 SpendLog 同事务：即使 SpendLog 已存在（重复 request_id），也要补上
			// hash → 账号的归属，否则这一行以后只能按 Unassociated 展示。冲突保留首次归属。
			if (logEntry.upstream_key_hash && logEntry.upstreamAccount) {
				await upstreamKeyAccountRepositoryFor(db).insertIgnore(tx, {
					key_hash: logEntry.upstream_key_hash,
					account_kind: logEntry.upstreamAccount.kind,
					account_id: logEntry.upstreamAccount.id,
					provider: logEntry.upstreamAccount.provider,
				});
			}
			// 块与 SpendLog 行同事务：回滚时不留下无主的块，提交后块立即可被后续请求复用。
			// 分批写入，避免超长会话把绑定参数数量顶到 PostgreSQL 上限；只写判存确认缺失的块。
			await writeSpendLogBlocks(tx, blocksToInsert);
			const inserted = await spendLogRepositoryFor(db).insertIgnore(tx, insertData);
			if (!inserted) {
				// 历史 SpendLog 已经代表另一次已提交 attempt；不得用当前 attempt 的 spend
				// 终结一个来源不明的 reservation。
				return { status: "duplicate" as const, requestId: logEntry.request_id, spend: spend };
			}

			// 终结预留与余额校验合并成一次往返：只有原本仍是 reserved 的行才会被本次更新命中，
			// 没有预留的请求（当前全部按 key 计费且未设 max_budget）因此只付一条空更新的成本，
			// 不再额外读一次。校验在主体 spend 累加前执行，且 SUM 排除本 request_id，语义不变。
			const reservedScopeIds = await spendReservationRepositoryFor(db).finishReserved(
				tx,
				logEntry.request_id,
				reservationStatus,
				reservationStatus === "settled" ? spend : null,
				new Date(),
			);
			if (reservedScopeIds) {
				await spendReservationRepositoryFor(db).assertFits(
					tx,
					reservedScopeIds.map(parseReservationScopeKey),
					spend,
					logEntry.request_id,
				);
			}
			await updateSpendSubjects(tx, logEntry, spend);

			// 使用归一后的字段更新每日汇总，避免 daily 表 prompt_tokens 与 SpendLogs 不一致。
			const normalizedLog: SpendLog = {
				...logEntry,
				prompt_tokens: promptTokens,
				completion_tokens: completionTokens,
				total_tokens: totalTokens,
				cache_creation_input_tokens: cacheCreationTokens,
				cache_read_input_tokens: cacheReadTokens,
				// 与 SpendLog 实际落库的 proxy 保持同一份：日汇总也要从上游正文取模型。
				proxy_server_request: storedProxyServerRequest,
			};
			await upsertDailySpend(tx, "user", logEntry.user ?? null, normalizedLog, spend);
			await upsertDailySpend(tx, "team", logEntry.team_id ?? null, normalizedLog, spend);
			await upsertDailySpend(tx, "organization", logEntry.organization_id ?? null, normalizedLog, spend);
			for (const tag of new Set(logEntry.request_tags ?? logEntry.tags ?? [])) {
				await upsertDailySpend(tx, "tag", tag, normalizedLog, spend);
			}
			await upsertDailySpend(tx, "agent", logEntry.agent_id ?? null, normalizedLog, spend);
			await upsertDailySpend(tx, "end_user", logEntry.end_user_id ?? null, normalizedLog, spend);
			return { status: "committed" as const, requestId: logEntry.request_id, spend: spend };
		});
	} catch (error) {
		try {
			await spendReservationRepositoryFor(db).markReleased(db, logEntry.request_id, new Date());
			await activeRequestRepositoryFor(db).deleteIfSupported(db, logEntry.request_id);
		} catch (releaseError) {
			logger.error("SpendLog 提交失败后清理活跃请求与 reservation 失败", {
				error: releaseError,
				requestId: logEntry.request_id,
			});
		}
		if (error instanceof ApiError) {
			throw error;
		}
		throw ApiError.unavailable("花费账务数据库暂不可用");
	} finally {
		// 无论落账成功、重复还是失败后清理在途行，列表都可能已经变化；通知只负责提示重查。
		publishSpendLogChange();
	}
	// 事务已提交：按主体失效鉴权缓存，让下一次鉴权立即读到刚累加的 spend/预算状态。
	// 不依赖 TTL，避免「刚刚超预算仍被放行」的窗口。
	const projectIdFromMetadata = logEntry.metadata?.["user_api_key_project_id"];
	invalidateAuthCacheForSpendSubjects({
		spend: spend,
		tokenHash: protectedApiKey,
		userId: logEntry.user ?? null,
		teamId: logEntry.team_id ?? null,
		organizationId: logEntry.organization_id ?? null,
		projectId: logEntry.project_id ?? (typeof projectIdFromMetadata === "string" ? projectIdFromMetadata : null),
		endUserId: logEntry.end_user_id ?? null,
	});
	// 事务已提交：把这些块记入进程缓存，后续同会话请求的读与写前判存都能直接命中。
	rememberSpendLogBlocks(blocksToInsert);
	logger.debug(`花费已记录: ${logEntry.request_id} spend=${spend}`);
	return result;
}

/**
 * 计算并设置响应的花费
 *
 * 调用 costPerToken 计算费用并写入 response.usage.cost。
 * 兼容 OpenAI 和 Anthropic 两种字段命名方式。
 *
 * GAP 6: 新增 `customCostPerToken` 参数 — 对齐 PY deployment 级 per-token override。
 *   当 response 上挂载了 `_customCostPerToken`（由 Router 从 deployment.litellm_params 透传），
 *   或调用方显式传入时，costPerToken 走 custom 路径。
 * @param response - ModelResponse 或 ModelResponseStream
 * @param model - 模型名称
 * @param customCostPerToken - 可选 deployment 级 custom_cost_per_token 覆盖
 */
export function calculateAndSetCost(
	response: ModelResponse | ModelResponseStream,
	model: string,
	customCostPerToken?:
		| {
				input_cost_per_token?: number;
				output_cost_per_token?: number;
				cache_creation_input_token_cost?: number;
				cache_read_input_token_cost?: number;
		  }
		| undefined,
): void {
	const usage = (response as ModelResponse).usage as Usage | undefined;
	if (usage === undefined) {
		return;
	}

	// GAP: 用 normalizeUsageForSpend 集中处理 input_tokens / prompt_tokens 等差异，
	// 与 trackSpendLog 入口的转换路径保持一致。
	const normalized = normalizeUsageForSpend(usage as unknown as Record<string, unknown>);
	const promptTokens = normalized?.prompt_tokens ?? usage.prompt_tokens ?? 0;
	const completionTokens = normalized?.completion_tokens ?? usage.completion_tokens ?? 0;
	const cachedTokens = normalized?.cache_read_input_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
	const cacheCreationTokens =
		normalized?.cache_creation_input_tokens ??
		usage.prompt_tokens_details?.cache_creation_tokens ??
		usage.cache_creation_input_tokens ??
		0;
	// DIFF-003: Chat 使用 completion_tokens_details，Responses 使用
	// output_tokens_details；两者都要把 reasoning_tokens 透传到 costPerToken。
	const usageRecord = usage as unknown as Record<string, unknown>;
	const completionDetails = (usageRecord["completion_tokens_details"] ?? usageRecord["output_tokens_details"]) as
		| Record<string, unknown>
		| undefined;
	const reasoningTokens =
		typeof completionDetails?.["reasoning_tokens"] === "number" ? (completionDetails["reasoning_tokens"] as number) : 0;
	// GAP 6: 优先从 response._customCostPerToken 读取（Router 透传），其次用参数显式传入。
	// 批次 9: response._spendInfo.customCostPerToken（model_info/litellm_params 合并价格）
	// 介于两者之间——比 legacy _customCostPerToken（仅 litellm_params.custom_cost_per_token）更完整。
	const spendInfoCustom = (response as unknown as { _spendInfo?: { customCostPerToken?: unknown } })._spendInfo?.customCostPerToken;
	const legacyCustom = (response as unknown as { _customCostPerToken?: unknown })._customCostPerToken;
	const effectiveCustom = customCostPerToken ?? spendInfoCustom ?? legacyCustom;
	const customObj =
		typeof effectiveCustom === "object" && effectiveCustom !== null
			? (effectiveCustom as {
					input_cost_per_token?: number;
					output_cost_per_token?: number;
					cache_creation_input_token_cost?: number;
					cache_read_input_token_cost?: number;
				})
			: undefined;
	// GAP (COST-001): costPerToken 未知模型返回 0,0,0 静默（对齐 PY），无需 try/catch
	const modelCostMapEntry = (response as unknown as { _modelCostMap?: Record<string, unknown> })._modelCostMap;
	const info = (response as unknown as { _spendInfo?: { customLlmProvider?: string; deploymentModel?: string } })._spendInfo;
	const spendInfoProvider = info?.customLlmProvider;
	const { totalCost } = costPerToken(info?.deploymentModel ?? model, promptTokens, completionTokens, cacheCreationTokens, cachedTokens, {
		provider: spendInfoProvider,
		customCostPerToken: customObj,
		modelCostMap: modelCostMapEntry as never,
		// DIFF-003: 透传 reasoning_tokens
		reasoningTokens: reasoningTokens,
	});

	// 折扣/保证金：与落账同口径（provider 来自 Router 透传的 _spendInfo）
	const adjustedCost = adjustCost(totalCost, resolveCostProvider(spendInfoProvider, model), costTrackingConfigService.getSnapshot());

	// 在 usage 上设置 cost
	(usage as Usage & { cost?: number }).cost = adjustedCost.total;
}

/**
 * PY: Inject x-litellm-response-cost header into the Express response (logging middleware).
 * Call this after calculateAndSetCost has set usage.cost.
 * @param res - Express Response object
 * @param cost - total cost to inject
 */
export function injectResponseCostHeader(res: import("express").Response, cost: number): void {
	if (res && !res.headersSent) {
		res.setHeader("x-litellm-response-cost", String(cost));
	}
}

/**
 * 记录一次记账落库的耗时、结果与 token 用量。
 *
 * 记账发生在客户端响应结束之后，因此它的耗时不体现在用户感知延迟里，但会直接决定
 * 「响应已结束、进程仍在忙」的尾部压力：并发高时这段尾部会反压事件循环与连接池，
 * 最终表现为下一个请求的首字变慢。
 * @param logEntry - 花费日志条目
 * @param durationMs - 落库耗时
 * @param ok - 是否成功
 * @param countTokens - 是否累加 token（重复 request_id 不累加，避免用量翻倍）
 */
function recordSpendOutcome(logEntry: SpendLog, durationMs: number, ok: boolean, countTokens: boolean): void {
	spendWriteDuration.observe(durationMs / 1000);
	if (!ok) {
		spendWriteFailuresTotal.inc();
		return;
	}
	if (durationMs > SLOW_SPEND_WRITE_MS) {
		// 记账在客户端响应之后，但并发高时这段尾部会反压事件循环与连接池。
		const trace = currentRequestTrace();
		logger.warn("响应结束后的记账耗时偏长", {
			durationMs: Math.round(durationMs),
			route: trace?.route,
			traceId: trace?.id,
			model: logEntry.model_group ?? logEntry.model,
		});
	}
	if (!countTokens) {
		return;
	}
	const model = logEntry.model_group ?? logEntry.model;
	if (model.length === 0) {
		return;
	}
	const promptTokens = logEntry.prompt_tokens;
	if (typeof promptTokens === "number" && promptTokens > 0) {
		llmTokensTotal.inc({ model: model, kind: "prompt" }, promptTokens);
	}
	const completionTokens = logEntry.completion_tokens;
	if (typeof completionTokens === "number" && completionTokens > 0) {
		llmTokensTotal.inc({ model: model, kind: "completion" }, completionTokens);
	}
}
