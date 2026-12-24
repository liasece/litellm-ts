import { createImageCompletionHistory, type ImageCompletionHistory } from "../capabilities/ImageCompletionHistory";
import { applyPrivacyMaskingToUpstream } from "../privacy/PrivacyDispatch";
import { privacyScopeTargetOf } from "../privacy/PrivacyScope";
import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";
import { noteUpstreamFirstChunk } from "../observability/RequestTrace";
import { startSseKeepalive } from "./SseKeepalive";
import { failureSpendOutcome } from "./spendOutcome";
import { getDeploymentKey } from "../router/RouterModelGroupCache";
import { noteResolutionAppliedFeatures } from "../router/AppliedFeatures";
import { resolveCodingClientModel } from "./CodingClientModels";
/**
 * Chat Completions 代理端点
 *
 * 将 /v1/chat/completions 及其 Azure 兼容路径的请求路由到目标 LLM Provider。
 * 支持流式（SSE）和非流式两种响应模式。
 * 流式响应包含 2 秒间隔的 keep-alive 心跳。
 */

import type { Router } from "express";
import { registerRoute } from "../core/api/registerRoute";
import { requestArrivalTime } from "../core/api/RequestArrival";
import { markFirstContentFrame } from "../spend/FirstContentFrame";
import { hasOpenAICompletionContent, writeOpenAICompletionChunk } from "./OpenAICompletionStream";
import { stripInternalFields } from "../core/api/stripInternalFields";
import { ApiError } from "../core/api/ApiError";
import { classifyClientError } from "../core/api/ClientErrorCode";
import { isForwardableUpstreamHeader } from "../core/api/upstreamHeaders";
import { buildInvalidModelError, formatInvalidModelMessage, CHAT_COMPLETIONS_ROUTE_NAME } from "../router/RouterExecution";
import { describeUpstreamErrorBody, executeProviderRequest } from "../router/ProviderRequestExecutor";
import { StreamSessionState } from "../core/stream/StreamSemantics";
import {
	attachStreamFallbackDecision,
	recordStreamFallbackDecision,
	type StreamFallbackDecision,
} from "../core/stream/StreamFallbackDecision";
import type { Router as LiteLLMRouter } from "../router/Router";
import { createModuleLogger } from "../core/utils/logger";
import type { Message, ModelResponse, ModelResponseStream, ThinkingBlock, ToolCall, Usage } from "../types/openai";
import type { ProviderConfig } from "../types/provider";
import type { DrizzleDb } from "../core/db/Database";
import { calculateAndSetCost, injectResponseCostHeader } from "../spend/log/SpendCost";
import { StreamingCheckpointScheduler } from "../spend/StreamingCheckpointScheduler";
import { bindLiveCheckpoint } from "../spend/LiveCheckpointBinding";
import type { StreamingCheckpoint } from "../spend/StreamingCheckpointScheduler";
import { SpendUseCase, type SpendSession } from "../usecases/spend/SpendUseCase";
import { runCommonChecks } from "../auth/AuthChecks";
import { CallType, SpendLogStatus } from "../types/spend";
import { guardReasoningStream } from "../router/ReasoningRepetition";
import { buildDeploymentSpendInfo, resolveDeploymentProvider } from "../router/RouterSpendInfo";
import { providerStreamChunkError } from "../router/RouterExecutor";
import { chooseInformativeProviderError, providerErrorStatus } from "../core/api/ProviderErrorPriority";
import { carryProviderFailure } from "../core/api/ProviderFailure";
import type { DeploymentSpendInfo } from "../types/spendInfo";
import {
	appendModelResolutionTrace,
	appendRoutingTrace,
	copyModelResolutionChain,
	copyRoutingTrace,
	getResultModelResolutionMetadata,
	type ModelResolutionTraceCollector,
} from "../router/ModelResolutionTrace";
import { createPublishedModelResolutionTrace, publishModelResolutionTrace, recordUpstreamStreamError } from "../router/UpstreamExchange";
import { getConfig } from "../core/config";
import {
	buildOpenAISearchContinuation,
	mergeAgenticLoopUsage,
	executeWebSearchCalls,
	extractOpenAIWebSearchCalls,
	resolveGooglePseSearchConfig,
} from "../websearch/WebSearchInterceptor";
import { applyReasoningEffortOverride } from "../router/ReasoningEffortOverride";
import { clampDeploymentOutputLimit } from "../router/OutputLimitClamp";
import { prepareOpenAIVisionRequest } from "../capabilities/VisionCapability";
import {
	createImageGenerationCapabilityAuditHook,
	createVisionCapabilityAuditHook,
	createWebCapabilityAuditHook,
} from "../capabilities/BuiltinCapabilityAudit";
import { prepareOpenAIImageGenerationRequest } from "../capabilities/ImageGenerationCapability";
import { createVisionImageStore, type VisionImageStore } from "../capabilities/VisionImageStore";
import { runOpenAIBuiltinCapabilityAgentLoop } from "../capabilities/BuiltinCapabilityRunner";
import { prepareOpenAIWebRequest, type PreparedWebRequest } from "../capabilities/WebCapability";
import { attachUpstreamLogContext, createUpstreamLogContext, getUpstreamLogContext } from "../router/UpstreamLogContext";
import type { UpstreamLogContext } from "../types/upstreamLog";

const logger = createModuleLogger("Proxy:ChatCompletions");

/** 扩展 ProviderConfig，增加流式响应方法 */
interface StreamingProvider extends ProviderConfig {
	streamResponse(response: Response): AsyncGenerator<ModelResponseStream>;
}

/** 流式读取的 chunk 大小 */
const SSE_KEEPALIVE_INTERVAL_MS = 2000;

/** 流式 tool_call 增量累积状态，按 index 合并分片参数。 */
interface ToolCallAccumulator {
	id: string;
	type: "function";
	name: string;
	arguments: string;
}

/** 单个 choice 的流式累积状态，含推理内容与 provider 私有字段。 */
interface ChoiceAccumulator {
	index: number;
	role: string;
	content: string;
	reasoningContent: string;
	thinkingBlocks: ThinkingBlock[];
	providerSpecificFields: Record<string, unknown>;
	finishReason: string | null;
	toolCalls: Map<number, ToolCallAccumulator>;
}

/** 跨 chunk 复用同一个 accumulator，最后统一生成 usage 与结束事件。 */
export interface ChatStreamAccumulator {
	/** 上游返回的 completion id */
	id?: string;
	/** 上游返回的创建时间戳（秒） */
	created?: number;
	/** 上游回报的模型名 */
	model?: string;
	/** 按 index 累积的 choice 分片 */
	choices: Map<number, ChoiceAccumulator>;
	/** 上游给出的 usage；缺失时按估算补齐 */
	usage?: Usage;
	/** 上游未给 usage 时用于估算的 completion token 数 */
	estimatedCompletionTokens: number;
}

function shouldIncludeStreamUsage(optionalParams: Record<string, unknown>): boolean {
	const streamOptions = optionalParams["stream_options"];
	return (
		typeof streamOptions === "object" && streamOptions !== null && (streamOptions as Record<string, unknown>)["include_usage"] === true
	);
}

function toOpenAIUsage(usage: Usage): Usage {
	return {
		prompt_tokens: usage.prompt_tokens,
		completion_tokens: usage.completion_tokens,
		total_tokens: usage.total_tokens,
		...(typeof usage.cost === "number" && Number.isFinite(usage.cost) ? { cost: usage.cost } : {}),
		...(usage.prompt_tokens_details ? { prompt_tokens_details: usage.prompt_tokens_details } : {}),
		...(usage.completion_tokens_details ? { completion_tokens_details: usage.completion_tokens_details } : {}),
	};
}

function mergeProviderSpecificFields(target: Record<string, unknown>, source: Record<string, unknown> | undefined): void {
	if (!source) {
		return;
	}
	for (const [key, value] of Object.entries(source)) {
		const current = target[key];
		if (Array.isArray(current) && Array.isArray(value)) {
			target[key] = [...current, ...value];
		} else {
			target[key] = value;
		}
	}
}

/**
 * 把一个上游 chunk 累加进流式状态。
 *
 * 只做纯累加、不做任何 I/O，便于在流式转发前同步判断是否需要额外事件（如 usage 块）。
 * @param state - 本次流的累积状态，会被就地修改
 * @param chunk - 上游返回的单个 chunk
 */
export function accumulateChatChunk(state: ChatStreamAccumulator, chunk: ModelResponseStream): void {
	state.id ??= chunk.id;
	state.created ??= chunk.created;
	state.model ??= chunk.model;
	const internalUsage = chunk._usage ?? chunk.usage ?? undefined;
	if (internalUsage) {
		state.usage = { ...internalUsage };
	}
	for (const choice of chunk.choices ?? []) {
		let accumulated = state.choices.get(choice.index);
		if (!accumulated) {
			accumulated = {
				index: choice.index,
				role: "assistant",
				content: "",
				reasoningContent: "",
				thinkingBlocks: [],
				providerSpecificFields: {},
				finishReason: null,
				toolCalls: new Map<number, ToolCallAccumulator>(),
			};
			state.choices.set(choice.index, accumulated);
		}
		const delta = choice.delta;
		if (typeof delta?.role === "string") {
			accumulated.role = delta.role;
		}
		if (typeof delta?.content === "string") {
			accumulated.content += delta.content;
			state.estimatedCompletionTokens += Math.ceil(delta.content.length / 4);
		}
		if (typeof delta?.reasoning_content === "string") {
			accumulated.reasoningContent += delta.reasoning_content;
		}
		if (delta?.thinking_blocks) {
			accumulated.thinkingBlocks.push(...delta.thinking_blocks);
		}
		mergeProviderSpecificFields(accumulated.providerSpecificFields, delta?.provider_specific_fields);
		for (const toolCallDelta of delta?.tool_calls ?? []) {
			const existing = accumulated.toolCalls.get(toolCallDelta.index) ?? {
				id: "",
				type: "function" as const,
				name: "",
				arguments: "",
			};
			if (toolCallDelta.id) {
				existing.id += toolCallDelta.id;
			}
			if (toolCallDelta.function?.name) {
				existing.name += toolCallDelta.function.name;
			}
			if (toolCallDelta.function?.arguments) {
				existing.arguments += toolCallDelta.function.arguments;
			}
			accumulated.toolCalls.set(toolCallDelta.index, existing);
		}
		if (choice.finish_reason !== null) {
			accumulated.finishReason = choice.finish_reason;
		}
	}
}

function buildAggregatedChatResponse(state: ChatStreamAccumulator, fallbackModel: string): ModelResponse | undefined {
	if (!state.id && state.choices.size === 0) {
		return undefined;
	}
	return {
		id: state.id ?? "",
		object: "chat.completion",
		created: state.created ?? Math.floor(Date.now() / 1000),
		model: state.model ?? fallbackModel,
		choices: [...state.choices.values()]
			.sort((left, right) => left.index - right.index)
			.map((choice) => {
				const toolCalls: ToolCall[] = [...choice.toolCalls.entries()]
					.sort(([left], [right]) => left - right)
					.map(([, toolCall]) => ({
						id: toolCall.id,
						type: toolCall.type,
						function: { name: toolCall.name, arguments: toolCall.arguments },
					}));
				return {
					index: choice.index,
					finish_reason: choice.finishReason ?? "",
					message: {
						role: choice.role,
						content: choice.content || toolCalls.length === 0 ? choice.content : null,
						...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
						...(choice.reasoningContent ? { reasoning_content: choice.reasoningContent } : {}),
						...(choice.thinkingBlocks.length > 0 ? { thinking_blocks: choice.thinkingBlocks } : {}),
						...(Object.keys(choice.providerSpecificFields).length > 0
							? { provider_specific_fields: choice.providerSpecificFields }
							: {}),
					},
				};
			}),
		...(state.usage ? { usage: state.usage } : {}),
	};
}

/**
 * 流式累积后构造完整响应，并为「上游流式未提供 usage」的场景补 estimatedCompletionTokens
 * 估算，保证非流式下游拿到的响应与非流式 completion 等价（含 usage）。
 * @param state
 * @param fallbackModel
 * @param streamResult
 */
export function finalizeStreamedCompletion(
	state: ChatStreamAccumulator,
	fallbackModel: string,
	streamResult: Record<string, unknown>,
): Record<string, unknown> {
	const response = buildAggregatedChatResponse(state, fallbackModel);
	if (response === undefined) {
		return streamResult;
	}
	if (!response.usage && state.estimatedCompletionTokens > 0) {
		response.usage = {
			prompt_tokens: 0,
			completion_tokens: state.estimatedCompletionTokens,
			total_tokens: state.estimatedCompletionTokens,
		};
	}
	const result = response as unknown as Record<string, unknown>;
	// 合并流式返回里的内部字段（_fallbackDepth/_spendInfo/_providerHeaders 等），保证 agent loop / 下游
	// 拿到和非流式 completion 等价的结果（含计费与追踪元数据，而非流式包装字段）。
	for (const [key, value] of Object.entries(streamResult)) {
		if (key.startsWith("_")) {
			result[key] = value;
		}
	}
	return result;
}

/**
 * 注册 Chat Completions 路由到 Express Router
 *
 * 覆盖以下路径：
 * - POST /v1/chat/completions（标准 OpenAI）
 * - POST /chat/completions（简写）
 * - POST /engines/{model:path}/chat/completions（Azure 兼容）
 * - POST /openai/deployments/{model:path}/chat/completions（Azure 兼容）
 * @param expressRouter - Express Router 实例
 * @param litellmRouter - LiteLLM Router 实例
 * @param db
 */
export function registerChatCompletionsRoutes(expressRouter: Router, litellmRouter: LiteLLMRouter, db: DrizzleDb): void {
	const paths = ["/v1/chat/completions", "/chat/completions", "/engines/*/chat/completions", "/openai/deployments/*/chat/completions"];

	const handler = createChatHandler(litellmRouter, db);
	registerRoute(
		expressRouter,
		{
			method: "post",
			path: "/cursor/chat/completions",
			matches: (req) => req.body && "messages" in req.body && !("input" in req.body),
		},
		(req, res) => {
			req.body = resolveCodingClientModel(req.body, litellmRouter, true);
			return handler(req, res);
		},
	);

	for (const path of paths) {
		registerRoute(expressRouter, { method: "post", path: path }, handler);
	}
}

/**
 * Find the next unvisited candidate in the request's fallback plan.
 *
 * 流式响应已经在对外写出内容后不能重放流，但「还没写出答案内容」时仍可换候选。
 * 候选顺序沿用请求级计划（深度优先、遵守 recurse 开关），不再按「当前模型的链首 +
 * 原模型链」自行拼接——那样会在换过一跳之后丢掉原模型其余的兄弟目标。
 * @param router
 * @param current - 当前正在执行的模型组
 * @param original - 请求最初指定的模型组（计划按它展开）
 * @param visited
 */
function getNextStreamingFallback(router: LiteLLMRouter, current: string, original: string, visited: string[]) {
	const limit = router.maxFallbacks ?? 5;
	if (visited.length >= limit) {
		return null;
	}
	const plan = router.getFallbackPlan?.(original, limit);
	if (plan) {
		for (const entry of plan) {
			if (!visited.includes(entry.resolvedModel)) {
				// 目标不可用才换候选：本会话的别名亲和随之作废，下一次请求重新参与分配。
				router.forgetSessionAliasAffinity?.();
				return entry;
			}
		}
		return null;
	}
	// 只实现链式接口的 router 替身：退回「当前模型链首 → 原模型链」的历史查找方式。
	const fallbackResult = (fallback: string | null) => {
		if (fallback === null) {
			return null;
		}
		return { inputModel: fallback, resolvedModel: fallback, resolutionPath: [fallback] };
	};
	const resolve = (model: string, index: number) =>
		router.getNextFallbackWithTrace?.(model, index) ?? fallbackResult(router.getNextFallback(model, index));
	const own = resolve(current, 0);
	if (own && !visited.includes(own.resolvedModel)) {
		router.forgetSessionAliasAffinity?.();
		return own;
	}
	for (let index = 0; index < limit; index++) {
		const fallback = resolve(original, index);
		if (fallback && !visited.includes(fallback.resolvedModel)) {
			router.forgetSessionAliasAffinity?.();
			return fallback;
		}
	}
	return null;
}

function getPathModel(req: import("express").Request): unknown {
	return req.params.model ?? req.params[0];
}

/**
 * 创建 Chat Completions 请求处理器
 * @param litellmRouter - LiteLLM Router 实例
 * @param db
 */
function createChatHandler(litellmRouter: LiteLLMRouter, db: DrizzleDb) {
	const spendUseCase = new SpendUseCase(db, litellmRouter);
	return async (req: import("express").Request, res: import("express").Response) => {
		// 记账与 Dashboard TTFT 的起点：请求到达代理的时刻，而不是进入本 handler 的时刻。
		const startTime = requestArrivalTime(req);
		const model = getPathModel(req) ?? req.body.model;
		if (!model || typeof model !== "string") {
			throw ApiError.badRequest("model 字段缺失");
		}

		// 授权检查
		if (req.auth) {
			runCommonChecks(req.auth, model);
		}

		const publicMessages = req.body.messages as Message[] | undefined;
		if (!publicMessages) {
			throw ApiError.badRequest("messages 字段缺失");
		}
		const originalRequestBody = structuredClone(req.body) as Record<string, unknown>;
		const originalMessages = originalRequestBody["messages"] as Message[];
		const imageHistory = createImageCompletionHistory(db, req, "chat", publicMessages as unknown as Array<Record<string, unknown>>);
		const messages = imageHistory ? ((await imageHistory.restore()) as unknown as Message[]) : publicMessages;

		const optionalParams: Record<string, unknown> = { ...req.body };
		delete optionalParams.messages;
		delete optionalParams.model;
		const webSearchAbortController = new AbortController();
		const abortWebSearch = (): void => {
			// 正常写完响应后 close 也会触发；此时中止会把成功请求误记成 AbortError 失败。
			if (res.writableEnded || res.writableFinished) {
				return;
			}
			webSearchAbortController.abort();
		};
		req.once("aborted", abortWebSearch);
		res.once("close", abortWebSearch);
		const spend = await spendUseCase.begin(req, model, {
			callType: CallType.ACompletion,
			requestBody: req.body,
			logRequestBody: originalRequestBody,
			// 在途行与最终 SpendLog 必须共用同一个到达时刻，否则「进行中」与落账后的 TTFT 会跳变。
			startTime: startTime,
		});
		const spendRequestId = spend?.requestId;
		const visionAudit = createVisionCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
		const imageGenerationAudit = createImageGenerationCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });

		const webAudit = createWebCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
		const visionImageStore = createVisionImageStore(db);
		const modelResolutionTrace = createPublishedModelResolutionTrace();
		// 非流式路径同样向上游请求流式（需求：litellm 自身需要流式输出以做 checkpoint），
		// completeWithResolutionTrace 在流结束后返回累积的完整响应，下游仍拿到一次性非流式响应。
		let currentAccumulator: ChatStreamAccumulator | undefined;
		// 非流式路径向上游请求流式后，从 streamResult 提取上游上下文供 checkpoint 记录，使
		// 进行中请求的日志详情也能展示 Upstream 请求/响应。
		let currentUpstreamLogContext: UpstreamLogContext | undefined;
		const checkpointRequestId = spendRequestId;
		const checkpointSink = spend?.checkpointSink("streaming_execution");
		let streamingCheckpointScheduler: StreamingCheckpointScheduler<StreamingCheckpoint> | undefined;
		if (checkpointRequestId !== undefined && checkpointSink !== undefined) {
			streamingCheckpointScheduler = new StreamingCheckpointScheduler<StreamingCheckpoint>(
				bindLiveCheckpoint<StreamingCheckpoint>(
					checkpointRequestId,
					() => {
						const acc = currentAccumulator;
						if (!acc) {
							return null;
						}
						const response = buildAggregatedChatResponse(acc, model);
						const usage =
							acc.usage ??
							(acc.estimatedCompletionTokens > 0
								? {
										prompt_tokens: 0,
										completion_tokens: acc.estimatedCompletionTokens,
										total_tokens: acc.estimatedCompletionTokens,
									}
								: undefined);
						if (response === undefined && usage === undefined) {
							return null;
						}
						return {
							protocol: "chat_completions",
							state: "in_progress",
							response: (response ?? null) as Record<string, unknown> | null,
							usage: (usage ?? null) as Record<string, unknown> | null,
							upstream_request: (currentUpstreamLogContext?.request ?? null) as Record<string, unknown> | null,
							upstream_response: (currentUpstreamLogContext?.response ?? null) as Record<string, unknown> | null,
						};
					},
					checkpointSink,
				),
			);
		}

		const completeWithResolutionTrace = async (
			completionModel: string,
			completionMessages: Message[],
			params: Record<string, unknown> = optionalParams,
		) => {
			// 向上游请求流式，累积后返回完整响应：既满足下游非流式契约，又在流式过程中 checkpoint。
			const streamParams = { ...params, stream: true };
			const streamResult =
				typeof litellmRouter.resolveModelGroupWithTrace === "function"
					? await litellmRouter.completion(completionModel, completionMessages, streamParams, modelResolutionTrace)
					: await litellmRouter.completion(completionModel, completionMessages, streamParams);
			const stream = (streamResult as { stream?: AsyncGenerator<ModelResponseStream> })["stream"];
			if (stream === undefined) {
				return streamResult;
			}
			const accumulator: ChatStreamAccumulator = { choices: new Map(), estimatedCompletionTokens: 0 };
			currentAccumulator = accumulator;
			currentUpstreamLogContext = getUpstreamLogContext(streamResult);
			for await (const chunk of stream) {
				if (chunk && typeof chunk === "object") {
					accumulateChatChunk(accumulator, chunk as ModelResponseStream);
					streamingCheckpointScheduler?.onChunk();
				}
			}
			return finalizeStreamedCompletion(accumulator, completionModel, streamResult);
		};
		try {
			spend?.markProviderStarted();

			// === 非流式：委托 Router.completion 处理重试和降级 ===
			if (req.body.stream !== true) {
				let initialResult: Record<string, unknown> | undefined;
				let usageCalculated = false;
				// 旧实现用 EndpointSpendLifecycle.isFinalized() 判断「已经落过账，异常不该再记一条失败」。
				// 会话不暴露终结状态，改在这里记录唯一一次终结动作的发起，判定时机与原实现一致。
				let spendCommitted = false;
				try {
					let result = await runOpenAIBuiltinCapabilityAgentLoop(
						litellmRouter,
						model,
						messages as unknown as Array<Record<string, unknown>>,
						optionalParams,
						completeWithResolutionTrace,
						{
							visionAudit: visionAudit,
							imageGenerationAudit: imageGenerationAudit,
							imageHistory: imageHistory,
							webAudit: webAudit,
							visionImageStore: visionImageStore,
						},
					);
					initialResult = result;
					const requestTools = Array.isArray(optionalParams["tools"]) ? optionalParams["tools"] : [];
					const searchCalls = extractOpenAIWebSearchCalls(result, requestTools);
					if (searchCalls.length > 0) {
						const initialSpendInfo = (result as unknown as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
						calculateAndSetCost(result as unknown as ModelResponse, model, initialSpendInfo?.customCostPerToken);
						const searchConfig = resolveGooglePseSearchConfig(getConfig(), initialSpendInfo?.customLlmProvider);
						if (searchConfig) {
							const searchResults = await executeWebSearchCalls(searchCalls, searchConfig, webSearchAbortController.signal);
							const continuation = buildOpenAISearchContinuation(result, searchCalls, searchResults);
							result = await completeWithResolutionTrace(model, [...messages, ...continuation] as unknown as Message[]);
							const finalSpendInfo = (result as unknown as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
							calculateAndSetCost(result as unknown as ModelResponse, model, finalSpendInfo?.customCostPerToken);
							mergeAgenticLoopUsage(result, initialResult, searchCalls.length);
							usageCalculated = true;
						}
					}
					// 非流式没有「首 token 写回下游」这一时刻：客户端一次性拿到整个响应，
					// completionStartTime 取响应完整可用的时间点，TTFT 即端到端耗时（对齐 PY）。
					const completionStartTime = markFirstContentFrame(req);
					// 批次 9: 实际执行 deployment 的 spend 归因（provider/api_base/model_id/model_info 价格）
					const spendInfo = (result as unknown as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
					if (!usageCalculated) {
						calculateAndSetCost(result as unknown as ModelResponse, model, spendInfo?.customCostPerToken);
					}
					const usage = (result as Record<string, unknown>)?.usage as Record<string, unknown> | undefined;
					// 旧实现用 lifecycle.isFinalized() 判断「终结动作是否已发起」。会话不暴露该状态，
					// 于是在发起终结的位置记下它（finalize 同步置位，不等结果）：之后的异常不再补写失败账。
					spendCommitted = spend !== undefined;
					await spend?.settle({
						model: model,
						// PY: model_group=原请求逻辑模型名（fallback 时仍为原请求名）
						modelGroup: model,
						modelId: spendInfo?.modelId,
						customLlmProvider: spendInfo?.customLlmProvider,
						apiBase: spendInfo?.apiBase,
						customCostPerToken: spendInfo?.customCostPerToken,
						deploymentModel: spendInfo?.deploymentModel,
						endTime: new Date(),
						completionStartTime: completionStartTime,
						messages: originalMessages,
						proxyServerRequestBody: originalRequestBody,
						response: result,
						upstreamLogContext: getUpstreamLogContext(result),
						usage: usage,
						status: SpendLogStatus.Success,
						attemptedRetries: modelResolutionTrace.fallbackDepth,
						maxRetries: litellmRouter.maxFallbacks,
						fallbackModels: [...modelResolutionTrace.fallbackModels],
						modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
						routingTrace: copyRoutingTrace(modelResolutionTrace),
					});
					if (usage && (usage as unknown as Record<string, unknown>)["cost"] !== undefined) {
						injectResponseCostHeader(res, (usage as unknown as Record<string, unknown>)["cost"] as number);
					}
					const providerHeaders = (result as unknown as { _providerHeaders?: Record<string, string> })._providerHeaders;
					if (providerHeaders) {
						for (const [k, v] of Object.entries(providerHeaders)) {
							if (isForwardableUpstreamHeader(k) && !res.getHeader(k)) {
								res.setHeader(k, v);
							}
						}
					}
					// PY 对齐：直连（未发生 fallback）时响应 model 改写为请求的逻辑模型名；
					// fallback（depth>0）时保持上游返回的模型名。
					// 须在 registerRoute 出口剥离内部字段之前读取 _fallbackDepth。
					if (result._fallbackDepth === 0) {
						result.model = model;
					}
					const reply = (result as unknown as ModelResponse).choices?.[0]?.message;
					if (reply) {
						await imageHistory?.bind(reply as unknown as Record<string, unknown>);
					}
					return result;
				} catch (error) {
					if (spendCommitted) {
						throw error;
					}
					const endTime = new Date();
					await spend?.fail({
						model: model,
						endTime: endTime,
						messages: originalMessages,
						proxyServerRequestBody: originalRequestBody,
						response: initialResult,
						usage: initialResult?.["usage"] as Record<string, unknown> | undefined,
						error: error,
						upstreamLogContext: getUpstreamLogContext(error),
						...failureSpendOutcome(error),
						modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
						routingTrace: copyRoutingTrace(modelResolutionTrace),
						attemptedRetries: modelResolutionTrace.fallbackDepth,
						maxRetries: litellmRouter.maxFallbacks,
						fallbackModels: [...modelResolutionTrace.fallbackModels],
					});
					throw error;
				}
			}

			// === 流式响应 (SSE) ===
			await handleStreamingResponse(litellmRouter, model, messages, optionalParams, res, {
				imageHistory: imageHistory,
				req: req,
				db: db,
				spend: spend,
				modelResolutionTrace: modelResolutionTrace,
				originalMessages: originalMessages,
				originalRequestBody: originalRequestBody,
				visionImageStore: visionImageStore,
			});
			return undefined;
		} finally {
			req.removeListener("aborted", abortWebSearch);
			res.removeListener("close", abortWebSearch);
			spend?.stop();
		}
	};
}

/**
 * 处理流式（SSE）响应
 *
 * 额外注入 keep-alive 心跳（SSE comment），防止负载均衡器断开连接。
 * 支持 fallback/retry：当 provider 失败时标记 cooldown 并尝试下一个部署。
 * @param litellmRouter - LiteLLM Router 实例
 * @param model - 模型名称
 * @param messages - 消息列表
 * @param optionalParams - 可选参数
 * @param res - Express 响应对象
 * @param context - 完整请求与数据库上下文
 */
async function handleStreamingResponse(
	litellmRouter: LiteLLMRouter,
	model: string,
	messages: Message[],
	optionalParams: Record<string, unknown>,
	res: import("express").Response,
	context: {
		req: import("express").Request;
		/** 数据库实例：能力审计与图片存储仍直接用它，记账已全部交给 spend 会话。 */
		db: DrizzleDb;
		spend: SpendSession | undefined;
		modelResolutionTrace: ModelResolutionTraceCollector;
		originalMessages: Message[];
		originalRequestBody: Record<string, unknown>;
		imageHistory?: ImageCompletionHistory;
		visionImageStore: VisionImageStore;
	},
): Promise<void> {
	const { req, spend, modelResolutionTrace, originalMessages, originalRequestBody, visionImageStore } = context;
	const preparedVision = await prepareOpenAIVisionRequest(
		litellmRouter,
		model,
		messages as unknown as Array<Record<string, unknown>>,
		visionImageStore,
	);
	const preparedImageGeneration = await prepareOpenAIImageGenerationRequest(
		litellmRouter,
		model,
		messages as unknown as Array<Record<string, unknown>>,
		visionImageStore,
	);
	const preparedWeb = await prepareOpenAIWebRequest(
		litellmRouter,
		model,
		messages as unknown as Array<Record<string, unknown>>,
		Array.isArray(optionalParams["tools"]) ? (optionalParams["tools"] as unknown[]) : [],
	);
	if (preparedVision || preparedImageGeneration || preparedWeb) {
		await handlePrivateVisionStreamingResponse(litellmRouter, model, messages, optionalParams, res, {
			...context,
			preparedWeb: preparedWeb,
		});
		return;
	}
	const includeStreamUsage = shouldIncludeStreamUsage(optionalParams);
	let fallbackDepth = 0;
	let currentModel = model;
	const fallbackModels: string[] = [model];
	let lastError: unknown;
	// 账务继续按最后一跳归因；最终响应状态从整条链里最有信息量的错误取，
	// 避免后面的无状态错误把已经确认的上游 429 掩盖掉。
	let informativeError: Error | undefined;
	let lastUpstreamLogContext: UpstreamLogContext | undefined;
	let streamFallbackDecision: StreamFallbackDecision | undefined;
	const upstreamAbortController = new AbortController();
	const abortUpstream = (): void => {
		// 正常写完响应后 close 也会触发；此时中止会把成功请求误记成 AbortError 失败。
		if (res.writableEnded || res.writableFinished) {
			return;
		}
		// 带上中止来源，失败 SpendLog 才能区分「客户端断开」与上游故障。
		upstreamAbortController.abort(new DOMException(`客户端在响应完成前断开连接（/v1/chat/completions）`, "AbortError"));
	};
	req.once("aborted", abortUpstream);
	res.once("close", abortUpstream);

	// 旧实现用 lifecycle.isFinalized() 判断「终结动作已发起」，会话不暴露该状态：
	// 在旧 finalize 的同一位置记下它，保证终结之后冒出的异常不再被当成可 fallback 的失败。
	let spendCommitted = false;
	while (true) {
		const resolution = litellmRouter.resolveModelGroupWithTrace?.(currentModel) ?? {
			inputModel: currentModel,
			resolvedModel: currentModel,
			resolutionPath: [currentModel],
		};
		appendModelResolutionTrace(modelResolutionTrace, fallbackDepth, resolution);
		noteResolutionAppliedFeatures(resolution);
		// 解析推进即发布：流式 fallback 循环不经过 Router._executeWithFallback，
		// 只创建不发布会让在途行一直停在客户端请求的别名上。
		publishModelResolutionTrace(modelResolutionTrace);
		const candidate = litellmRouter.getAvailableDeployment(currentModel, messages, optionalParams);
		if (!candidate) {
			const nextFallback = getNextStreamingFallback(litellmRouter, currentModel, model, fallbackModels);
			if (!nextFallback) {
				break;
			}
			appendRoutingTrace(modelResolutionTrace, {
				fromModel: currentModel,
				toResolution: nextFallback,
				routingType: "general_fallback",
				reason: "no_available_deployment",
				error: Object.assign(
					ApiError.noDeploymentsAvailable(
						resolution.resolvedModel,
						litellmRouter.getNoAvailableDeploymentInfo(resolution.resolvedModel),
					),
					{ name: "NoAvailableDeploymentError" },
				),
			});
			fallbackDepth++;
			currentModel = nextFallback.inputModel;
			fallbackModels.push(nextFallback.resolvedModel);
			// 换模型是路由变化，本轮到下一轮之间没有交换，必须在决策发生时就重新发布。
			publishModelResolutionTrace(modelResolutionTrace);
			continue;
		}

		const { deployment, provider } = candidate;
		const transformedProviderReq = provider.transformRequest(
			deployment.litellm_params.model,
			messages,
			applyReasoningEffortOverride(
				{
					...deployment.litellm_params,
					...optionalParams,
					stream: true,
				},
				deployment,
				"chat",
				optionalParams,
			),
		);
		// 直连部署按模型声明的输出上限限缩请求预算；订阅桥有自己的上游目录限缩，不会在这里重复处理。
		const providerReq = {
			...transformedProviderReq,
			body: clampDeploymentOutputLimit(transformedProviderReq.body, deployment),
		};
		// 与 /v1/chat/completions 主路径一致：deployment 已确定，发往上游前按生效范围脱敏。
		applyPrivacyMaskingToUpstream(providerReq.body, privacyScopeTargetOf(deployment), "chat");
		lastUpstreamLogContext = createUpstreamLogContext(providerReq, undefined, undefined, deployment);
		// 部署并发满额时在这里按 FIFO 等名额；没有配置上限则不等待。
		const acquireActiveSlot = litellmRouter.acquireActiveRequestSlot;
		const releaseActiveSlot =
			typeof acquireActiveSlot === "function"
				? await acquireActiveSlot.call(litellmRouter, deployment)
				: (() => {
						const key = getDeploymentKey(deployment);
						litellmRouter.trackActiveRequest(key, 1);
						let released = false;
						return () => {
							if (!released) {
								released = true;
								litellmRouter.trackActiveRequest(key, -1);
							}
						};
					})();
		let stopKeepalive: () => void = () => undefined;

		try {
			stopKeepalive = await startSseKeepalive(req, res, deployment, "openai", SSE_KEEPALIVE_INTERVAL_MS / 1000);
			const timeoutSec = deployment.litellm_params.stream_timeout ?? deployment.litellm_params.timeout;
			const execution = await executeProviderRequest(providerReq, {
				readJson: false,
				signal: upstreamAbortController.signal,
				timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
			});
			const response = execution.response;
			lastUpstreamLogContext = createUpstreamLogContext(providerReq, response, undefined, deployment);
			if (!response.ok) {
				// executor 在 readJson:false 且非 2xx 时已消费响应体并写入 execution.body；
				// 再调 response.json() 只会得到 "Body has already been read" → {}，上游错误全丢。
				const errorBody = execution.body === undefined ? {} : execution.body;
				lastUpstreamLogContext = createUpstreamLogContext(providerReq, response, errorBody, deployment);
				throw attachUpstreamLogContext(
					new ApiError(
						response.status,
						`Provider 返回错误: ${redactConfiguredSecrets(describeUpstreamErrorBody(errorBody), { ...deployment.litellm_params, ...providerReq.headers })}`,
					),
					lastUpstreamLogContext,
				);
			}

			const spendInfo = buildDeploymentSpendInfo(deployment, providerReq.url);
			if (!provider.supportsStreaming() || !response.body) {
				const rawBody = await response.json();
				const transformed = provider.transformResponse(deployment.litellm_params.model, rawBody);
				lastUpstreamLogContext = createUpstreamLogContext(providerReq, response, rawBody, deployment);
				const completionStartTime = hasOpenAICompletionContent(transformed) ? markFirstContentFrame(req) : null;
				if (fallbackDepth === 0) {
					transformed.model = model;
				}
				calculateAndSetCost(transformed, model, spendInfo.customCostPerToken);
				spendCommitted = spend !== undefined;
				await spend?.settle({
					model: model,
					modelGroup: model,
					modelId: spendInfo.modelId,
					customLlmProvider: spendInfo.customLlmProvider,
					apiBase: spendInfo.apiBase,
					customCostPerToken: spendInfo.customCostPerToken,
					deploymentModel: spendInfo.deploymentModel,
					endTime: new Date(),
					completionStartTime: completionStartTime,
					messages: originalMessages,
					proxyServerRequestBody: originalRequestBody,
					response: transformed,
					upstreamLogContext: lastUpstreamLogContext,
					usage: transformed.usage as unknown as Record<string, unknown> | undefined,
					status: SpendLogStatus.Success,
					attemptedRetries: fallbackDepth,
					fallbackModels: fallbackModels,
					modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
					routingTrace: copyRoutingTrace(modelResolutionTrace),
				});
				res.json(stripInternalFields(transformed));
				return;
			}

			if (!res.headersSent) {
				res.setHeader("Content-Type", "text/event-stream");
				res.setHeader("Cache-Control", "no-cache");
				res.setHeader("Connection", "keep-alive");
				res.setHeader("X-Accel-Buffering", "no");
				const providerHeaders = (response as unknown as { _providerHeaders?: Record<string, string> })._providerHeaders;
				for (const [key, value] of Object.entries(providerHeaders ?? {})) {
					if (isForwardableUpstreamHeader(key) && !res.getHeader(key)) {
						res.setHeader(key, value);
					}
				}
			}

			let clientDisconnected = false;
			res.on("close", () => {
				if (!res.writableEnded) {
					clientDisconnected = true;
				}
			});
			const accumulator: ChatStreamAccumulator = { choices: new Map(), estimatedCompletionTokens: 0 };
			const checkpointRequestId = spend?.requestId;
			let streamingCheckpointScheduler: StreamingCheckpointScheduler<StreamingCheckpoint> | undefined;
			if (checkpointRequestId !== undefined && spend !== undefined) {
				const checkpointSink = spend.checkpointSink("streaming_execution");
				streamingCheckpointScheduler = new StreamingCheckpointScheduler<StreamingCheckpoint>(
					bindLiveCheckpoint<StreamingCheckpoint>(
						checkpointRequestId,
						() => {
							const response = buildAggregatedChatResponse(accumulator, fallbackDepth === 0 ? model : currentModel);
							const usage =
								accumulator.usage ??
								(accumulator.estimatedCompletionTokens > 0
									? {
											prompt_tokens: 0,
											completion_tokens: accumulator.estimatedCompletionTokens,
											total_tokens: accumulator.estimatedCompletionTokens,
										}
									: undefined);
							if (response === undefined && usage === undefined) {
								return null;
							}
							return {
								protocol: "chat_completions",
								state: "in_progress",
								response: (response ?? null) as Record<string, unknown> | null,
								usage: (usage ?? null) as Record<string, unknown> | null,
								upstream_request: (lastUpstreamLogContext?.request ?? null) as Record<string, unknown> | null,
								upstream_response: (lastUpstreamLogContext?.response ?? null) as Record<string, unknown> | null,
							};
						},
						checkpointSink,
					),
				);
			}
			let streamError: unknown;
			let downstreamError: unknown;
			let upstreamFirstChunkSeen = false;
			let usageChunkSent = false;
			const streamSession = new StreamSessionState();
			let retryBeforeOutput = false;

			try {
				const stream = guardReasoningStream(
					(provider as unknown as StreamingProvider).streamResponse(response),
					response,
					deployment,
				);
				const deploymentProvider = resolveDeploymentProvider(deployment);
				for await (const chunk of stream) {
					if (typeof chunk === "object" && chunk !== null) {
						const chunkRecord = chunk as unknown as Record<string, unknown>;
						const providerError = providerStreamChunkError(deploymentProvider, chunkRecord);
						if (providerError !== undefined) {
							recordUpstreamStreamError(chunkRecord);
							throw providerError;
						}
						if ("error" in chunkRecord) {
							recordUpstreamStreamError(chunkRecord);
							throw new Error(redactConfiguredSecrets(JSON.stringify(chunkRecord["error"]), deployment.litellm_params));
						}
					}
					// 包络块和思考增量都没有给出答案；上游在这之前断流时仍应继续尝试下一个 fallback 候选。
					streamSession.observe(chunk);
					if (fallbackDepth === 0) {
						chunk.model = model;
					}
					if (!upstreamFirstChunkSeen) {
						upstreamFirstChunkSeen = true;
						noteUpstreamFirstChunk();
						litellmRouter.recordDeploymentTtft?.(deployment, Date.now() - execution.startedAtMs);
					}
					accumulateChatChunk(accumulator, chunk);
					streamingCheckpointScheduler?.onChunk();
					if (!clientDisconnected) {
						const strippedChunk = stripInternalFields(chunk) as Record<string, unknown>;
						const choices = Array.isArray(strippedChunk["choices"]) ? strippedChunk["choices"] : [];
						const chunkUsage = strippedChunk["usage"];
						// Provider 可为内部计费请求用量；客户端仍按原始 include_usage 选项接收。
						if (!includeStreamUsage) {
							delete strippedChunk["usage"];
						}
						if (!includeStreamUsage && chunkUsage !== undefined && choices.length === 0) {
							continue;
						}
						const publicChunk =
							includeStreamUsage && chunkUsage === undefined
								? { ...strippedChunk, usage: null }
								: includeStreamUsage && chunkUsage && typeof chunkUsage === "object"
									? { ...strippedChunk, usage: toOpenAIUsage(chunkUsage as Usage) }
									: strippedChunk;
						usageChunkSent ||= choices.length === 0 && publicChunk["usage"] !== null && publicChunk["usage"] !== undefined;
						writeOpenAICompletionChunk(req, res, publicChunk);
					}
				}
				if (!clientDisconnected) {
					if (includeStreamUsage && !usageChunkSent && accumulator.usage) {
						res.write(
							`data: ${JSON.stringify({
								id: accumulator.id ?? "",
								object: "chat.completion.chunk",
								created: accumulator.created ?? Math.floor(Date.now() / 1000),
								model: accumulator.model ?? (fallbackDepth === 0 ? model : currentModel),
								choices: [],
								usage: toOpenAIUsage(accumulator.usage),
							})}\n\n`,
						);
					}
					res.write("data: [DONE]\n\n");
				}
			} catch (err) {
				const streamFailure = err instanceof Error ? err : new Error(String(err));
				streamFailure.message = redactConfiguredSecrets(streamFailure.message, {
					...deployment.litellm_params,
					...providerReq.headers,
				});
				streamError = streamFailure;
				const nextBeforeOutputFallback =
					!streamSession.answerLocked && !clientDisconnected && !upstreamAbortController.signal.aborted
						? getNextStreamingFallback(litellmRouter, currentModel, model, fallbackModels)
						: null;
				retryBeforeOutput =
					!streamSession.answerLocked &&
					!clientDisconnected &&
					!upstreamAbortController.signal.aborted &&
					nextBeforeOutputFallback !== null;
				if (!retryBeforeOutput) {
					if (streamSession.answerLocked) {
						streamFallbackDecision = recordStreamFallbackDecision(
							{
								outcome: "skipped",
								reason: "answer_committed",
								attempted_models: [...fallbackModels],
								...(streamSession.lockedBy === undefined ? {} : { locked_by: streamSession.lockedBy }),
							},
							"chat_completions",
						);
					} else if (upstreamAbortController.signal.aborted) {
						streamFallbackDecision = recordStreamFallbackDecision(
							{ outcome: "aborted", reason: "client_aborted", attempted_models: [...fallbackModels] },
							"chat_completions",
						);
					} else if (!clientDisconnected) {
						streamFallbackDecision = recordStreamFallbackDecision(
							{
								outcome: "exhausted",
								reason:
									nextBeforeOutputFallback === null && fallbackDepth === 0
										? "no_fallback_plan"
										: "all_candidates_attempted",
								attempted_models: [...fallbackModels],
							},
							"chat_completions",
						);
					}
					if (streamFallbackDecision !== undefined) {
						attachStreamFallbackDecision(streamFailure, streamFallbackDecision);
					}
				}
				if (!retryBeforeOutput && !clientDisconnected) {
					litellmRouter.recordDeploymentFailure?.(deployment, streamFailure);
				}
				logger.error("流式响应处理异常", { error: streamFailure });
				if (!retryBeforeOutput && !clientDisconnected) {
					// SSE 已开始写出，错误只能以流内帧下发；这里给下游保留真实分类
					// （429 → rate_limit_exceeded），否则流式与同错误的非流式 429 响应行为不一致。
					const classification = classifyClientError(streamFailure);
					downstreamError = {
						error: {
							message: String(streamFailure),
							type: classification.openAiType,
							param: null,
							code: classification.code,
						},
					};
					res.write(`data: ${JSON.stringify(downstreamError)}\n\n`);
				}
			} finally {
				stopKeepalive();
				await streamingCheckpointScheduler?.dispose();
				if (!retryBeforeOutput) {
					if (!res.writableEnded) {
						res.end();
					}
					if (spend !== undefined) {
						if (streamError === undefined && fallbackDepth > 0 && streamFallbackDecision === undefined) {
							streamFallbackDecision = recordStreamFallbackDecision(
								{
									outcome: "fallback_succeeded",
									reason: "failure_before_answer",
									attempted_models: [...fallbackModels],
								},
								"chat_completions",
							);
						}
						const responseForLog = buildAggregatedChatResponse(accumulator, fallbackDepth === 0 ? model : currentModel);
						const usage =
							accumulator.usage ??
							(accumulator.estimatedCompletionTokens > 0
								? {
										prompt_tokens: 0,
										completion_tokens: accumulator.estimatedCompletionTokens,
										total_tokens: accumulator.estimatedCompletionTokens,
									}
								: undefined);
						const spendDetails = {
							model: model,
							modelGroup: model,
							modelId: spendInfo.modelId,
							customLlmProvider: spendInfo.customLlmProvider,
							apiBase: spendInfo.apiBase,
							customCostPerToken: spendInfo.customCostPerToken,
							deploymentModel: spendInfo.deploymentModel,
							messages: originalMessages,
							proxyServerRequestBody: originalRequestBody,
							response: responseForLog,
							downstreamError: downstreamError,
							upstreamLogContext: lastUpstreamLogContext,
							usage: usage as unknown as Record<string, unknown> | undefined,
							attemptedRetries: fallbackDepth,
							fallbackModels: fallbackModels,
							modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
							routingTrace: copyRoutingTrace(modelResolutionTrace),
							metadataOverrides:
								streamFallbackDecision === undefined ? undefined : { stream_fallback: streamFallbackDecision },
						};
						// 与旧 finalize 的位置一致：进入结算就算终结动作已发起。
						spendCommitted = true;
						// 成功只结算；失败由 use case 统一「落失败账 + 释放预留」，而且它自己吞掉账务异常。
						const settlement =
							streamError === undefined
								? spend.settle({ ...spendDetails, status: SpendLogStatus.Success, endTime: new Date() })
								: spend.fail({
										...spendDetails,
										error: streamError,
										...failureSpendOutcome(streamError),
										endTime: new Date(),
									});
						try {
							await settlement;
						} catch (accountingError) {
							// SSE headers 已发送，无法再返回 503；保留错误日志供运维重试账务。
							logger.error("流式花费账务提交失败", { error: accountingError, requestId: spend.requestId });
						}
					}
				}
			}
			if (retryBeforeOutput) {
				throw streamError;
			}
			return;
		} catch (err) {
			if (err !== null && typeof err === "object" && "name" in err && err.name === "AbortError") {
				throw err;
			}
			if (spendCommitted) {
				throw err;
			}
			if (getUpstreamLogContext(err) === undefined && err !== null && typeof err === "object") {
				attachUpstreamLogContext(err as object, lastUpstreamLogContext);
			}
			const currentError = err instanceof Error ? err : new Error(String(err));
			lastError = err;
			informativeError =
				informativeError === undefined ? currentError : chooseInformativeProviderError(informativeError, currentError);
			if (litellmRouter.recordDeploymentFailure) {
				litellmRouter.recordDeploymentFailure(deployment, err instanceof Error ? err : new Error(String(err)));
			} else {
				litellmRouter.markFailed(getDeploymentKey(deployment));
			}
			const nextFallback = getNextStreamingFallback(litellmRouter, currentModel, model, fallbackModels);
			if (!nextFallback) {
				break;
			}
			appendRoutingTrace(modelResolutionTrace, {
				fromModel: currentModel,
				toResolution: nextFallback,
				routingType: "general_fallback",
				error: err instanceof Error ? err : new Error(String(err)),
				attemptedDeployment: deployment.model_name,
			});
			fallbackDepth++;
			currentModel = nextFallback.inputModel;
			fallbackModels.push(nextFallback.resolvedModel);
			// 上游失败导致的换模型同样要立刻反映到在途行，不能等下一个成功交换。
			publishModelResolutionTrace(modelResolutionTrace);
		} finally {
			stopKeepalive();
			releaseActiveSlot();
		}
	}

	// 所有部署和 fallback 均失败；lastError 存在说明打到过 provider（透传其错误）。
	// 无 lastError 说明连候选部署都没有，按模型存在性分流（对齐 PY route_llm_request
	// 校验层与非流式 RouterExecution 的 hasModel 判定）：
	// 模型不存在 → 400 ProxyModelNotFoundError；模型存在但全部署冷却 → 429 no-deployments。
	const terminalError =
		lastError ??
		(!litellmRouter.hasModel(model)
			? buildInvalidModelError(formatInvalidModelMessage(CHAT_COMPLETIONS_ROUTE_NAME, model))
			: ApiError.noDeploymentsAvailable(model, litellmRouter.getNoAvailableDeploymentInfo(model)));
	// 最终异常保留最后一跳的上游日志上下文（账务归因），但状态码可以来自此前
	// 已经确认的 429/503，而不是后续无状态错误退化出的 500。
	const informativeStatus = providerErrorStatus(informativeError);
	const finalError =
		informativeStatus !== undefined &&
		informativeError !== undefined &&
		lastError instanceof Error &&
		providerErrorStatus(lastError) === undefined
			? attachUpstreamLogContext(
					carryProviderFailure(new ApiError(informativeStatus, lastError.message), informativeError ?? lastError),
					getUpstreamLogContext(lastError) ?? lastUpstreamLogContext,
				)
			: terminalError;
	const finalFallbackDecision =
		streamFallbackDecision ??
		recordStreamFallbackDecision(
			{
				outcome: "exhausted",
				reason: modelResolutionTrace.routingTrace.length === 0 ? "no_fallback_plan" : "all_candidates_attempted",
				attempted_models: [...fallbackModels],
			},
			"chat_completions",
		);
	attachStreamFallbackDecision(finalError, finalFallbackDecision);
	await spend?.fail({
		model: model,
		modelGroup: model,
		messages: originalMessages,
		proxyServerRequestBody: originalRequestBody,
		error: finalError,
		upstreamLogContext: getUpstreamLogContext(finalError) ?? lastUpstreamLogContext,
		...failureSpendOutcome(finalError),
		endTime: new Date(),
		attemptedRetries: modelResolutionTrace.fallbackDepth,
		maxRetries: litellmRouter.maxFallbacks,
		fallbackModels: [...modelResolutionTrace.fallbackModels],
		modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
		routingTrace: copyRoutingTrace(modelResolutionTrace),
		metadataOverrides: { stream_fallback: finalFallbackDecision },
	});
	throw finalError;
}

/**
 * Runs the hidden multi-turn vision loop before exposing any bytes, then emits
 * one protocol-valid public Chat Completions stream. Internal tool calls can
 * therefore never leak even when the client requested streaming.
 * @param litellmRouter
 * @param model
 * @param messages
 * @param optionalParams
 * @param res
 * @param context
 */
async function handlePrivateVisionStreamingResponse(
	litellmRouter: LiteLLMRouter,
	model: string,
	messages: Message[],
	optionalParams: Record<string, unknown>,
	res: import("express").Response,
	context: {
		req: import("express").Request;
		/** 数据库实例：能力审计与图片存储仍直接用它，记账已全部交给 spend 会话。 */
		db: DrizzleDb;
		spend: SpendSession | undefined;
		modelResolutionTrace: ModelResolutionTraceCollector;
		originalMessages: Message[];
		originalRequestBody: Record<string, unknown>;
		imageHistory?: ImageCompletionHistory;
		visionImageStore: VisionImageStore;
		preparedWeb?: PreparedWebRequest<Record<string, unknown>>;
	},
): Promise<void> {
	const { req, db, spend, modelResolutionTrace, originalMessages, originalRequestBody, visionImageStore, imageHistory, preparedWeb } =
		context;
	const spendRequestId = spend?.requestId;
	const visionAudit = createVisionCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
	const webAudit = createWebCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
	const imageGenerationAudit = createImageGenerationCapabilityAuditHook({ db: db, req: req, parentRequestId: spendRequestId });
	// capability agent loop 每轮的主模型调用改为向上游请求流式（即使 agent loop 内部强制
	// stream:false 也要流式），边累积边 checkpoint，使「进行中」时能看到主模型的流式中间响应；
	// complete 回调在流结束后返回累积的完整响应供 agent loop 决策（解析 tool_use）。
	let currentAccumulator: ChatStreamAccumulator | undefined;
	let chatSseStarted = false;
	let visibleText = "";
	// capability 分支向上游请求流式后，从 streamResult 提取上游上下文供 checkpoint 记录
	let currentUpstreamLogContext: UpstreamLogContext | undefined;
	const checkpointRequestId = spendRequestId;
	const checkpointSink = spend?.checkpointSink("streaming_execution");
	let streamingCheckpointScheduler: StreamingCheckpointScheduler<StreamingCheckpoint> | undefined;
	if (checkpointRequestId !== undefined && checkpointSink !== undefined) {
		streamingCheckpointScheduler = new StreamingCheckpointScheduler<StreamingCheckpoint>(
			bindLiveCheckpoint<StreamingCheckpoint>(
				checkpointRequestId,
				() => {
					const acc = currentAccumulator;
					if (!acc) {
						return null;
					}
					const response = buildAggregatedChatResponse(acc, model);
					const usage =
						acc.usage ??
						(acc.estimatedCompletionTokens > 0
							? {
									prompt_tokens: 0,
									completion_tokens: acc.estimatedCompletionTokens,
									total_tokens: acc.estimatedCompletionTokens,
								}
							: undefined);
					if (response === undefined && usage === undefined) {
						return null;
					}
					return {
						protocol: "chat_completions",
						state: "in_progress",
						response: (response ?? null) as Record<string, unknown> | null,
						usage: (usage ?? null) as Record<string, unknown> | null,
						upstream_request: (currentUpstreamLogContext?.request ?? null) as Record<string, unknown> | null,
						upstream_response: (currentUpstreamLogContext?.response ?? null) as Record<string, unknown> | null,
					};
				},
				checkpointSink,
			),
		);
	}

	const result = await runOpenAIBuiltinCapabilityAgentLoop(
		litellmRouter,
		model,
		messages as unknown as Array<Record<string, unknown>>,
		optionalParams,
		async (completionModel, completionMessages, params) => {
			const streamResult = await litellmRouter.completion(
				completionModel,
				completionMessages,
				{ ...params, stream: true },
				modelResolutionTrace,
			);
			const stream = (streamResult as { stream?: AsyncGenerator<ModelResponseStream> })["stream"];
			if (stream === undefined) {
				return streamResult;
			}
			const accumulator: ChatStreamAccumulator = { choices: new Map(), estimatedCompletionTokens: 0 };
			currentAccumulator = accumulator;
			currentUpstreamLogContext = getUpstreamLogContext(streamResult);
			for await (const chunk of stream) {
				if (chunk && typeof chunk === "object") {
					const choices = (chunk as unknown as Record<string, unknown>)["choices"];
					if (Array.isArray(choices)) {
						for (const item of choices) {
							const delta = (item as Record<string, unknown>)["delta"] as Record<string, unknown> | undefined;
							if (delta === undefined) {
								continue;
							}
							const visible: Record<string, unknown> = {};
							if (typeof delta["content"] === "string" && delta["content"].length > 0) {
								visible["content"] = delta["content"];
								visibleText += delta["content"];
							}
							if (typeof delta["reasoning_content"] === "string" && delta["reasoning_content"].length > 0) {
								visible["reasoning_content"] = delta["reasoning_content"];
							}
							if (Object.keys(visible).length === 0) {
								continue;
							}
							const head = {
								id: (chunk as unknown as Record<string, unknown>)["id"],
								object: "chat.completion.chunk",
								created: (chunk as unknown as Record<string, unknown>)["created"],
								model: (chunk as unknown as Record<string, unknown>)["model"],
							};
							if (!chatSseStarted) {
								chatSseStarted = true;
								if (!res.headersSent) {
									res.setHeader("Content-Type", "text/event-stream");
									res.setHeader("Cache-Control", "no-cache");
									res.setHeader("Connection", "keep-alive");
									res.setHeader("X-Accel-Buffering", "no");
								}
								res.write(
									`data: ${JSON.stringify({ ...head, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`,
								);
							}
							writeOpenAICompletionChunk(req, res, { ...head, choices: [{ index: 0, delta: visible, finish_reason: null }] });
						}
					}
					accumulateChatChunk(accumulator, chunk as ModelResponseStream);
					streamingCheckpointScheduler?.onChunk();
				}
			}
			return finalizeStreamedCompletion(accumulator, completionModel, streamResult);
		},
		{
			visionAudit: visionAudit,
			imageGenerationAudit: imageGenerationAudit,
			imageHistory: imageHistory,
			webAudit: webAudit,
			visionImageStore: visionImageStore,
			preparedWeb: preparedWeb,
		},
	);
	await streamingCheckpointScheduler?.dispose();
	const spendInfo = (result as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
	calculateAndSetCost(result as unknown as ModelResponse, model, spendInfo?.customCostPerToken);
	if (result["_fallbackDepth"] === 0) {
		result["model"] = model;
	}
	const response = result as unknown as ModelResponse;
	const choice = response.choices?.[0];
	if (!choice) {
		throw ApiError.unavailable("识图 Agent Loop 没有返回 completion choice");
	}

	const usage = response.usage;
	if (!res.headersSent) {
		const providerHeaders = (result as { _providerHeaders?: Record<string, string> })._providerHeaders;
		for (const [key, value] of Object.entries(providerHeaders ?? {})) {
			if (isForwardableUpstreamHeader(key) && !res.getHeader(key)) {
				res.setHeader(key, value);
			}
		}
		res.setHeader("Content-Type", "text/event-stream");
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Connection", "keep-alive");
		res.setHeader("X-Accel-Buffering", "no");
	}
	const id = response.id;
	const created = response.created;
	const publicModel = response.model || model;
	const base = { id: id, object: "chat.completion.chunk", created: created, model: publicModel };
	if (!chatSseStarted) {
		res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] })}\n\n`);
	}
	const delta: Record<string, unknown> = {};
	if (typeof choice.message.content === "string" && choice.message.content.length > 0) {
		delta["content"] = choice.message.content;
	}
	if (choice.message.reasoning_content) {
		delta["reasoning_content"] = choice.message.reasoning_content;
	}
	if (choice.message.tool_calls?.length) {
		delta["tool_calls"] = choice.message.tool_calls.map((call, index) => ({
			index: index,
			id: call.id,
			type: "function",
			function: { name: call.function.name, arguments: call.function.arguments },
		}));
	}
	const generatedMessage = choice.message as unknown as Record<string, unknown>;
	if (generatedMessage["image"] !== undefined) {
		delta["image"] = generatedMessage["image"];
	}
	if (generatedMessage["images"] !== undefined) {
		delta["images"] = generatedMessage["images"];
	}
	// Text may already be on the wire. A newly generated image and its final public
	// tool calls still have to be delivered exactly once, including in that case.
	if (chatSseStarted && Array.isArray(generatedMessage.images) && generatedMessage.images.length) {
		const caption = result["_builtinImageCaption"];
		if (typeof caption !== "string" || visibleText.endsWith(caption)) {
			delete delta.content;
		}
		delete delta.reasoning_content;
	} else if (chatSseStarted) {
		for (const field of Object.keys(delta)) {
			delete delta[field];
		}
	}
	await imageHistory?.bind({
		role: "assistant",
		content: chatSseStarted ? visibleText + (typeof delta.content === "string" ? delta.content : "") : choice.message.content,
		tool_calls: delta.tool_calls,
	});
	if (Object.keys(delta).length > 0) {
		writeOpenAICompletionChunk(req, res, { ...base, choices: [{ index: 0, delta: delta, finish_reason: null }] });
	}
	res.write(
		`data: ${JSON.stringify({
			...base,
			choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }],
			...(shouldIncludeStreamUsage(optionalParams) ? { usage: null } : {}),
		})}\n\n`,
	);
	if (shouldIncludeStreamUsage(optionalParams) && usage) {
		res.write(`data: ${JSON.stringify({ ...base, choices: [], usage: toOpenAIUsage(usage) })}\n\n`);
	}
	res.write("data: [DONE]\n\n");
	res.end();

	if (spend !== undefined) {
		const metadata = getResultModelResolutionMetadata(result);
		await spend.settle({
			model: model,
			modelGroup: model,
			modelId: spendInfo?.modelId,
			customLlmProvider: spendInfo?.customLlmProvider,
			apiBase: spendInfo?.apiBase,
			customCostPerToken: spendInfo?.customCostPerToken,
			deploymentModel: spendInfo?.deploymentModel,
			endTime: new Date(),
			messages: originalMessages,
			proxyServerRequestBody: originalRequestBody,
			response: result,
			upstreamLogContext: getUpstreamLogContext(result),
			usage: usage as unknown as Record<string, unknown> | undefined,
			status: SpendLogStatus.Success,
			attemptedRetries: metadata.attemptedRetries,
			fallbackModels: metadata.fallbackModels,
			modelResolutionChain: copyModelResolutionChain(modelResolutionTrace),
			routingTrace: metadata.routingTrace ?? copyRoutingTrace(modelResolutionTrace),
		});
	}
}
