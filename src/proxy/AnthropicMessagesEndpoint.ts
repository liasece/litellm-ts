import { createImageCompletionHistory } from "../capabilities/ImageCompletionHistory";
import { applyPrivacyMaskingToUpstream } from "../privacy/PrivacyDispatch";
import { privacyScopeTargetOf } from "../privacy/PrivacyScope";
import { stripRoutingMetadata } from "../router/TagRouting";
import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";
import { noteUpstreamFirstChunk } from "../observability/RequestTrace";
import { projectDeepSeekClaudeCodePrefix } from "../providers/DeepSeekAnthropicCache";
import { normalizeAnthropicThinking } from "../providers/AnthropicThinkingCompatibility";
import { backfillAnthropicThinkingHistory } from "../providers/deepseekAnthropicHistory";
import { buildThinkingDowngradedAnthropicBody, isThinkingReplayRejection } from "../router/DeepSeekReasoningReplay";
import { llmThinkingReplayDowngradesTotal } from "../observability/MetricCatalog";
import { startSseKeepalive } from "./SseKeepalive";
import { AnthropicCapabilityStream, hasAnthropicContent } from "./AnthropicCapabilityStream";
/**
 * Anthropic Messages API 原生端点
 *
 * 提供符合 Anthropic Messages API 规格的代理端点：
 * - POST /v1/messages — 转发消息到 Anthropic 兼容 provider，支持流式 SSE 透传
 * - POST /v1/messages/count_tokens — 按实际上游请求形态计数
 *
 * 自定义补丁集成：
 * - Patch 1: UTF-16 代理对清理
 * - Patch 2: Qwen3 reasoning_text 事件处理
 * - Patch 3: Claude Code user_id 标准化
 * - Patch 6+15: message_start 去重
 * - Patch 7: websearch_override_target_model
 * - Patch 8: 访问日志过滤器（src/middleware/AccessLogFilter.ts）— 非 2xx 响应日志
 * - Patch 9: _ensureBlockForItem + tool_use 空名 guard
 * - Patch 10: count_tokens 转发到上游（替代本地估算）
 * - Patch 11: 流式先经 fallback 链建立连接（_openAnthropicStream + AnthropicUpstreamDispatch）
 * - Patch 12: SSE keep-alive ping
 * - Patch 13: Files API 转发（文件上传/列表/下载/删除）
 * - Patch 14: model_group_alias 解析回退（src/router/FallbackHandler.ts）
 * - Patch 16: Batches API 转发（批量消息创建/列表/查询/取消）
 * - Patch 17: body.model 替换（deployment.litellm_params.model 剥离 provider 前缀）+
 *   Router fallback 链重试 + 失败冷却（src/proxy/AnthropicUpstreamDispatch.ts）+
 *   响应 model 改写回原请求 model（非流式 responseData.model / 流式合成 message_start）
 */
import type { Router, Request, Response } from "express";
import { registerRoute } from "../core/api/registerRoute";
import { requestArrivalTime, requestBodyReceivedMs } from "../core/api/RequestArrival";
import { markFirstContentFrame } from "../spend/FirstContentFrame";
import { ApiError } from "../core/api/ApiError";
import { classifyClientError } from "../core/api/ClientErrorCode";
import { createModuleLogger } from "../core/utils/logger";
import { cleanSurrogates } from "../core/utils/text";
import { getConfig } from "../core/config";
import { dbConfigProvider } from "../core/config/DbConfigProvider";
import { buildSpendLogFromRequest, calculateAndSetCost, checkpointActiveRequest, releaseSpend } from "../spend/SpendTracker";
import { queueSpendLog } from "../spend/SpendSettlementQueue";
import { StreamingCheckpointScheduler } from "../spend/StreamingCheckpointScheduler";
import { bindLiveCheckpoint } from "../spend/LiveCheckpointBinding";
import type { StreamingCheckpoint } from "../spend/StreamingCheckpointScheduler";
import { createEndpointSpendLifecycle, reserveEndpointSpend } from "../spend/SpendReservation";
import { runCommonChecks } from "../auth/AuthChecks";
import { CallType, SpendLogStatus } from "../types/spend";
import type { DrizzleDb } from "../core/db/Database";
import type { Router as LiteLLMRouter } from "../router/Router";
import type { ModelResponse } from "../types/openai";
import { ProviderUpstreamError, executeWithFallbackChain, requireUpstreamAttempt, type UpstreamAttempt } from "./AnthropicUpstreamDispatch";
import { buildDeploymentSpendInfo } from "../router/RouterSpendInfo";
import type { DeploymentSpendInfo } from "../types/spendInfo";
import { copyModelResolutionChain, copyRoutingTrace } from "../router/ModelResolutionTrace";
import { createPublishedModelResolutionTrace } from "../router/UpstreamExchange";
import { describeUpstreamErrorBody, executeProviderRequest, isClientAbortError } from "../router/ProviderRequestExecutor";
import { isSubscriptionBridgeUrl } from "../subscriptions/native/bridge";
import {
	buildAnthropicSearchContinuation,
	mergeAgenticLoopUsage,
	executeWebSearchCalls,
	extractAnthropicWebSearchCalls,
	resolveGooglePseSearchConfig,
} from "../websearch/WebSearchInterceptor";
import { applyReasoningEffortOverride } from "../router/ReasoningEffortOverride";
import { prepareAnthropicVisionRequest } from "../capabilities/VisionCapability";
import { prepareAnthropicImageGenerationRequest, resolveImageGenerationCapability } from "../capabilities/ImageGenerationCapability";
import {
	createImageGenerationCapabilityAuditHook,
	createVisionCapabilityAuditHook,
	createWebCapabilityAuditHook,
} from "../capabilities/BuiltinCapabilityAudit";
import { createVisionImageStore } from "../capabilities/VisionImageStore";
import { runAnthropicBuiltinCapabilityAgentLoop } from "../capabilities/BuiltinCapabilityRunner";
import { prepareAnthropicWebRequest } from "../capabilities/WebCapability";
import { createUpstreamLogContext, getUpstreamLogContext, attachUpstreamLogContext } from "../router/UpstreamLogContext";
import type { UpstreamLogContext } from "../types/upstreamLog";

const logger = createModuleLogger("AnthropicMsg");

/** keep-alive ping 间隔（ms） */
const KEEPALIVE_INTERVAL_MS = 2_000;

function isAnthropicVersionRequest(req: Request): boolean {
	return typeof req.headers["anthropic-version"] === "string";
}

function getAnthropicAuxiliaryModel(litellmRouter: LiteLLMRouter): string {
	const deployment = litellmRouter
		.getDeployments()
		.find(
			(candidate) =>
				candidate.litellm_params.custom_llm_provider === "anthropic" || candidate.litellm_params.model.startsWith("anthropic/"),
		);
	if (!deployment) {
		throw ApiError.unavailable("没有可用于 Anthropic 辅助 API 的 deployment");
	}
	return deployment.model_name;
}

function withForwardedQuery(upstreamUrl: string, req: Request): string {
	const source = new URL(req.originalUrl, "http://localhost");
	const target = new URL(upstreamUrl);
	target.search = source.search;
	return target.toString();
}

function getUniformBatchModel(body: Record<string, unknown>): string {
	const requests = body["requests"];
	if (!Array.isArray(requests) || requests.length === 0) {
		throw ApiError.badRequest("requests 字段必须是非空数组");
	}
	const models = new Set<string>();
	for (const item of requests) {
		const params =
			typeof item === "object" && item !== null && typeof item["params"] === "object" && item["params"] !== null
				? (item["params"] as Record<string, unknown>)
				: undefined;
		if (!params || typeof params["model"] !== "string" || params["model"].length === 0) {
			throw ApiError.badRequest("每个 batch request 的 params.model 都必须存在");
		}
		models.add(params["model"]);
	}
	if (models.size !== 1) {
		throw ApiError.badRequest("当前代理要求同一 Message Batch 内所有 params.model 相同");
	}
	return [...models][0]!;
}

function rewriteBatchModels(
	body: Record<string, unknown>,
	upstreamModel: string,
	deployment?: UpstreamAttempt["deployment"],
): Record<string, unknown> {
	return {
		...body,
		requests: (body["requests"] as Array<Record<string, unknown>>).map((item) => ({
			...item,
			params: deployment
				? applyReasoningEffortOverride(
						{ ...(item["params"] as Record<string, unknown>), model: upstreamModel },
						deployment,
						"anthropic",
					)
				: { ...(item["params"] as Record<string, unknown>), model: upstreamModel },
		})),
	};
}

/** 透传给订阅桥的客户端会话/调用方头，用于账号亲和和上游指纹。 */
const ANTHROPIC_FORWARDED_CLIENT_HEADERS: readonly string[] = [
	"user-agent",
	"x-claude-code-session-id",
	"x-client-request-id",
	"x-session-id",
	"session-id",
];

function buildAnthropicUpstreamHeaders(
	baseHeaders: Record<string, string>,
	req: Request,
	requiredBetas: readonly string[] = [],
): Record<string, string> {
	const headers = { ...baseHeaders };
	const version = req.headers["anthropic-version"];
	if (typeof version === "string" && version.length > 0) {
		headers["anthropic-version"] = version;
	}
	const betas = new Set<string>();
	for (const source of [headers["anthropic-beta"], req.headers["anthropic-beta"], ...requiredBetas]) {
		if (typeof source !== "string") {
			continue;
		}
		for (const beta of source.split(",").map((value) => value.trim())) {
			if (beta) {
				betas.add(beta);
			}
		}
	}
	if (betas.size > 0) {
		headers["anthropic-beta"] = [...betas].join(",");
	}
	for (const name of ANTHROPIC_FORWARDED_CLIENT_HEADERS) {
		const value = req.headers[name];
		if (typeof value === "string" && value.length > 0 && headers[name] === undefined) {
			headers[name] = value;
		}
	}
	return headers;
}

function buildAnthropicUpstreamBody(
	body: Record<string, unknown>,
	upstreamModel: string,
	deployment?: UpstreamAttempt["deployment"],
	provider?: UpstreamAttempt["provider"],
): Record<string, unknown> {
	const result: Record<string, unknown> = { ...body, model: upstreamModel };
	for (const internalKey of [
		"api_key",
		"api_base",
		"auth_token",
		"extra_headers",
		"litellm_credential_name",
		"anthropic_version",
		"anthropic_beta",
		"custom_llm_provider",
		"keepalive_seconds",
		"allow_client_keepalive_override",
		"supported_endpoints",
	]) {
		delete result[internalKey];
	}
	const normalized = normalizeAnthropicThinking(
		projectDeepSeekClaudeCodePrefix(
			stripRoutingMetadata(deployment ? applyReasoningEffortOverride(result, deployment, "anthropic") : result),
			upstreamModel,
		),
		upstreamModel,
	);
	// 能力标记挂在 Provider 上：只有要求思考回显的出口才改写，其余出口逐字返回 normalized。
	return provider?.requiresThinkingHistoryEcho?.(upstreamModel) === true ? backfillAnthropicThinkingHistory(normalized) : normalized;
}

/**
 * 本次尝试的 Provider 名，只用于日志与降级指标。
 * @param deployment - 本次尝试的 deployment
 */
function resolveAttemptProviderName(deployment: UpstreamAttempt["deployment"]): string {
	const custom = deployment.litellm_params.custom_llm_provider;
	if (typeof custom === "string" && custom.length > 0) {
		return custom;
	}
	const model = deployment.litellm_params.model;
	if (typeof model === "string") {
		const slash = model.indexOf("/");
		if (slash > 0) {
			return model.slice(0, slash);
		}
	}
	return "unknown";
}

/**
 * 执行一次上游尝试；命中“思考/推理必须回显”的 400 且响应尚未开始时，关闭思考重试一次。
 *
 * 重试发生在同一个 deployment 内，不能等 fallback 链先换供应商：失败的那次已经是
 * DeepSeek 的最后一跳，换供应商就回不到 DeepSeek 了。关闭思考时同时剔除历史里的
 * thinking/redacted_thinking，避免把其他供应商的签名继续发给 DeepSeek。
 * @template T - 上游调用的返回值类型
 * @param attempt - 本次上游尝试
 * @param body - 已构造好的请求体
 * @param execute - 用给定请求体执行上游调用
 * @param context - 请求 id、路由 model 与入口名，用于日志和指标
 */
async function executeAnthropicAttemptWithThinkingDowngrade<T>(
	attempt: UpstreamAttempt,
	body: Record<string, unknown>,
	execute: (body: Record<string, unknown>) => Promise<T>,
	context: { readonly requestId: string | undefined; readonly model: string; readonly route: string },
): Promise<T> {
	try {
		return await execute(body);
	} catch (error) {
		if (!(error instanceof ProviderUpstreamError) || error.status !== 400 || !isThinkingReplayRejection(error)) {
			throw error;
		}
		const downgradedBody = buildThinkingDowngradedAnthropicBody(body);
		if (downgradedBody === undefined) {
			throw error;
		}
		const provider = resolveAttemptProviderName(attempt.deployment);
		llmThinkingReplayDowngradesTotal.inc({ provider: provider, route: context.route });
		logger.warn("上游拒绝思考回显，已关闭思考重试一次", {
			requestId: context.requestId,
			model: context.model,
			upstreamModel: attempt.upstreamModel,
			deployment: attempt.deployment.model_name,
			provider: provider,
			route: context.route,
		});
		return await execute(downgradedBody);
	}
}

/**
 * Prepare the same first upstream request that the built-in capability agent
 * stack would send for an Anthropic Messages call. Token counting must include
 * private instructions and tools injected by the gateway, otherwise clients
 * underestimate the context consumed by the corresponding /v1/messages call.
 * @param litellmRouter
 * @param model
 * @param body
 * @param db
 */
async function prepareAnthropicTokenCountBody(
	litellmRouter: LiteLLMRouter,
	model: string,
	body: Record<string, unknown>,
	db?: DrizzleDb,
): Promise<Record<string, unknown>> {
	const visionImageStore = createVisionImageStore(db);
	const preparedWeb = await prepareAnthropicWebRequest(litellmRouter, model, body);
	let preparedBody = preparedWeb?.body ?? body;
	const preparedVision = await prepareAnthropicVisionRequest(litellmRouter, model, preparedBody, visionImageStore);
	preparedBody = preparedVision?.body ?? preparedBody;
	const preparedImageGeneration = await prepareAnthropicImageGenerationRequest(litellmRouter, model, preparedBody, visionImageStore);
	return preparedImageGeneration?.body ?? preparedBody;
}

// ========== Patch 1: UTF-16 代理对清理 ==========

function sanitizeRequestBody(body: unknown): unknown {
	if (body === null || body === undefined) {
		return body;
	}
	if (typeof body === "string") {
		return cleanSurrogates(body);
	}
	if (Array.isArray(body)) {
		return body.map(sanitizeRequestBody);
	}
	if (typeof body === "object") {
		const obj = body as Record<string, unknown>;
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(obj)) {
			result[key] = sanitizeRequestBody(obj[key]);
		}
		return result;
	}
	return body;
}

// ========== Patch 3: user_id 标准化 ==========

function normalizeUserId(userId: string): string {
	if (userId.startsWith("user|")) {
		return userId.slice(5);
	}
	return userId;
}

// ========== Patch 7: websearch_override_target_model ==========

/**
 * @param t
 */
function _isWebSearchTool(t: unknown): boolean {
	const tool = t as Record<string, unknown> | undefined;
	if (!tool) {
		return false;
	}
	if (
		tool["type"] === "web_search" ||
		tool["type"] === "web_search_20250305" ||
		(typeof tool["type"] === "string" && (tool["type"] as string).startsWith("web_search_"))
	) {
		return true;
	}
	if (tool["name"] === "web_search" || tool["name"] === "litellm_web_search") {
		return true;
	}
	if (tool["type"] === "function") {
		const fn = tool["function"] as Record<string, unknown> | undefined;
		if (fn && (fn["name"] === "web_search" || fn["name"] === "litellm_web_search")) {
			return true;
		}
	}
	return false;
}

/**
 * @param data
 * @param generalSettings
 */
function _applyWebSearchOverrideTargetModel(data: Record<string, unknown>, generalSettings: Record<string, unknown>): void {
	const targetModel = generalSettings["websearch_override_target_model"];
	if (!targetModel || typeof targetModel !== "string") {
		return;
	}
	const tools = data["tools"];
	if (!Array.isArray(tools) || tools.length === 0) {
		return;
	}
	const allWebSearch = tools.every((t) => _isWebSearchTool(t));
	if (!allWebSearch) {
		return;
	}
	const toolChoice = data["tool_choice"];
	if (typeof toolChoice !== "object" || toolChoice === null) {
		return;
	}
	const tc = toolChoice as Record<string, unknown>;
	if (tc["type"] !== "tool" || tc["name"] !== "web_search") {
		return;
	}
	data["model"] = targetModel;
}

// ========== Patch 9: _ensureBlockForItem + tool_use 空名 guard ==========

interface ChunkQueueItem {
	type: string;
	index: number;
	content_block?: Record<string, unknown>;
	delta?: Record<string, unknown>;
}

/**
 * @param chunkQueue
 * @param itemIdToBlockIndex
 * @param currentBlockIndex
 * @param itemId
 * @param blockType
 */
function _ensureBlockForItem(
	chunkQueue: ChunkQueueItem[],
	itemIdToBlockIndex: Map<string, number>,
	currentBlockIndex: { value: number },
	itemId: string | undefined,
	blockType: "text" | "thinking" | "tool_use",
): number {
	if (itemId && itemIdToBlockIndex.has(itemId)) {
		return itemIdToBlockIndex.get(itemId)!;
	}
	// tool_use: 故意跳过 content_block_start 合成（name 不可用，空名会触发 Claude Code 拒绝）
	if (blockType === "tool_use") {
		const idx = currentBlockIndex.value;
		if (itemId) {
			itemIdToBlockIndex.set(itemId, idx);
		}
		return idx;
	}
	// text/thinking: 合成 content_block_start
	const idx = currentBlockIndex.value++;
	if (itemId) {
		itemIdToBlockIndex.set(itemId, idx);
	}
	const contentBlock: Record<string, unknown> =
		blockType === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" };
	chunkQueue.push({ type: "content_block_start", index: idx, content_block: contentBlock });
	return idx;
}

interface NativeStreamAccumulator {
	id?: string;
	type?: string;
	role?: string;
	model?: string;
	content: Map<number, Record<string, unknown>>;
	toolInputJson: Map<number, string>;
	stopReason?: unknown;
	stopSequence?: unknown;
	usage: Record<string, number>;
}

function setNumberField(target: Record<string, number>, source: Record<string, unknown>, field: string): void {
	if (typeof source[field] === "number") {
		target[field] = source[field];
	}
}

function parseSsePayload(chunk: string): Record<string, unknown> | undefined {
	const data = chunk
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map((line) => line.slice(6))
		.join("\n");
	if (!data) {
		return undefined;
	}
	try {
		const payload: unknown = JSON.parse(data);
		return typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

function accumulateNativeStreamEvent(state: NativeStreamAccumulator, payload: Record<string, unknown>): void {
	const type = payload["type"];
	if (type === "message_start") {
		const message = payload["message"] as Record<string, unknown> | undefined;
		if (!message) {
			return;
		}
		for (const field of ["id", "type", "role", "model"] as const) {
			if (typeof message[field] === "string") {
				if (field === "id") {
					state.id ??= message.id as string;
				} else {
					state[field] = message[field];
				}
			}
		}
		const usage = message["usage"] as Record<string, unknown> | undefined;
		if (usage) {
			for (const field of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
				setNumberField(state.usage, usage, field);
			}
		}
		return;
	}
	if (type === "content_block_start" && typeof payload["index"] === "number") {
		const block = payload["content_block"];
		if (typeof block === "object" && block !== null) {
			state.content.set(payload["index"], { ...(block as Record<string, unknown>) });
		}
		return;
	}
	if (type === "content_block_delta" && typeof payload["index"] === "number") {
		const index = payload["index"];
		const delta = payload["delta"] as Record<string, unknown> | undefined;
		const block = state.content.get(index);
		if (!delta || !block) {
			return;
		}
		if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
			block["text"] = `${String(block["text"] ?? "")}${delta["text"]}`;
		} else if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
			block["thinking"] = `${String(block["thinking"] ?? "")}${delta["thinking"]}`;
		} else if (delta["type"] === "signature_delta" && typeof delta["signature"] === "string") {
			block["signature"] = `${String(block["signature"] ?? "")}${delta["signature"]}`;
		} else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
			state.toolInputJson.set(index, `${state.toolInputJson.get(index) ?? ""}${delta["partial_json"]}`);
		}
		return;
	}
	if (type === "content_block_stop" && typeof payload["index"] === "number") {
		const index = payload["index"];
		const partialJson = state.toolInputJson.get(index);
		const block = state.content.get(index);
		if (partialJson !== undefined && block) {
			try {
				block["input"] = JSON.parse(partialJson);
			} catch {
				block["input"] = partialJson;
			}
		}
		return;
	}
	if (type === "message_delta") {
		const delta = payload["delta"] as Record<string, unknown> | undefined;
		if (delta) {
			state.stopReason = delta["stop_reason"];
			state.stopSequence = delta["stop_sequence"];
		}
		const usage = payload["usage"] as Record<string, unknown> | undefined;
		if (usage) {
			for (const field of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
				setNumberField(state.usage, usage, field);
			}
		}
	}
}

function buildNativeStreamResponse(state: NativeStreamAccumulator, requestedModel: string): Record<string, unknown> | undefined {
	if (!state.id && state.content.size === 0) {
		return undefined;
	}
	return {
		id: state.id ?? "",
		type: state.type ?? "message",
		role: state.role ?? "assistant",
		model: requestedModel,
		content: [...state.content.entries()].sort(([left], [right]) => left - right).map(([, block]) => block),
		stop_reason: state.stopReason,
		stop_sequence: state.stopSequence,
		usage: state.usage,
	};
}
// ========== SSE 格式化 ==========

function formatSSE(event: string, data: string): string {
	return `event: ${event}\ndata: ${data}\n\n`;
}

/** Build a protocol-valid Anthropic keep-alive event. */
export function formatAnthropicPingEvent(): string {
	return formatSSE("ping", JSON.stringify({ type: "ping" }));
}

/**
 * 已经通过 Anthropic SSE 转发给客户端的上游错误。
 *
 * 这类错误发生在上游已经返回 HTTP 200 并开始流式响应之后。客户端可以根据
 * `error.type` 决定是否重新发起完整请求；代理不得把随后的正常 EOF 再解释成
 * `message_stop` 缺失，也不得因此触发 deployment 冷却。
 */
class ForwardedAnthropicStreamError extends Error {
	override readonly name = "ForwardedAnthropicStreamError";

	constructor(
		readonly errorType: string,
		message: string,
	) {
		super(`${errorType}: ${message}`);
	}
}

function buildForwardedAnthropicStreamError(payload: Record<string, unknown>): ForwardedAnthropicStreamError {
	const error = payload["error"];
	const errorRecord = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : undefined;
	const errorType = typeof errorRecord?.["type"] === "string" ? errorRecord["type"] : "api_error";
	const message = typeof errorRecord?.["message"] === "string" ? errorRecord["message"] : "Upstream streaming request failed";
	return new ForwardedAnthropicStreamError(errorType, message);
}

// ========== Patch 11: deferred responses stream ==========

/**
 * 从已建立连接的上游 Response 读取 SSE 流的 async generator。
 * 调用方需先通过 _openAnthropicStream 完成连接与状态检查。
 * @param result - 上游 fetch Response（已确认 2xx）
 * @yields {string}
 */
async function* _streamAnthropicSse(result: globalThis.Response): AsyncGenerator<string> {
	const reader = result.body?.getReader();
	if (!reader) {
		throw new Error("Provider stream body is missing");
	}

	const decoder = new TextDecoder();
	let buffer = "";
	const itemIdToBlockIndex = new Map<string, number>();
	const currentBlockIndex = { value: 0 };

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) {
				throw new Error("Provider stream ended before message_stop");
			}

			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";

			for (const line of lines) {
				const trimmed = line.trim();
				if (!trimmed) {
					continue;
				}

				// 解析 SSE 事件
				if (trimmed.startsWith("event: ")) {
					const eventType = trimmed.slice(7);
					// Patch 2: Qwen3 reasoning_text
					if (eventType === "response.reasoning_text.delta" || eventType === "reasoning_summary_text.delta") {
						// 后续 data 行会处理
					}
					continue;
				}

				if (!trimmed.startsWith("data: ")) {
					continue;
				}

				try {
					const payload = JSON.parse(trimmed.slice(6));

					// Patch 2: Qwen3 reasoning_text
					if (payload.type === "response.reasoning_text.delta") {
						const itemId = payload.item_id as string | undefined;
						const pendingStarts: Array<{ type: string; index: number; content_block?: Record<string, unknown> }> = [];
						const blockIdx = _ensureBlockForItem(pendingStarts, itemIdToBlockIndex, currentBlockIndex, itemId, "thinking");
						// Yield any newly synthesized content_block_start so the client
						// knows about the block before receiving deltas for it.
						for (const start of pendingStarts) {
							yield formatSSE("content_block_start", JSON.stringify(start));
						}
						yield formatSSE(
							"content_block_delta",
							JSON.stringify({
								type: "content_block_delta",
								index: blockIdx,
								delta: { type: "thinking_delta", thinking: String(payload.delta ?? "") },
							}),
						);
						continue;
					}

					// Patch 9: content_block_delta 关联 item_id
					if (payload.type === "content_block_delta") {
						const itemId = payload.item_id as string | undefined;
						if (itemId && itemIdToBlockIndex.has(itemId)) {
							payload.index = itemIdToBlockIndex.get(itemId);
						}
					}

					if (payload.type === "content_block_start" && payload.content_block?.type === "tool_use") {
						// Patch 9: tool_use content_block_start — 检查空名
						if (!payload.content_block.name) {
							payload.content_block.name = "__unnamed__";
						}
					}

					// 重新序列化 — 保持 payload.type 作为 SSE event name
					const eventType = typeof payload.type === "string" ? payload.type : "message";
					yield formatSSE(eventType, JSON.stringify(payload));
					// Anthropic 允许在 HTTP 200 流中发送 error 事件。error 与
					// message_stop 都是终态；error 后上游直接 EOF 是正常错误流结束，
					// 不能再合成第二个 "ended before message_stop" 错误。
					if (eventType === "message_stop" || eventType === "error") {
						return;
					}
				} catch (error) {
					throw new Error("Provider 返回 malformed SSE event", { cause: error });
				}
			}
		}
	} finally {
		reader.releaseLock();
	}
}

/**
 * 建立上游流式连接：fetch 并检查状态码，成功返回 SSE generator。
 * 连接失败 / 非 2xx 抛 ProviderUpstreamError（供 fallback 链重试下一 deployment）。
 * @param attempt - 当前上游 deployment 与请求信息
 * @param body - 转发请求体（model 已替换为上游 model 名）
 * @param signal - 客户端取消信号
 * @param onResponse - Optional callback receiving sanitized upstream metadata
 */
async function _openAnthropicStream(
	attempt: UpstreamAttempt,
	body: Record<string, unknown>,
	signal: AbortSignal,
	onResponse?: (context: UpstreamLogContext) => void,
): Promise<AsyncGenerator<string>> {
	const timeoutSec = attempt.deployment.litellm_params.stream_timeout ?? attempt.deployment.litellm_params.timeout;
	// 原生 Anthropic 透传：deployment 已确定，发往上游前按生效范围脱敏。
	applyPrivacyMaskingToUpstream(body, privacyScopeTargetOf(attempt.deployment), "anthropic");
	const request = {
		url: attempt.upstreamUrl,
		method: "POST" as const,
		headers: { ...attempt.upstreamHeaders, "Content-Type": "application/json" },
		body: body,
		model: attempt.upstreamModel,
		stream: true,
	};
	onResponse?.(createUpstreamLogContext(request, undefined, undefined, attempt.deployment));
	const execution = await executeProviderRequest(request, {
		readJson: false,
		signal: signal,
		timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
	});
	const result = execution.response;
	onResponse?.(createUpstreamLogContext(request, result, execution.body, attempt.deployment));

	if (!result.ok) {
		// executeProviderRequest 在 readJson:false 且非 2xx 时已消费响应体（execution.body），
		// 再次读取同一个 Response 会抛 "Body has already been read" 并被 catch 吞成空字符串，
		// 导致上游错误正文全部丢失。必须复用 execution.body。
		const errBody = describeUpstreamErrorBody(execution.body);
		throw new ProviderUpstreamError(
			result.status,
			`Provider 返回错误 (${result.status}): ${redactConfiguredSecrets(errBody, { ...attempt.deployment.litellm_params, ...attempt.upstreamHeaders }).slice(0, 200)}`,
		);
	}

	return _streamAnthropicSse(result);
}

// ========== 端点注册 ==========

/**
 * @param router
 * @param litellmRouter
 * @param _requireAuth
 * @param db
 */
export function registerAnthropicMessagesEndpoints(
	router: Router,
	litellmRouter: LiteLLMRouter,
	_requireAuth?: (req: Request, res: Response, next: () => void) => void,
	db?: DrizzleDb,
): void {
	logger.info("注册 Anthropic Messages API 端点");

	// POST /v1/messages
	registerRoute(router, { method: "post", path: "/v1/messages" }, async (req, res) => {
		if (res.headersSent) {
			return;
		}

		// 记账与 Dashboard TTFT 的起点：请求到达代理的时刻（含 body 解析、鉴权与费用预留）。
		const startTime = requestArrivalTime(req);
		// PY litellm_overhead_time_ms 基准：请求进入代理的时间，与记账起点保持一致
		const requestArrivalTimeMs = startTime.getTime();
		// 到达→body 解析完成：这段是客户端上传与 JSON 解析，与代理自己的前置工作分开记账
		const bodyReceivedMs = requestBodyReceivedMs(req);

		let cleanBody = sanitizeRequestBody(req.body) as Record<string, unknown>;
		if (!cleanBody) {
			throw ApiError.badRequest("请求体为空");
		}
		const originalRequestBody = structuredClone(cleanBody) as Record<string, unknown>;
		const originalMessages = originalRequestBody["messages"];

		const requestedModel = cleanBody.model as string | undefined;
		if (!requestedModel) {
			throw ApiError.badRequest("缺少 model 字段");
		}

		// GAP 7: Anthropic Messages 端点也需要走授权检查（blocked/expires/budget/
		// soft_budget/parallel/team model access），对齐 PY `user_api_key_auth()` 统一入口
		// （user_api_key_auth.py:1354 `_virtual_key_soft_budget_check`）。
		// ChatCompletions 端点已调用 runCommonChecks；此前 Anthropic 端点绕过整套检查。
		// 授权检查用原请求 model（PY：auth 依赖注入先于 websearch override 执行）。
		if (req.auth) {
			runCommonChecks(req.auth, requestedModel);
		}

		const publicHistory = Array.isArray(originalMessages) ? (originalMessages as Array<Record<string, unknown>>) : [];
		const imageHistory = createImageCompletionHistory(db, req, "anthropic", publicHistory);
		if (imageHistory) {
			cleanBody = { ...cleanBody, messages: await imageHistory.restore() };
		}

		// Patch 7: websearch override。仅该读取路径叠加 DB 覆盖，避免改变其他静态配置消费者。
		const generalSettings = {
			...(getConfig().generalSettings as unknown as Record<string, unknown>),
			...(await dbConfigProvider.getParam("general_settings")),
		};
		_applyWebSearchOverrideTargetModel(cleanBody, generalSettings);

		// Patch 3: user_id 标准化
		if (typeof cleanBody.metadata === "object" && cleanBody.metadata !== null) {
			const meta = cleanBody.metadata as Record<string, unknown>;
			if (typeof meta.user_id === "string") {
				meta.user_id = normalizeUserId(meta.user_id);
			}
		}

		// 路由 model：websearch override 之后（对齐 PY common_request_processing 顺序：
		// override 改写 data["model"] 后才调 router）。spend / 响应 model 改写仍用 requestedModel。
		const model = cleanBody.model as string;
		const visionImageStore = createVisionImageStore(db);
		const preparedWeb = await prepareAnthropicWebRequest(litellmRouter, model, cleanBody);
		const preparedVision = await prepareAnthropicVisionRequest(litellmRouter, model, preparedWeb?.body ?? cleanBody, visionImageStore);
		const imageGenerationBinding = await resolveImageGenerationCapability(litellmRouter, model);
		const stream = cleanBody.stream === true;
		const requestApiKey = cleanBody["api_key"] as string | undefined;
		const requestAnthropicVersion = cleanBody["anthropic_version"] as string | undefined;
		const auth = req.auth;
		const webSearchAbortController = new AbortController();
		const abortWebSearch = (): void => {
			// 正常写完响应后 close 也会触发；此时中止会把成功请求误记成 AbortError 失败。
			if (res.writableEnded || res.writableFinished) {
				return;
			}
			// 带上中止来源，失败 SpendLog 才能区分「客户端断开」与上游故障。
			webSearchAbortController.abort(new DOMException(`客户端在响应完成前断开连接（/v1/messages）`, "AbortError"));
		};
		req.once("aborted", abortWebSearch);
		res.once("close", abortWebSearch);
		const spendReservation = await reserveEndpointSpend(db, litellmRouter, req, model, cleanBody, {
			callType: CallType.AMessages,
			// 在途行与最终 SpendLog 共用到达时刻，避免「进行中」与落账后的 TTFT 跳变。
			startTime: startTime,
		});
		const spendRequestId = spendReservation?.requestId;
		const spendLifecycle = createEndpointSpendLifecycle(spendReservation);
		const visionAudit = createVisionCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
		const imageGenerationAudit = createImageGenerationCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
		const webAudit = createWebCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
		const modelResolutionTrace = createPublishedModelResolutionTrace();

		try {
			spendLifecycle.markProviderStarted();
			if (stream) {
				const streamAccumulator: NativeStreamAccumulator = { content: new Map(), toolInputJson: new Map(), usage: {} };
				// capability 分支（vision/web 等）会在 agent loop 每轮用新的 accumulator 流式累积，
				// 因此 scheduler 通过可变引用读取「当前正在累积」的 accumulator。
				let currentAccumulator: NativeStreamAccumulator = streamAccumulator;
				// 上游上下文在流式过程中通过 _openAnthropicStream 回调设置；提前声明供 serialize 闭包读取，
				// 使进行中请求的日志详情也能展示 Upstream 请求/响应。
				let upstreamLogContext: UpstreamLogContext | undefined;
				const checkpointRequestId = spendRequestId;
				const checkpointDb = db;
				let streamingCheckpointScheduler: StreamingCheckpointScheduler<StreamingCheckpoint> | undefined;
				if (checkpointRequestId !== undefined && checkpointDb !== undefined) {
					streamingCheckpointScheduler = new StreamingCheckpointScheduler<StreamingCheckpoint>(
						bindLiveCheckpoint<StreamingCheckpoint>(
							checkpointRequestId,
							() => {
								const response = buildNativeStreamResponse(currentAccumulator, requestedModel);
								const inputTokens = currentAccumulator.usage["input_tokens"] ?? 0;
								const outputTokens = currentAccumulator.usage["output_tokens"] ?? 0;
								if (response === undefined && inputTokens === 0 && outputTokens === 0) {
									return null;
								}
								return {
									protocol: "anthropic_messages",
									state: "in_progress",
									response: response ?? null,
									usage:
										inputTokens > 0 || outputTokens > 0
											? {
													prompt_tokens: inputTokens,
													completion_tokens: outputTokens,
													total_tokens: inputTokens + outputTokens,
												}
											: null,
									upstream_request: (upstreamLogContext?.request ?? null) as Record<string, unknown> | null,
									upstream_response: (upstreamLogContext?.response ?? null) as Record<string, unknown> | null,
								};
							},
							(checkpoint) => checkpointActiveRequest(checkpointDb, checkpointRequestId, checkpoint, "streaming_execution"),
						),
					);
				}
				let streamError: unknown;
				let completionStartTime: Date | undefined;
				// 批次 9: 记录实际成功的上游 attempt（spend 归因用）
				let executedAttempt: UpstreamAttempt | undefined;
				// metadata.attempted_retries 数据源：fallback 链跳数回写
				const streamFallbackStats = {
					fallbackDepth: 0,
					fallbackModels: [] as string[],
					modelResolutionTrace: modelResolutionTrace,
				};
				// PY litellm_overhead_time_ms：请求进入→上游发起前的代理层开销
				const streamOverheadTimeMs = Date.now() - requestArrivalTimeMs;
				if (preparedVision || preparedWeb || imageGenerationBinding) {
					const publicStream = new AnthropicCapabilityStream(res, requestedModel, () => {
						completionStartTime ??= markFirstContentFrame(req);
					});
					try {
						const completeNative = (body: Record<string, unknown>) => {
							const publishedBeforeTurn = publicStream.publishedCount;
							return executeWithFallbackChain(
								litellmRouter,
								model,
								requestApiKey,
								requestAnthropicVersion,
								async (attempt) => {
									return executeAnthropicAttemptWithThinkingDowngrade(
										attempt,
										buildAnthropicUpstreamBody(body, attempt.upstreamModel, attempt.deployment, attempt.provider),
										async (upstreamBody) => {
											const upstreamHeaders = buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req);
											const opened = await _openAnthropicStream(
												{ ...attempt, upstreamHeaders: upstreamHeaders },
												upstreamBody,
												webSearchAbortController.signal,
												(context) => {
													upstreamLogContext = context;
												},
											);
											executedAttempt = attempt;
											// capability agent loop 每轮的主模型调用改为真流式（对齐真正的流式分支）：边累积边
											// checkpoint，使「进行中」时也能看到主模型的流式中间响应；流结束后 buildNativeStreamResponse
											// 返回完整响应供 agent loop 决策（解析 tool_use 判断是否继续下一轮）。
											const accumulator: NativeStreamAccumulator = {
												content: new Map(),
												toolInputJson: new Map(),
												usage: {},
											};
											currentAccumulator = accumulator;
											const forwardPublicContent = publicStream.beginAttempt();
											for await (const sseChunk of opened) {
												const payload = parseSsePayload(sseChunk);
												if (payload?.["type"] === "error") {
													const forwardedError = buildForwardedAnthropicStreamError(payload);
													throw attachUpstreamLogContext(
														new ProviderUpstreamError(502, forwardedError.message),
														upstreamLogContext,
													);
												}
												if (payload) {
													accumulateNativeStreamEvent(accumulator, payload);
													forwardPublicContent(payload, accumulator.content, accumulator.usage);
													streamingCheckpointScheduler?.onChunk();
												}
											}
											const responseData = buildNativeStreamResponse(accumulator, attempt.upstreamModel);
											if (!responseData) {
												throw attachUpstreamLogContext(
													new ProviderUpstreamError(502, "Provider 流式响应未产生有效内容"),
													upstreamLogContext,
												);
											}
											Object.defineProperty(responseData, "_spendInfo", {
												value: buildDeploymentSpendInfo(attempt.deployment, attempt.upstreamUrl),
												enumerable: false,
												configurable: true,
											});
											return attachUpstreamLogContext(responseData, upstreamLogContext);
										},
										{ requestId: spendRequestId, model: model, route: "/v1/messages" },
									);
								},
								{ stats: streamFallbackStats, canReplay: () => publicStream.publishedCount === publishedBeforeTurn },
							);
						};
						const agentResult = await runAnthropicBuiltinCapabilityAgentLoop(litellmRouter, model, cleanBody, completeNative, {
							visionAudit: visionAudit,
							imageGenerationAudit: imageGenerationAudit,
							imageHistory: imageHistory,
							webAudit: webAudit,
							visionImageStore: visionImageStore,
							preparedWeb: preparedWeb,
						});
						cleanBody = agentResult.body;
						const finalResponse = publicStream.publicResponse(agentResult.response);
						await imageHistory?.bind(finalResponse);
						const spendInfo = executedAttempt
							? buildDeploymentSpendInfo(executedAttempt.deployment, executedAttempt.upstreamUrl)
							: undefined;
						calculateAndSetCost(finalResponse as unknown as ModelResponse, requestedModel, spendInfo?.customCostPerToken);
						publicStream.finish(finalResponse);
						res.end();
						const streamEndTime = new Date();
						await streamingCheckpointScheduler?.dispose();
						if (db && auth && spendRequestId) {
							const spendLog = await buildSpendLogFromRequest({
								req: req,
								auth: auth,
								requestId: spendRequestId,
								callType: CallType.AMessages,
								model: requestedModel,
								modelGroup: requestedModel,
								modelId: spendInfo?.modelId,
								customLlmProvider: spendInfo?.customLlmProvider,
								apiBase: spendInfo?.apiBase,
								customCostPerToken: spendInfo?.customCostPerToken,
								deploymentModel: spendInfo?.deploymentModel,
								litellmOverheadTimeMs: streamOverheadTimeMs,
								litellmBodyReceivedMs: bodyReceivedMs,
								attemptedRetries: streamFallbackStats.fallbackDepth,
								maxRetries: litellmRouter.maxFallbacks,
								fallbackModels: streamFallbackStats.fallbackModels,
								modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
								routingTrace: copyRoutingTrace(modelResolutionTrace),
								startTime: startTime,
								endTime: streamEndTime,
								completionStartTime: completionStartTime ?? null,
								messages: originalMessages,
								proxyServerRequestBody: originalRequestBody,
								response: finalResponse,
								upstreamLogContext: upstreamLogContext,
								usage: finalResponse["usage"] as Record<string, unknown> | undefined,
								status: SpendLogStatus.Success,
							});
							await spendLifecycle.finalize(() => queueSpendLog(db, spendLog).then(() => undefined));
						}
						return;
					} catch (error) {
						await streamingCheckpointScheduler?.dispose();
						if (db && auth && spendRequestId) {
							await spendLifecycle.finalize(async () =>
								queueSpendLog(
									db,
									await buildSpendLogFromRequest({
										req: req,
										auth: auth,
										requestId: spendRequestId,
										callType: CallType.AMessages,
										model: requestedModel,
										modelGroup: requestedModel,
										startTime: startTime,
										endTime: new Date(),
										completionStartTime: completionStartTime ?? null,
										response:
											publicStream.publishedCount > 0
												? publicStream.publicResponse({ type: "message", role: "assistant" })
												: undefined,
										messages: originalMessages,
										proxyServerRequestBody: originalRequestBody,
										error: error,
										upstreamLogContext: getUpstreamLogContext(error) ?? upstreamLogContext,
										status: SpendLogStatus.Failure,
										attemptedRetries: streamFallbackStats.fallbackDepth,
										maxRetries: litellmRouter.maxFallbacks,
										fallbackModels: streamFallbackStats.fallbackModels,
										modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
										routingTrace: copyRoutingTrace(modelResolutionTrace),
									}),
								).then(() => undefined),
							);
						}
						throw error;
					}
				}

				// 先经 fallback 链建立上游连接：失败时响应头未发送，
				// 由 registerRoute 返回标准 HTTP 错误（对齐 PY 全部 deployment 失败时的行为）；
				// body.model 逐次替换为当前 deployment 剥离 provider 前缀后的上游 model 名。
				let anthropicStream: AsyncGenerator<string>;
				try {
					anthropicStream = await executeWithFallbackChain(
						litellmRouter,
						model,
						requestApiKey,
						requestAnthropicVersion,
						(attempt) =>
							executeAnthropicAttemptWithThinkingDowngrade(
								attempt,
								buildAnthropicUpstreamBody(cleanBody, attempt.upstreamModel, attempt.deployment, attempt.provider),
								async (upstreamBody) => {
									const upstreamHeaders = buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req);
									const opened = _openAnthropicStream(
										{ ...attempt, upstreamHeaders: upstreamHeaders },
										{ ...upstreamBody },
										webSearchAbortController.signal,
										(context) => {
											upstreamLogContext = context;
										},
									);
									executedAttempt = attempt;
									return opened;
								},
								{ requestId: spendRequestId, model: model, route: "/v1/messages" },
							),
						{ stats: streamFallbackStats },
					);
				} catch (error) {
					if (db && auth && spendRequestId) {
						try {
							await spendLifecycle.finalize(async () =>
								queueSpendLog(
									db,
									await buildSpendLogFromRequest({
										req: req,
										auth: auth,
										requestId: spendRequestId,
										callType: CallType.AMessages,
										model: requestedModel,
										modelGroup: requestedModel,
										startTime: startTime,
										endTime: new Date(),
										messages: originalMessages,
										proxyServerRequestBody: originalRequestBody,
										error: error,
										upstreamLogContext: getUpstreamLogContext(error) ?? upstreamLogContext,
										status: SpendLogStatus.Failure,
										modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
										routingTrace: copyRoutingTrace(modelResolutionTrace),
										attemptedRetries: streamFallbackStats.fallbackDepth,
										maxRetries: litellmRouter.maxFallbacks,
										fallbackModels: streamFallbackStats.fallbackModels,
									}),
								).then(() => undefined),
							);
						} catch (accountingError) {
							logger.error("Anthropic 上游连接失败后的花费账务提交失败", {
								accountingError: accountingError,
								requestId: spendRequestId,
							});
							try {
								await releaseSpend(db, spendRequestId);
							} catch (releaseError) {
								logger.error("Anthropic 上游连接失败后释放 reservation 失败", {
									error: releaseError,
									requestId: spendRequestId,
								});
							}
						}
					}
					throw error;
				}

				// Patch 12: SSE keep-alive
				if (!res.headersSent) {
					res.writeHead(200, {
						"Content-Type": "text/event-stream",
						"Cache-Control": "no-cache",
						Connection: "keep-alive",
						"X-Accel-Buffering": "no",
					});
				}

				let messageStarted = false;
				const stopKeepalive = await startSseKeepalive(
					req,
					res,
					executedAttempt?.deployment,
					"anthropic",
					KEEPALIVE_INTERVAL_MS / 1000,
				);

				try {
					// 对外保留上游 message_start 的完整 usage，只改写 id/model，避免泄露
					// deployment model，同时保证客户端看到真实 input_tokens。
					const syntheticMsgId = `msg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
					streamAccumulator.id = syntheticMsgId;
					for await (let sseChunk of anthropicStream) {
						const payload = parseSsePayload(sseChunk);
						if (payload?.["type"] === "error") {
							// 原始 error 事件已经是客户端可观察到的终态。记录请求失败，
							// 但不调用 recordDeploymentFailure：客户端可重试的流内错误
							// 不应把 deployment 放入全局 cooldown。
							const forwardedError = buildForwardedAnthropicStreamError(payload);
							streamError = forwardedError;
							logger.warn("上游返回 Anthropic 流式错误，已原样转发且未触发 deployment 冷却", {
								errorType: forwardedError.errorType,
							});
						} else if (payload?.["type"] === "message_start") {
							if (messageStarted) {
								throw new Error("Provider stream emitted duplicate message_start");
							}
							const message = payload["message"];
							if (typeof message !== "object" || message === null) {
								throw new Error("Provider 返回 malformed message_start event");
							}
							const messageRecord = message as Record<string, unknown>;
							messageRecord["id"] = syntheticMsgId;
							messageRecord["model"] = requestedModel;
							sseChunk = formatSSE("message_start", JSON.stringify(payload));
							messageStarted = true;
						} else if (!messageStarted && payload?.["type"] === "ping") {
							continue;
						} else if (!messageStarted) {
							throw new Error("Provider stream did not begin with message_start");
						}
						if (payload) {
							accumulateNativeStreamEvent(streamAccumulator, payload);
							streamingCheckpointScheduler?.onChunk();
						}
						noteUpstreamFirstChunk();
						res.write(sseChunk);
						if (payload && hasAnthropicContent(payload) && !res.destroyed) {
							completionStartTime ??= markFirstContentFrame(req);
						}
					}
				} catch (err) {
					streamError = err;
					// SSE 已开始后失败只能以 error 事件收尾，type 是下游判断可重试性（尤其 429
					// 限流退避）的唯一依据，按真实错误分类而不是统一 api_error。
					res.write(
						formatSSE(
							"error",
							JSON.stringify({
								type: "error",
								error: { type: classifyClientError(err).anthropicType, message: String(err) },
							}),
						),
					);
					// 客户端主动断开（取消、关页、超时）不是本服务的逻辑错误，降到 info；
					// 其余（上游流损坏、SSE 协议异常）仍按 error 记录。
					if (isClientAbortError(err)) {
						logger.info("客户端在响应完成前断开连接，流式响应提前结束", { error: String(err) });
					} else {
						logger.error("流式响应错误", { error: String(err) });
					}
				} finally {
					stopKeepalive();
					res.end();
					const streamEndTime = new Date();
					await streamingCheckpointScheduler?.dispose();

					// 即使无 usage 也提交零费用失败/成功日志，确保 reservation 不会遗留。
					if (db && auth && spendRequestId) {
						const response = buildNativeStreamResponse(streamAccumulator, requestedModel);
						// 批次 9: 实际执行 deployment 的 spend 归因（provider/api_base/model_id/model_info 价格）
						const spendInfo: DeploymentSpendInfo | undefined = executedAttempt
							? buildDeploymentSpendInfo(executedAttempt.deployment, executedAttempt.upstreamUrl)
							: undefined;
						const spendLog = await buildSpendLogFromRequest({
							req: req,
							auth: auth,
							requestId: spendRequestId,
							callType: CallType.AMessages,
							model: requestedModel,
							// PY: model_group=原请求逻辑模型名（fallback 时仍为原请求名）
							modelGroup: requestedModel,
							modelId: spendInfo?.modelId,
							customLlmProvider: spendInfo?.customLlmProvider,
							apiBase: spendInfo?.apiBase,
							customCostPerToken: spendInfo?.customCostPerToken,
							deploymentModel: spendInfo?.deploymentModel,
							litellmOverheadTimeMs: streamOverheadTimeMs,
							litellmBodyReceivedMs: bodyReceivedMs,
							attemptedRetries: streamFallbackStats.fallbackDepth,
							maxRetries: litellmRouter.maxFallbacks,
							fallbackModels: streamFallbackStats.fallbackModels,
							modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
							routingTrace: copyRoutingTrace(modelResolutionTrace),
							startTime: startTime,
							endTime: streamEndTime,
							completionStartTime: completionStartTime ?? null,
							messages: originalMessages,
							proxyServerRequestBody: originalRequestBody,
							response: response,
							upstreamLogContext: upstreamLogContext,
							usage: streamAccumulator.usage,
							error: streamError,
							status: streamError === undefined ? SpendLogStatus.Success : SpendLogStatus.Failure,
						});
						try {
							await spendLifecycle.finalize(() => queueSpendLog(db, spendLog).then(() => undefined));
						} catch (accountingError) {
							// SSE headers 已发送，无法改写为 503；记录错误供账务补偿处理。
							logger.error("Anthropic 流式花费账务提交失败", {
								error: accountingError,
								requestId: spendRequestId,
							});
							if (streamError !== undefined) {
								await releaseSpend(db, spendRequestId).catch((releaseError: unknown) => {
									logger.error("Anthropic 流式 Provider 失败后释放 reservation 失败", {
										error: releaseError,
										requestId: spendRequestId,
									});
								});
							}
						}
					}
				}
				return;
			}

			// PY: record startTime at request start for non-streaming；起点统一为请求到达时刻
			// 批次 9: 记录实际成功的上游 attempt（spend 归因用）
			let executedNsAttempt: UpstreamAttempt | undefined;
			// PY 非流式 completionStartTime：上游响应返回（body 解析完成）的时间点，
			// TTFT = completionStartTime - startTime（含输入处理与排队时长）
			let nsCompletionStartTime: Date | undefined;
			// 非流式响应 — 经 fallback 链直连上游；body.model 逐次替换为上游 model 名
			// metadata.attempted_retries 数据源：fallback 链跳数回写
			const nsFallbackStats = { fallbackDepth: 0, fallbackModels: [] as string[], modelResolutionTrace: modelResolutionTrace };
			// PY litellm_overhead_time_ms：请求进入→上游发起前的代理层开销
			const nsOverheadTimeMs = Date.now() - requestArrivalTimeMs;
			let upstreamLogContext: UpstreamLogContext | undefined;
			let responseData: Record<string, unknown>;
			let initialNsResponse: Record<string, unknown> | undefined;
			let usageCalculated = false;
			try {
				const completeNative = (body: Record<string, unknown>) =>
					executeWithFallbackChain(
						litellmRouter,
						model,
						requestApiKey,
						requestAnthropicVersion,
						async (attempt) => {
							return executeAnthropicAttemptWithThinkingDowngrade(
								attempt,
								buildAnthropicUpstreamBody(body, attempt.upstreamModel, attempt.deployment, attempt.provider),
								async (upstreamBody) => {
									const timeoutSec = attempt.deployment.litellm_params.timeout;
									const upstreamRequest = {
										url: attempt.upstreamUrl,
										method: "POST" as const,
										headers: {
											...buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req),
											"Content-Type": "application/json",
										},
										body: upstreamBody,
										model: attempt.upstreamModel,
									};
									applyPrivacyMaskingToUpstream(
										upstreamRequest.body,
										privacyScopeTargetOf(attempt.deployment),
										"anthropic",
									);
									upstreamLogContext = createUpstreamLogContext(
										upstreamRequest,
										undefined,
										undefined,
										attempt.deployment,
									);
									const execution = await executeProviderRequest(upstreamRequest, {
										readJson: false,
										signal: webSearchAbortController.signal,
										timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
									});
									const result = execution.response;
									if (!result.ok) {
										// 响应体已在 executeProviderRequest 内被读取，复用 execution.body 避免二次读流。
										const errBody = describeUpstreamErrorBody(execution.body);
										upstreamLogContext = createUpstreamLogContext(
											upstreamRequest,
											result,
											{ raw: errBody },
											attempt.deployment,
										);
										throw attachUpstreamLogContext(
											new ProviderUpstreamError(
												result.status,
												`Provider 返回错误 (${result.status}): ${redactConfiguredSecrets(errBody, { ...attempt.deployment.litellm_params, ...attempt.upstreamHeaders }).slice(0, 200)}`,
											),
											upstreamLogContext,
										);
									}
									executedNsAttempt = attempt;
									const responseData = (await result.json()) as Record<string, unknown>;
									// 非流式没有「首 token 写回下游」：completionStartTime 取响应完整可用的时刻，
									// TTFT 因此等于端到端耗时（对齐 PY 非流式口径）。记录即补写在途行。
									nsCompletionStartTime = markFirstContentFrame(req);
									upstreamLogContext = createUpstreamLogContext(
										upstreamRequest,
										result,
										responseData,
										attempt.deployment,
									);
									Object.defineProperty(responseData, "_spendInfo", {
										value: buildDeploymentSpendInfo(attempt.deployment, attempt.upstreamUrl),
										enumerable: false,
										configurable: true,
									});
									return attachUpstreamLogContext(responseData, upstreamLogContext);
								},
								{ requestId: spendRequestId, model: model, route: "/v1/messages" },
							);
						},
						{ stats: nsFallbackStats },
					);
				if (preparedVision || preparedWeb || imageGenerationBinding) {
					const capabilityResult = await runAnthropicBuiltinCapabilityAgentLoop(litellmRouter, model, cleanBody, completeNative, {
						visionAudit: visionAudit,
						imageGenerationAudit: imageGenerationAudit,
						imageHistory: imageHistory,
						webAudit: webAudit,
						visionImageStore: visionImageStore,
						preparedWeb: preparedWeb,
					});
					responseData = capabilityResult.response;
					cleanBody = capabilityResult.body;
				} else {
					responseData = await completeNative(cleanBody);
				}
				initialNsResponse = responseData;

				const requestTools = Array.isArray(cleanBody["tools"]) ? cleanBody["tools"] : [];
				const searchCalls = extractAnthropicWebSearchCalls(responseData, requestTools);
				if (searchCalls.length > 0) {
					const initialSpendInfo = executedNsAttempt
						? buildDeploymentSpendInfo(executedNsAttempt.deployment, executedNsAttempt.upstreamUrl)
						: undefined;
					calculateAndSetCost(responseData as unknown as ModelResponse, requestedModel, initialSpendInfo?.customCostPerToken);
					const searchConfig = resolveGooglePseSearchConfig(getConfig(), initialSpendInfo?.customLlmProvider);
					if (searchConfig) {
						const searchResults = await executeWebSearchCalls(searchCalls, searchConfig, webSearchAbortController.signal);
						const continuation = buildAnthropicSearchContinuation(responseData, searchCalls, searchResults);
						const originalMessages = Array.isArray(cleanBody["messages"]) ? cleanBody["messages"] : [];
						const followUpStats = {
							fallbackDepth: 0,
							fallbackModels: [] as string[],
							modelResolutionTrace: modelResolutionTrace,
						};
						responseData = await executeWithFallbackChain(
							litellmRouter,
							model,
							requestApiKey,
							requestAnthropicVersion,
							async (attempt) => {
								return executeAnthropicAttemptWithThinkingDowngrade(
									attempt,
									{
										...buildAnthropicUpstreamBody(
											cleanBody,
											attempt.upstreamModel,
											attempt.deployment,
											attempt.provider,
										),
										messages: [...originalMessages, ...continuation],
									},
									async (upstreamBody) => {
										const timeoutSec = attempt.deployment.litellm_params.timeout;
										const upstreamRequest = {
											url: attempt.upstreamUrl,
											method: "POST" as const,
											headers: {
												...buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req),
												"Content-Type": "application/json",
											},
											body: upstreamBody,
											model: attempt.upstreamModel,
										};
										applyPrivacyMaskingToUpstream(
											upstreamRequest.body,
											privacyScopeTargetOf(attempt.deployment),
											"anthropic",
										);
										upstreamLogContext = createUpstreamLogContext(
											upstreamRequest,
											undefined,
											undefined,
											attempt.deployment,
										);
										const execution = await executeProviderRequest(upstreamRequest, {
											readJson: false,
											signal: webSearchAbortController.signal,
											timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
										});
										const result = execution.response;
										if (!result.ok) {
											// 同上：execution.body 已持有上游错误正文。
											const errBody = describeUpstreamErrorBody(execution.body);
											upstreamLogContext = createUpstreamLogContext(
												upstreamRequest,
												result,
												{ raw: errBody },
												attempt.deployment,
											);
											throw attachUpstreamLogContext(
												new ProviderUpstreamError(result.status, `Provider 返回错误 (${result.status})`),
												upstreamLogContext,
											);
										}
										executedNsAttempt = attempt;
										const responseData = (await result.json()) as Record<string, unknown>;
										// 同上：非流式以响应完整可用作为 TTFT 终点。
										nsCompletionStartTime = markFirstContentFrame(req);
										upstreamLogContext = createUpstreamLogContext(
											upstreamRequest,
											result,
											responseData,
											attempt.deployment,
										);
										return attachUpstreamLogContext(responseData, upstreamLogContext);
									},
									{ requestId: spendRequestId, model: model, route: "/v1/messages" },
								);
							},
							{ stats: followUpStats },
						);
						nsFallbackStats.fallbackDepth += followUpStats.fallbackDepth;
						nsFallbackStats.fallbackModels.push(...followUpStats.fallbackModels);
						const finalSpendInfo = executedNsAttempt
							? buildDeploymentSpendInfo(executedNsAttempt.deployment, executedNsAttempt.upstreamUrl)
							: undefined;
						calculateAndSetCost(responseData as unknown as ModelResponse, requestedModel, finalSpendInfo?.customCostPerToken);
						mergeAgenticLoopUsage(responseData, initialNsResponse, searchCalls.length);
						usageCalculated = true;
					}
				}
			} catch (error) {
				if (db && auth && spendRequestId) {
					try {
						await spendLifecycle.finalize(async () =>
							queueSpendLog(
								db,
								await buildSpendLogFromRequest({
									req: req,
									auth: auth,
									requestId: spendRequestId,
									callType: CallType.AMessages,
									model: requestedModel,
									modelGroup: requestedModel,
									startTime: startTime,
									endTime: new Date(),
									messages: originalMessages,
									proxyServerRequestBody: originalRequestBody,
									response: initialNsResponse,
									usage: initialNsResponse?.["usage"] as Record<string, unknown> | undefined,
									error: error,
									upstreamLogContext: getUpstreamLogContext(error) ?? upstreamLogContext,
									status: SpendLogStatus.Failure,
									modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
									routingTrace: copyRoutingTrace(modelResolutionTrace),
									attemptedRetries: nsFallbackStats.fallbackDepth,
									maxRetries: litellmRouter.maxFallbacks,
									fallbackModels: nsFallbackStats.fallbackModels,
								}),
							).then(() => undefined),
						);
					} catch (accountingError) {
						logger.error("Anthropic Provider 失败后的花费账务提交失败", {
							accountingError: accountingError,
							requestId: spendRequestId,
						});
						try {
							await releaseSpend(db, spendRequestId);
						} catch (releaseError) {
							logger.error("Anthropic Provider 失败后释放 reservation 失败", {
								error: releaseError,
								requestId: spendRequestId,
							});
						}
					}
				}
				throw error;
			}
			const nonStreamingEndTime = new Date();
			// 批次 9: 实际执行 deployment 的 spend 归因（provider/api_base/model_id/model_info 价格）
			const nsSpendInfo: DeploymentSpendInfo | undefined = executedNsAttempt
				? buildDeploymentSpendInfo(executedNsAttempt.deployment, executedNsAttempt.upstreamUrl)
				: undefined;
			// 响应 model 改写回原请求 model（Python 实测：fallback 后响应 model 仍为客户端请求 model）
			responseData["model"] = requestedModel;
			if (!usageCalculated) {
				calculateAndSetCost(responseData as unknown as ModelResponse, requestedModel, nsSpendInfo?.customCostPerToken);
			}

			// PY: inject x-litellm-response-cost header (PY logging middleware)
			const nsUsage = responseData["usage"] as Record<string, unknown> | undefined;
			if (nsUsage && nsUsage["cost"] !== undefined) {
				res.setHeader("x-litellm-response-cost", String(nsUsage["cost"]));
			}

			// 非流式 spend 追踪（model 记原请求 model，对齐 Python SpendLogs 行为）
			if (db && auth && spendRequestId) {
				const spendLog = await buildSpendLogFromRequest({
					req: req,
					auth: auth,
					requestId: spendRequestId,
					callType: CallType.AMessages,
					model: requestedModel,
					// PY: model_group=原请求逻辑模型名（fallback 时仍为原请求名）
					modelGroup: requestedModel,
					modelId: nsSpendInfo?.modelId,
					customLlmProvider: nsSpendInfo?.customLlmProvider,
					apiBase: nsSpendInfo?.apiBase,
					customCostPerToken: nsSpendInfo?.customCostPerToken,
					deploymentModel: nsSpendInfo?.deploymentModel,
					litellmOverheadTimeMs: nsOverheadTimeMs,
					litellmBodyReceivedMs: bodyReceivedMs,
					attemptedRetries: nsFallbackStats.fallbackDepth,
					fallbackModels: nsFallbackStats.fallbackModels,
					modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
					routingTrace: copyRoutingTrace(modelResolutionTrace),
					maxRetries: litellmRouter.maxFallbacks,
					startTime: startTime,
					endTime: nonStreamingEndTime,
					completionStartTime: nsCompletionStartTime,
					messages: originalMessages,
					proxyServerRequestBody: originalRequestBody,
					response: responseData,
					usage: responseData["usage"] as Record<string, unknown> | undefined,
					upstreamLogContext: upstreamLogContext,
					status: SpendLogStatus.Success,
				});
				await spendLifecycle.finalize(() => queueSpendLog(db, spendLog).then(() => undefined));
			}

			await imageHistory?.bind(responseData);
			return responseData;
		} finally {
			req.removeListener("aborted", abortWebSearch);
			res.removeListener("close", abortWebSearch);
			spendLifecycle.stop();
		}
	});

	// POST /v1/messages/count_tokens — Patch 10: 转发到上游
	registerRoute(router, { method: "post", path: "/v1/messages/count_tokens" }, async (req) => {
		const cleanBody = sanitizeRequestBody(req.body) as Record<string, unknown>;
		const requestedModel = cleanBody.model as string | undefined;
		if (!requestedModel) {
			throw ApiError.badRequest("缺少 model 字段");
		}
		// GAP 7: 同步在 count_tokens 端点走授权检查，对齐 PY `_virtual_key_soft_budget_check`
		if (req.auth) {
			runCommonChecks(req.auth, requestedModel);
		}
		// Token counting must follow the same routing override and private
		// capability preparation as the corresponding Messages request.
		const generalSettings = {
			...(getConfig().generalSettings as unknown as Record<string, unknown>),
			...(await dbConfigProvider.getParam("general_settings")),
		};
		_applyWebSearchOverrideTargetModel(cleanBody, generalSettings);
		if (typeof cleanBody.metadata === "object" && cleanBody.metadata !== null) {
			const meta = cleanBody.metadata as Record<string, unknown>;
			if (typeof meta.user_id === "string") {
				meta.user_id = normalizeUserId(meta.user_id);
			}
		}
		const model = cleanBody.model as string;
		const history = createImageCompletionHistory(db, req, "anthropic", Array.isArray(cleanBody.messages) ? cleanBody.messages : []);
		const countBody = history ? { ...cleanBody, messages: await history.restore() } : cleanBody;
		const preparedBody = await prepareAnthropicTokenCountBody(litellmRouter, model, countBody, db);
		const attempt = requireUpstreamAttempt(
			litellmRouter,
			model,
			preparedBody["api_key"] as string | undefined,
			preparedBody["anthropic_version"] as string | undefined,
		);
		const countUrl = isSubscriptionBridgeUrl(attempt.upstreamUrl)
			? withForwardedQuery(`${attempt.upstreamUrl.replace(/\/messages$/, "")}/messages/count_tokens`, req)
			: withForwardedQuery(attempt.upstreamUrl.replace(/\/v1\/messages$/, "/v1/messages/count_tokens"), req);
		const countHeaders = {
			...buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req, ["token-counting-2024-11-01"]),
			"Content-Type": "application/json",
		};
		// body.model 替换为剥离 provider 前缀后的上游 model 名，并应用
		// deployment 级 reasoning/output_config override，与 /v1/messages 保持一致。
		const upstreamCountBody = buildAnthropicUpstreamBody(preparedBody, attempt.upstreamModel, attempt.deployment, attempt.provider);
		if (isSubscriptionBridgeUrl(countUrl)) {
			const execution = await executeProviderRequest({
				url: countUrl,
				method: "POST",
				headers: countHeaders,
				body: upstreamCountBody,
				model: model,
				stream: false,
			});
			if (!execution.response.ok) {
				const errBody = execution.body === undefined ? "" : JSON.stringify(execution.body);
				throw new ApiError(
					execution.response.status,
					`CountTokens 返回错误 (${execution.response.status}): ${errBody.slice(0, 200)}`,
				);
			}
			if (execution.body !== undefined) {
				return execution.body;
			}
			return (await execution.response.json()) as unknown;
		}
		const result = await fetch(countUrl, {
			method: "POST",
			headers: countHeaders,
			body: JSON.stringify(upstreamCountBody),
		});
		if (!result.ok) {
			const errBody = await result.text().catch(() => "");
			throw new ApiError(result.status, `CountTokens 返回错误 (${result.status}): ${errBody.slice(0, 200)}`);
		}
		return await result.json();
	});

	// ========== Patch 13: Files API 转发 ==========

	registerRoute(router, { method: "post", path: "/v1/files", matches: isAnthropicVersionRequest }, async (req) => {
		const contentType = req.headers["content-type"];
		if (typeof contentType !== "string" || !contentType.toLowerCase().startsWith("multipart/form-data")) {
			throw ApiError.badRequest("Anthropic Files 上传必须使用 multipart/form-data");
		}
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const filesUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, "/v1/files");
		const headers: Record<string, string> = {
			...buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req, ["files-api-2025-04-14"]),
			"Content-Type": contentType,
		};
		if (typeof req.headers["content-length"] === "string") {
			headers["Content-Length"] = req.headers["content-length"];
		}
		const result = await fetch(filesUrl, {
			method: "POST",
			headers: headers,
			body: req as never,
			duplex: "half",
		} as RequestInit & { duplex: "half" });
		if (!result.ok) {
			const errBody = await result.text().catch(() => "");
			throw new ApiError(result.status, `Files 上传返回错误 (${result.status}): ${errBody.slice(0, 200)}`);
		}
		return await result.json();
	});

	registerRoute(router, { method: "get", path: "/v1/files", matches: isAnthropicVersionRequest }, async (req) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const filesUrl = withForwardedQuery(attempt.upstreamUrl.replace(/\/v1\/messages$/, "/v1/files"), req);
		const result = await fetch(filesUrl, {
			headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req, ["files-api-2025-04-14"]),
		});
		if (!result.ok) {
			throw new ApiError(result.status, `Files 列表返回错误 (${result.status})`);
		}
		return await result.json();
	});

	registerRoute(router, { method: "get", path: "/v1/files/:id", matches: isAnthropicVersionRequest }, async (req) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const fileUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, `/v1/files/${req.params["id"]}`);
		const result = await fetch(fileUrl, {
			headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req, ["files-api-2025-04-14"]),
		});
		if (!result.ok) {
			throw new ApiError(result.status, `Files 查询返回错误 (${result.status})`);
		}
		return await result.json();
	});

	registerRoute(router, { method: "get", path: "/v1/files/:id/content", matches: isAnthropicVersionRequest }, async (req, res) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const contentUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, `/v1/files/${req.params["id"]}/content`);
		const result = await fetch(contentUrl, {
			headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req, ["files-api-2025-04-14"]),
		});
		if (!result.ok) {
			throw new ApiError(result.status, `Files 内容返回错误 (${result.status})`);
		}
		const blob = await result.blob();
		res.setHeader("Content-Type", result.headers.get("content-type") ?? "application/octet-stream");
		res.setHeader("Content-Disposition", result.headers.get("content-disposition") ?? "attachment");
		res.send(Buffer.from(await blob.arrayBuffer()));
	});

	registerRoute(router, { method: "delete", path: "/v1/files/:id", matches: isAnthropicVersionRequest }, async (req) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const fileUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, `/v1/files/${req.params["id"]}`);
		const result = await fetch(fileUrl, {
			method: "DELETE",
			headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req, ["files-api-2025-04-14"]),
		});
		if (!result.ok) {
			throw new ApiError(result.status, `Files 删除返回错误 (${result.status})`);
		}
		return await result.json();
	});

	// ========== Patch 16: Batches API 转发 ==========

	registerRoute(router, { method: "post", path: "/v1/messages/batches" }, async (req) => {
		const cleanBody = sanitizeRequestBody(req.body) as Record<string, unknown>;
		const model = getUniformBatchModel(cleanBody);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const batchesUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, "/v1/messages/batches");
		const result = await fetch(batchesUrl, {
			method: "POST",
			headers: { ...buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req), "Content-Type": "application/json" },
			body: JSON.stringify(rewriteBatchModels(cleanBody, attempt.upstreamModel, attempt.deployment)),
		});
		if (!result.ok) {
			const errBody = await result.text().catch(() => "");
			throw new ApiError(result.status, `Batches 创建返回错误 (${result.status}): ${errBody.slice(0, 200)}`);
		}
		return await result.json();
	});

	registerRoute(router, { method: "get", path: "/v1/messages/batches" }, async (req) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const batchesUrl = withForwardedQuery(attempt.upstreamUrl.replace(/\/v1\/messages$/, "/v1/messages/batches"), req);
		const result = await fetch(batchesUrl, { headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req) });
		if (!result.ok) {
			throw new ApiError(result.status, `Batches 列表返回错误 (${result.status})`);
		}
		return await result.json();
	});

	registerRoute(router, { method: "get", path: "/v1/messages/batches/:id" }, async (req) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const batchUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, `/v1/messages/batches/${req.params["id"]}`);
		const result = await fetch(batchUrl, { headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req) });
		if (!result.ok) {
			throw new ApiError(result.status, `Batches 查询返回错误 (${result.status})`);
		}
		return await result.json();
	});

	registerRoute(router, { method: "post", path: "/v1/messages/batches/:id/cancel" }, async (req) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const cancelUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, `/v1/messages/batches/${req.params["id"]}/cancel`);
		const result = await fetch(cancelUrl, {
			method: "POST",
			headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req),
		});
		if (!result.ok) {
			throw new ApiError(result.status, `Batches 取消返回错误 (${result.status})`);
		}
		return await result.json();
	});

	registerRoute(router, { method: "get", path: "/v1/messages/batches/:id/results" }, async (req, res) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const resultsUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, `/v1/messages/batches/${req.params["id"]}/results`);
		const result = await fetch(resultsUrl, { headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req) });
		if (!result.ok) {
			throw new ApiError(result.status, `Batches 结果返回错误 (${result.status})`);
		}
		const bytes = await result.arrayBuffer();
		res.setHeader("Content-Type", result.headers.get("content-type") ?? "application/x-jsonlines");
		res.send(Buffer.from(bytes));
	});

	registerRoute(router, { method: "delete", path: "/v1/messages/batches/:id" }, async (req) => {
		const model = getAnthropicAuxiliaryModel(litellmRouter);
		const attempt = requireUpstreamAttempt(litellmRouter, model);
		const batchUrl = attempt.upstreamUrl.replace(/\/v1\/messages$/, `/v1/messages/batches/${req.params["id"]}`);
		const result = await fetch(batchUrl, {
			method: "DELETE",
			headers: buildAnthropicUpstreamHeaders(attempt.upstreamHeaders, req),
		});
		if (!result.ok) {
			throw new ApiError(result.status, `Batches 删除返回错误 (${result.status})`);
		}
		return await result.json();
	});
}

// ========== 导出测试用函数 ==========
export { _isWebSearchTool, _applyWebSearchOverrideTargetModel, _ensureBlockForItem, _openAnthropicStream };
