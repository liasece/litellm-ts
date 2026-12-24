/**
 * 结算写入：把一条 SpendLog 连同主体累计、日汇总、预留终结与正文块写进同一个事务。
 *
 * 单独拆出来的理由：这里是唯一改变账务事实的地方，事务边界、写前判存、失败补偿与耗时指标
 * 必须一起看才能判断「丢账」与「重复记账」；日志字段形状（SpendLogBuilder）与预算预留
 * （SpendReservationLedger）各自独立演进时，不应顺手改动这里的事务顺序。
 *
 * 日志器名沿用 `SpendTracker`：线上按模块名检索的既有查询与告警要继续命中这些日志。
 */

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import { invalidateAuthCacheForSpendSubjects } from "../../auth/AuthRepositoryCache";
import { ApiError } from "../../core/api/ApiError";
import { dbConfigProvider } from "../../core/config/DbConfigProvider";
import { createModuleLogger } from "../../core/utils/logger";
import { costPerToken, resolvePeakMultiplier } from "../../cost/CostCalculator";
import type { PeakPricingConfig } from "../../types/pricing";
import { adjustCost, costTrackingConfigService, resolveCostProvider } from "../../cost/CostTrackingConfig";
import type * as schema from "../../db/schema";
import { llmTokensTotal, spendWriteDuration, spendWriteFailuresTotal } from "../../observability/MetricCatalog";
import { currentRequestTrace } from "../../observability/RequestTrace";
import type { DailySpendEntry } from "../../repositories/DailySpendRepository";
import type { SpendLogInsertValues } from "../../repositories/SpendLogRepository";
import { parseReservationScopeKey } from "../../repositories/SpendReservationRepository";
import { spendRepositoryFor } from "../../repositories/SpendRepository";
import { spendSettlementRepositoryFor } from "../../repositories/SpendSettlementRepository";
import { upstreamKeyAccountRepositoryFor } from "../../repositories/UpstreamKeyAccountRepository";
import { attachInternalCalls } from "../../repositories/SessionInternalCallRepository";
import { buildSessionPath } from "../sessionBranch";
import { assignSessionBranch } from "../../repositories/SessionBranchRepository";
import { CallType, SpendLogStatus } from "../../types/spend";
import type { SpendLog, SpendLogTrackResult } from "../../types/spend";
import {
	collectSpendLogBlocks,
	prepareSpendLogProxyForStorage,
	rememberSpendLogBlocks,
	selectMissingSpendLogBlocks,
	stripUntrustedBlockRefs,
	shouldDeduplicateSpendLogBlocks,
	writeSpendLogBlocks,
} from "../SpendLogBlocks";
import { projectSpendMetadata, validateSpendMetadataFields } from "../../core/validation/SpendMetadataFields";
import { buildPriceSnapshot, chargedUnitPrices } from "../PriceSnapshot";
import { publishSpendLogChange } from "../spendLogChangeFeed";
import { normalizeUsageForSpend } from "../UsageNormalization";
import { resolveFinalModelGroup } from "../log/SpendLogBuilder";
import { filterColumnText, protectApiKeyForDb, sanitizeSpendLogPayload } from "../log/SpendLogPrivacy";

const logger = createModuleLogger("SpendTracker");

/** 记账耗时超过该值即认为「响应后的尾巴」偏长（毫秒）。 */
const SLOW_SPEND_WRITE_MS = 1_500;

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
		apiKey: protectApiKeyForDb(log.api_key),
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
	await spendRepositoryFor(tx as unknown as NodePgDatabase<typeof schema>).incrementDailySpend(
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
		token: protectApiKeyForDb(log.api_key),
		spend: spend,
		userId: log.user,
		teamId: log.team_id,
		organizationId: log.organization_id,
		projectId: projectId,
		endUserId: log.end_user_id,
	});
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
	const protectedApiKey = protectApiKeyForDb(logEntry.api_key || "");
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
	if (!blockEncoding && "body" in sanitizedProxyServerRequest) {
		sanitizedProxyServerRequest.body = stripUntrustedBlockRefs(sanitizedProxyServerRequest.body);
	}
	const storedProxyServerRequest = (blockEncoding?.proxyServerRequest ?? sanitizedProxyServerRequest) as Record<string, unknown>;
	// 写前判存：跨轮次重发的历史消息块绝大多数已存在，先过滤掉，只把真正新增的块送进事务。
	const blocksToInsert = blockEncoding === null ? [] : await selectMissingSpendLogBlocks(db, blockEncoding.blocks);
	const sourceMetadata = logEntry.metadata ?? {};
	const sanitizedMetadata = sanitizeSpendLogPayload(sourceMetadata) as Record<string, unknown>;
	const sourceUserApiKey = sourceMetadata["user_api_key"];
	if (typeof sourceUserApiKey === "string") {
		sanitizedMetadata["user_api_key"] = protectApiKeyForDb(sourceUserApiKey);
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
	const parentRequestId =
		persistedMetadata.internal_call_type === "builtin_capability" && typeof persistedMetadata.parent_request_id === "string"
			? persistedMetadata.parent_request_id
			: undefined;
	const insertData: SpendLogInsertValues = {
		...(parentRequestId ? { session_kind: "internal" } : {}),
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
		response: blockEncoding === null ? stripUntrustedBlockRefs(logEntry.response ?? {}) : (blockEncoding.response ?? {}),
		messages: blockEncoding?.messages ?? stripUntrustedBlockRefs(logEntry.messages ?? {}),

		session_id: logEntry.session_id ?? randomUUID(),
		branch_id: null,
		request_duration_ms: requestDurationMs,
		status: logEntry.status ?? SpendLogStatus.Success,
		request_tags: (logEntry.request_tags ?? logEntry.tags ?? []) as unknown as Record<string, unknown>[],

		agent_id: logEntry.agent_id ?? null,
		mcp_namespaced_tool_name: logEntry.mcp_namespaced_tool_name ?? null,
		endpoint: getDailySpendEndpoint(logEntry) ?? "",
	};

	// 在事务外归一化消息。会话键沿用落库投影，避免裁剪后产生无法查询的分支。
	const sessionPath = parentRequestId
		? null
		: buildSessionPath(
				{
					request_id: logEntry.request_id,
					groupKey: persistedMetadata.session_group_key,
					status: insertData.status,
					response: logEntry.response,
					call_type: insertData.call_type,
					api_key: protectedApiKey,
					team_id: insertData.team_id,
					organization_id: insertData.organization_id,
					user: insertData.user,
					end_user: insertData.end_user,
					messages: logEntry.messages,
					proxy_server_request: sanitizedProxyServerRequest,
				},
				blockEncoding?.messages,
			);
	const reservationStatus = (logEntry.status ?? SpendLogStatus.Success) === SpendLogStatus.Success || spend > 0 ? "settled" : "released";
	let result: SpendLogTrackResult;
	try {
		result = await db.transaction(async (tx) => {
			// 在途行删除放在事务最前：它可能被同一请求的补写阻塞（大行整列重写在途时可达秒级），
			// 放在预算锁与每日汇总更新之后会把这条链路的行锁持有时长一起放大，串行化同 key/user
			// 的全部记账。前置后这次等待不再持有任何预算/汇总行锁。
			await spendRepositoryFor(db).deleteActiveRequestIfSupported(tx, logEntry.request_id);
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
			// 先用流水主键裁决；冲突正常返回也会提交事务，不能在此之前推进分支。
			const inserted = await spendRepositoryFor(db).insertSpendLog(tx, insertData);
			if (!inserted) {
				// 历史 SpendLog 已经代表另一次已提交 attempt；不得用当前 attempt 的 spend
				// 终结一个来源不明的 reservation。
				return { status: "duplicate" as const, requestId: logEntry.request_id, spend: spend };
			}

			if (parentRequestId) {
				await attachInternalCalls(tx, parentRequestId, [logEntry.request_id]);
			} else if (sessionPath) {
				await assignSessionBranch(tx, logEntry.request_id, sessionPath);
			}

			// 终结预留与余额校验合并成一次往返：只有原本仍是 reserved 的行才会被本次更新命中，
			// 没有预留的请求（当前全部按 key 计费且未设 max_budget）因此只付一条空更新的成本，
			// 不再额外读一次。校验在主体 spend 累加前执行，且 SUM 排除本 request_id，语义不变。
			const reservedScopeIds = await spendRepositoryFor(db).finishSpendReservation(
				tx,
				logEntry.request_id,
				reservationStatus,
				reservationStatus === "settled" ? spend : null,
				new Date(),
			);
			if (reservedScopeIds) {
				await spendRepositoryFor(db).assertSpendReservationFits(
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
			await spendRepositoryFor(db).markSpendReservationReleased(db, logEntry.request_id, new Date());
			await spendRepositoryFor(db).deleteActiveRequestIfSupported(db, logEntry.request_id);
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
