/**
 * SpendLog 的字段构建：会话身份、请求负载、metadata、上游归属与入口装配。
 *
 * 单独拆出来的理由：故障排查和计费都依赖这一层产出的字段形状，但它既不决定哪些内容可以
 * 落库（那是 SpendLogPrivacy 的边界），也不决定钱怎么算、账怎么落。把这些「从请求上下文
 * 取值并归一为日志字段」的函数放在一起，改字段时不必在记账事务或隐私规则里翻找，日志形状
 * 也只有这一处定义。
 */

import { snapshotFallbackTiming } from "../../observability/FallbackTiming";
import { redactLogUrl } from "../../core/http/LogUrl";
import { geminiSessionMessages, sessionProtocol } from "../sessionProtocol";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { protocolErrorBody } from "../../core/api/ProtocolErrorResponse";
import { mapToApiError } from "../../core/api/ErrorResponseMapper";
import { resolveModelFamily } from "../../shared/ModelFamily";
import { isSubscriptionProvider } from "../../types/providerName";
import { mergeAppliedFeatures, snapshotAppliedFeatures } from "../../router/AppliedFeatures";
import { normalizeRoutingTrace } from "../../router/ModelResolutionTrace";
import {
	describeUpstreamError,
	getRecordedUpstreamErrors,
	getRecordedUpstreamErrorEvents,
	getRecordedUpstreamExchange,
	getRecordedUpstreamIdentity,
} from "../../router/UpstreamExchange";
import type { UpstreamIdentity } from "../../router/UpstreamKeyIdentity";
import type { SpendLog, SpendLogBuildContext, SpendLogsMetadata } from "../../types/spend";
import { SpendLogStatus } from "../../types/spend";
import { stripSpendLogInternalBodyFields } from "../SpendLogBlocks";
import { resolveRequestSessionGroupKey } from "../sessionIdentity";
import { normalizeUsageForSpend } from "../UsageNormalization";
import {
	attachUpstreamFailureContext,
	getFailureErrorInformation,
	getRequesterIpAddress,
	protectApiKeyForDb,
	sanitizeSpendLogHeaders,
	sanitizeSpendLogMessagesPayload,
	sanitizeSpendLogPayload,
	sanitizeSpendLogResponsePayload,
	shouldStorePromptsAndResponsesInSpendLogs,
	shouldStoreUpstreamLogsInSpendLogs,
} from "./SpendLogPrivacy";

/**
 * 为活跃记录与最终 SpendLog 返回同一个请求级 session_id。
 * @param req
 */
export function getOrCreateSpendSessionId(req: Request): string {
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
export function getCanonicalSessionGroupKey(req: Request): string | undefined {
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
		url: redactLogUrl(ctx.proxyServerRequestUrl ?? ctx.req.originalUrl ?? ctx.req.url),
		method: ctx.req.method,
		headers: sanitizeSpendLogHeaders(ctx.req.headers as Record<string, unknown>),
		body: shouldStoreBody ? stripSpendLogInternalBodyFields(sanitizeSpendLogPayload(requestBody)) : {},
		arrival_time: ctx.startTime.toISOString(),
	};
	if (shouldStoreBody && ctx.downstreamError !== undefined) {
		requestShape["downstream_error"] = sanitizeSpendLogResponsePayload(ctx.downstreamError);
	}
	if (shouldStoreUpstreamLogs && !ctx.disableAmbientUpstreamContext) {
		const errors = getRecordedUpstreamErrorEvents();
		if (errors.length > 0) {
			requestShape["upstream_error_events"] = sanitizeSpendLogResponsePayload(errors);
		}
	}
	// 上游详情以请求作用域通道为准：端点显式传入时用传入值，否则读取传输层记录的真实交换。
	// 这样任何中间层重建结果对象都不会让日志丢上游详情。
	const upstreamLogContext =
		ctx.upstreamLogContext ?? (ctx.disableAmbientUpstreamContext === true ? undefined : getRecordedUpstreamExchange());
	if (shouldStoreUpstreamLogs && upstreamLogContext) {
		const upstreamRequest = sanitizeSpendLogPayload({
			...upstreamLogContext.request,
			url: redactLogUrl(upstreamLogContext.request.url),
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
	return protectApiKeyForDb(ctx.auth?.api_key ?? "");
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
	const status = ctx.status ?? (ctx.error ? SpendLogStatus.Failure : SpendLogStatus.Success);
	const fallbackTiming =
		ctx.disableAmbientUpstreamContext === true
			? undefined
			: snapshotFallbackTiming({
					stream: requestBody?.stream === true && ctx.completionStartTime !== null,
					status: status,
				});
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
		...(fallbackTiming === undefined ? {} : { fallback_timing: fallbackTiming }),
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
		status: status,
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
	// HTTP 错误由 registerRoute 在结算后统一发出。已经开始的流只能由写帧处提供真实错误。
	const res = ctx.req.res;
	if (
		ctx.error &&
		status === SpendLogStatus.Failure &&
		ctx.response == null &&
		res &&
		!res.headersSent &&
		!res.destroyed &&
		!ctx.disableAmbientUpstreamContext
	) {
		ctx = { ...ctx, downstreamError: protocolErrorBody(ctx.req, res, mapToApiError(ctx.error)) };
	}
	const downstreamResponse = ctx.response ?? ctx.downstreamError ?? (ctx.error ? mapToApiError(ctx.error).toErrorBody() : undefined);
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
		messages: shouldStoreBody
			? sanitizeSpendLogMessagesPayload(
					sessionProtocol(ctx.callType, { url: ctx.proxyServerRequestUrl ?? ctx.req.originalUrl ?? ctx.req.url }) === "gemini"
						? geminiSessionMessages(ctx.messages)
						: ctx.messages,
				)
			: {},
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
