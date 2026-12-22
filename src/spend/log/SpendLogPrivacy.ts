/**
 * 花费日志的隐私边界：主密钥改写、认证头遮蔽、PostgreSQL 文本清理与失败信息投影。
 *
 * 单独拆出来的理由：这些函数只回答「什么内容允许进入可查询的日志表」，与日志字段怎么拼
 * （SpendLogBuilder）、费用怎么算（SpendCost）、账怎么落（SpendSettlementWriter）互不相关。
 * 把边界集中在一个叶子模块，脱敏规则只有一处可改，上报模块调用脱敏时也不必反向依赖记账
 * 编排，依赖方向保持单向。
 *
 * `configureMasterKeyProtection` 目前无调用方，保留给启动配置：进程级配置缺失时仍会回退到
 * 运行时读取的 general_settings，因此服务不调用它也按默认策略工作。
 */

import type { Request } from "express";
import { providerFailureOf } from "../../core/api/ProviderFailure";
import { getConfig } from "../../core/config";
import { dbConfigProvider } from "../../core/config/DbConfigProvider";
import { hashApiKey } from "../../core/utils/crypto";
import { redactSpendLogHeaders } from "../SpendLogBlocks";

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
export function protectApiKeyForDb(rawApiKey: string): string {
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
export function filterColumnText(value: unknown): string | null {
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
	const providerFailure = providerFailureOf(error);
	// LitellmError 家族把 HTTP 等价状态放在 status_code，ApiError 放在 statusCode；
	// 流内结构化失败还可能只由 provider_failure 携带等价状态。只读其中一处会让
	// 同一个 model_unavailable 在异常与日志之间丢失 503，复现「错误信息不全」。
	const statusCode = errorLike.statusCode ?? errorLike.status_code ?? errorLike.status ?? providerFailure?.status;
	const code = typeof errorLike.code === "number" || typeof errorLike.code === "string" ? errorLike.code : providerFailure?.code;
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
		error_stage: typeof errorLike.stage === "string" ? errorLike.stage : (providerFailure?.stage ?? "proxy"),
		...(providerFailure === undefined
			? {}
			: {
					provider: providerFailure.provider,
					error_kind: providerFailure.kind,
					...(providerFailure.upstreamStatus === undefined ? {} : { upstream_status: providerFailure.upstreamStatus }),
					...(providerFailure.code === undefined ? {} : { provider_error_code: providerFailure.code }),
					...(providerFailure.type === undefined ? {} : { provider_error_type: providerFailure.type }),
				}),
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
	readonly status_code?: unknown;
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
			status_code: extra.status_code,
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
		status_code: candidate.status_code,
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
export function attachUpstreamFailureContext(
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
