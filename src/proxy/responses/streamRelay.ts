/**
 * 流式中转：把上游流翻译成下游 SSE，并完成记账收尾。
 *
 * 两条链路在这里汇合——能力循环的合成流，和普通上游 chat / 原生 Responses 流。它们共用的
 * 是同一套「先鉴权记账、边收边发、终态必须落地」的时序，所以放在一起；具体事件怎么写由
 * streamMapping 负责。流的结束时间取终态写出或中断的时刻，检查点必须先于结算落库，
 * 但这两步的耗时都不属于流式响应。
 */

import { randomUUID } from "node:crypto";
import { runOpenAIBuiltinCapabilityAgentLoop } from "../../capabilities/BuiltinCapabilityRunner";
import {
	createImageGenerationCapabilityAuditHook,
	createVisionCapabilityAuditHook,
	createWebCapabilityAuditHook,
} from "../../capabilities/BuiltinCapabilityAudit";
import type { DeploymentSpendInfo } from "../../types/spendInfo";
import { prepareOpenAIImageGenerationRequest } from "../../capabilities/ImageGenerationCapability";
import { prepareOpenAIVisionRequest } from "../../capabilities/VisionCapability";
import { prepareOpenAIWebRequest } from "../../capabilities/WebCapability";
import { ApiError } from "../../core/api/ApiError";
import { classifyProviderStreamEvent } from "../../core/api/providerErrorPolicy";
import { providerErrorFromResolution } from "../../core/api/ProviderFailure";
import { RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE } from "../../core/stream/StreamSemantics";
import { runWithClientSignal } from "../../router/RequestRoutingContext";
import { getResultModelResolutionMetadata } from "../../router/ModelResolutionTrace";
import { ROUTER_CALL_TYPE_PARAM, ROUTER_RESPONSES_BODY_PARAM } from "../../router/Router";
import { getUpstreamLogContext, UPSTREAM_STREAM_RESPONSE_KEY } from "../../router/UpstreamLogContext";
import { bindLiveCheckpoint } from "../../spend/LiveCheckpointBinding";
import { markFirstContentFrame } from "../../spend/FirstContentFrame";
import { calculateAndSetCost } from "../../spend/log/SpendCost";
import { StreamingCheckpointScheduler, type StreamingCheckpoint } from "../../spend/StreamingCheckpointScheduler";
import { getKeepaliveDeployment, startSseKeepalive } from "../SseKeepalive";
import { accumulateChatChunk, finalizeStreamedCompletion, type ChatStreamAccumulator } from "../../core/stream/ChatStreamAccumulator";
import { hasNativeResponsesContent, isRecord, NativeResponsesAccumulator } from "../../core/stream/NativeResponsesAccumulator";
import type { Message, ModelResponse, ModelResponseStream, Usage } from "../../types/openai";
import { SpendLogStatus } from "../../types/spend";
import { createNativeCapabilityCaller, createNativeResponsesCapabilityCompletion, createPlainWorkerCompletion } from "./capability";
import { chatMessagesToResponsesInput, mapNativeResponsesToChatCompletion, restoreNativeResponsesPayload } from "./responseConversion";
import { logger } from "./logging";
import { collectResponsesToolDeclarations } from "./requestConversion";
import { commitResponsesSpend } from "./spend";
import {
	assertStreamReadable,
	buildStreamResponse,
	consumeChatStreamChunk,
	copyBuiltinBookkeeping,
	copyProviderHeaders,
	createNativeEventParser,
	errorMessage,
	isAsyncIterable,
	nativeResponsesEventToChatChunk,
	publicUpstreamResponseBody,
	streamErrorCode,
	toNativeResponseEvents,
	withUpstreamResponseBody,
	writeCompletedEvents,
	writeEvent,
	writeTerminalEvent,
} from "./streamMapping";
import { stripPrivateToolDeltas } from "./toolRegistry";
import type { ResponsesStreamContext, ResponsesStreamState } from "./types";

/**
 * 处理一次流式 Responses 请求。
 *
 * 先判断是否需要能力循环：能力主轮边收边发，工具执行保持非流式；普通链路把上游 chat 流
 * 或原生 Responses 流翻译成下游事件。两条链路共用同一套事件写入与记账收尾。
 * @param context - 端点装配好的请求上下文
 */
export async function handleResponsesStream(context: ResponsesStreamContext): Promise<void> {
	const { req, res } = context;
	const client = new AbortController();
	const onClose = (): void => {
		if (!res.writableEnded && !client.signal.aborted) {
			client.abort(Object.assign(new Error("client aborted"), { name: "AbortError" }));
		}
	};
	req.once("aborted", onClose);
	res.once("close", onClose);
	try {
		// 鉴权和预算预留期间连接可能已经关闭，close 不会重放。
		if (req.aborted || res.destroyed || res.closed) {
			onClose();
		}
		await runWithClientSignal(client.signal, () => relayResponsesStream(context, client.signal));
	} catch (error) {
		// 响应头写入等交接步骤也可能在开始读流前失败。
		client.abort(error);
		throw error;
	} finally {
		req.off("aborted", onClose);
		res.off("close", onClose);
	}
}

// 上游可能不响应 abort（例如自定义迭代器）。只保留当前一次读取的拒绝回调，
// 避免每一帧都向同一个长期未完成的 Promise 追加一个 race 分支。
async function* readResponsesStream(stream: AsyncIterable<unknown>, signal: AbortSignal): AsyncGenerator<unknown> {
	const iterator = stream[Symbol.asyncIterator]();
	let rejectRead: ((reason: unknown) => void) | undefined;
	const interrupt = (): void => rejectRead?.(signal.reason);
	signal.addEventListener("abort", interrupt, { once: true });
	let done = false;
	try {
		while (!done) {
			signal.throwIfAborted();
			const current = await new Promise<IteratorResult<unknown>>((resolve, reject) => {
				rejectRead = reject;
				iterator.next().then(resolve, reject);
			});
			rejectRead = undefined;
			if (current.done) {
				done = true;
			} else {
				yield current.value;
			}
		}
	} finally {
		signal.removeEventListener("abort", interrupt);
		if (!done) {
			// 调用 return 先归还上游名额，不等仍阻塞在 next 的生成器或记账落库。
			void iterator.return?.().catch(() => undefined);
		}
	}
}

async function beginResponsesStream(context: ResponsesStreamContext, streamResult: Record<string, unknown>): Promise<() => void> {
	const { res, req, litellmRouter, model } = context;
	if (!res.headersSent) {
		copyProviderHeaders(streamResult, res);
		res.status(200);
		res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
		res.setHeader("Cache-Control", "no-cache");
		res.setHeader("Connection", "keep-alive");
		res.setHeader("X-Accel-Buffering", "no");
	}

	res.flushHeaders();
	try {
		const deployment = getKeepaliveDeployment(
			litellmRouter,
			model,
			(streamResult["_spendInfo"] as DeploymentSpendInfo | undefined)?.modelId,
		);
		return await startSseKeepalive(req, res, deployment);
	} catch {
		// 心跳只用于维持连接。读取设置失败也要接管并消费已取得的上游流。
		logger.warn("Responses 心跳初始化失败，本次继续转发但不发送心跳");
		return () => undefined;
	}
}

async function relayResponsesStream(context: ResponsesStreamContext, signal: AbortSignal): Promise<void> {
	const {
		litellmRouter,
		model,
		messages,
		optionalParams,
		requestBody,
		req,
		res,
		db,
		requestId,
		spend,
		visionImageStore,
		toolRegistry,
		modelResolutionTrace,
	} = context;
	const state: ResponsesStreamState = {
		responseId: `resp_${randomUUID()}`,
		createdAt: Math.floor(Date.now() / 1000),
		model: model,
		instructions: requestBody.instructions ?? null,
		output: [],
		tools: new Map(),
		text: "",
		refusal: "",
		reasoning: "",
		nextContentIndex: 0,
		sequence: 0,
		terminalSent: false,
		toolRegistry: toolRegistry,
		readableFrames: 0,
		unreadableFrames: 0,
	};
	let capabilitySseStarted = false;
	let streamResult: Record<string, unknown>;
	try {
		signal.throwIfAborted();
		const capabilityMessages = messages as unknown as Array<Record<string, unknown>>;
		const nativeResponses = litellmRouter.supportsNativeResponses?.(model) ?? false;
		const preparedVision = await prepareOpenAIVisionRequest(litellmRouter, model, capabilityMessages, visionImageStore);
		const preparedImageGeneration = await prepareOpenAIImageGenerationRequest(
			litellmRouter,
			model,
			capabilityMessages,
			visionImageStore,
		);
		const hostedWebToolDeclarations = nativeResponses
			? []
			: collectResponsesToolDeclarations(requestBody).effective.filter(
					(tool) => typeof tool?.type === "string" && tool.type.startsWith("web_"),
				);
		const capabilityDeclaredTools = [...toolRegistry.chatTools, ...hostedWebToolDeclarations];
		const preparedWeb = await prepareOpenAIWebRequest(litellmRouter, model, capabilityMessages, capabilityDeclaredTools);
		signal.throwIfAborted();
		if (preparedVision || preparedImageGeneration || preparedWeb) {
			// 工具执行与 worker 调用保持非流式；主模型轮的可见文本边收边发。
			if (!res.headersSent) {
				res.status(200);
				res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
				res.setHeader("Cache-Control", "no-cache");
				res.setHeader("Connection", "keep-alive");
				res.setHeader("X-Accel-Buffering", "no");
			}
			res.flushHeaders();
			capabilitySseStarted = true;
			// 能力循环内部会调用主模型与多个 worker，它们各自可能被路由到不同部署。
			// 这条链路固定使用客户端请求的模型名，避免响应对象的 model 变成某个内部 worker。
			state.pinnedToRequestModel = true;
			writeEvent(res, state, "response.created", {
				response: buildStreamResponse(state, requestBody, "in_progress", null),
			});
			writeEvent(res, state, "response.in_progress", {
				response: buildStreamResponse(state, requestBody, "in_progress", null),
			});
			const nativeCompletion = nativeResponses
				? createNativeResponsesCapabilityCompletion(litellmRouter, context.upstreamBody, capabilityMessages, toolRegistry)
				: undefined;
			// 支持原生 Responses 的 provider：能力主轮也走原生协议。能力循环内部仍以 chat 形态
			// 记账，但每一轮都用原生 Responses 请求体发往上游，客户端收到的就是上游的
			// reasoning/文本增量，而不是“responses→chat→responses”往返后的合成结果。
			const nativeStreaming = nativeResponses
				? createNativeCapabilityCaller(litellmRouter, context.upstreamBody, capabilityMessages, toolRegistry, true)
				: undefined;
			const chatStreamingMainTurn = async (
				completionModel: string,
				completionMessages: Message[],
				params: Record<string, unknown>,
			): Promise<Record<string, unknown>> => {
				const chatParams: Record<string, unknown> = { ...params, stream: true };
				delete chatParams[ROUTER_CALL_TYPE_PARAM];
				delete chatParams[ROUTER_RESPONSES_BODY_PARAM];
				return await litellmRouter.completion(completionModel, completionMessages as never, chatParams);
			};
			const streamingMainTurn = async (
				completionModel: string,
				completionMessages: Message[],
				params: Record<string, unknown>,
			): Promise<Record<string, unknown>> => {
				let streamed: Record<string, unknown>;
				if (nativeStreaming) {
					try {
						streamed = await nativeStreaming(completionModel, completionMessages, params);
					} catch {
						signal.throwIfAborted();
						// 原生流失败时退回 chat，保持既有可用性兜底。
						try {
							streamed = await chatStreamingMainTurn(completionModel, completionMessages, params);
						} catch (error) {
							signal.throwIfAborted();
							if (nativeCompletion) {
								return nativeCompletion(completionModel, completionMessages, params);
							}
							throw error;
						}
					}
				} else {
					try {
						streamed = await chatStreamingMainTurn(completionModel, completionMessages, params);
					} catch (error) {
						signal.throwIfAborted();
						// 上游不支持流式时回退到既有非流式能力调用。
						if (nativeCompletion) {
							return nativeCompletion(completionModel, completionMessages, params);
						}
						throw error;
					}
				}
				const upstreamStream = streamed["stream"];
				if (!isAsyncIterable(upstreamStream)) {
					// 部分供应商即使请求 stream 也只返回完整 SSE 文本，这里就地解析。
					const rawBody = streamed["body"];
					if (typeof rawBody === "string" && rawBody.includes("data:")) {
						const bufferedAccumulator = new NativeResponsesAccumulator();
						for (const record of toNativeResponseEvents(rawBody)) {
							bufferedAccumulator.accumulate(record);
							const chunk = nativeResponsesEventToChatChunk(record);
							if (chunk === undefined) {
								continue;
							}
							consumeChatStreamChunk(chunk, state, res);
						}
						const bufferedFinalResponse = bufferedAccumulator.finalResponse();
						const bufferedSnapshot = bufferedAccumulator.snapshot();
						if (bufferedSnapshot !== null) {
							const mapped = mapNativeResponsesToChatCompletion(
								bufferedSnapshot,
								toolRegistry,
								bufferedFinalResponse?.["status"],
							);
							if (bufferedFinalResponse !== undefined) {
								mapped[UPSTREAM_STREAM_RESPONSE_KEY] = bufferedFinalResponse;
							}
							for (const [key, value] of Object.entries(streamed)) {
								if (key.startsWith("_")) {
									mapped[key] = value;
								}
							}
							return mapped;
						}
					}
					return streamed;
				}
				if (streamed["_responseProtocol"] === "responses") {
					// 原生 Responses SSE：转成内部 chat chunk 后走同一条下发管道。
					const nativeAccumulator = new NativeResponsesAccumulator();
					const parseNativeEvents = createNativeEventParser();
					for await (const raw of readResponsesStream(upstreamStream, signal)) {
						for (const record of parseNativeEvents(raw)) {
							nativeAccumulator.accumulate(record);
							const chunk = nativeResponsesEventToChatChunk(record);
							if (chunk === undefined) {
								continue;
							}
							consumeChatStreamChunk(chunk, state, res);
						}
					}
					const finalResponse = nativeAccumulator.finalResponse();
					const snapshot = nativeAccumulator.snapshot();
					if (snapshot === null) {
						return streamed;
					}
					const mapped = mapNativeResponsesToChatCompletion(snapshot, toolRegistry, finalResponse?.["status"]);
					if (finalResponse !== undefined) {
						mapped[UPSTREAM_STREAM_RESPONSE_KEY] = finalResponse;
					}
					// 流式包装上的计费/追踪元数据不在累加结果里，需要显式带回。
					for (const [key, value] of Object.entries(streamed)) {
						if (key.startsWith("_")) {
							mapped[key] = value;
						}
					}
					return mapped;
				}
				const accumulator: ChatStreamAccumulator = { choices: new Map(), estimatedCompletionTokens: 0 };
				for await (const chunk of readResponsesStream(upstreamStream, signal)) {
					consumeChatStreamChunk(stripPrivateToolDeltas(chunk), state, res);
					accumulateChatChunk(accumulator, chunk as ModelResponseStream);
				}
				const finalized = finalizeStreamedCompletion(accumulator, completionModel, streamed);
				finalized[UPSTREAM_STREAM_RESPONSE_KEY] = publicUpstreamResponseBody(finalized);
				return finalized;
			};
			const finalResult = await runOpenAIBuiltinCapabilityAgentLoop(
				litellmRouter,
				model,
				capabilityMessages,
				optionalParams,
				streamingMainTurn,
				{
					imageHistory: context.imageHistory,
					visionAudit: createVisionCapabilityAuditHook({ db: db, req: req, parentRequestId: requestId }),
					imageGenerationAudit: createImageGenerationCapabilityAuditHook({
						db: db,
						req: req,
						parentRequestId: requestId,
					}),
					webAudit: createWebCapabilityAuditHook({ db: db, req: req, parentRequestId: requestId }),
					visionImageStore: visionImageStore,
					preparedVision: preparedWeb ? undefined : preparedVision,
					preparedWeb: preparedWeb,
					workerComplete: createPlainWorkerCompletion(litellmRouter),
				},
			);
			// All visible text is already accumulated. The synthetic stream will emit the
			// final public tools and images next, so register their exact branch first.
			const imageCaption = finalResult["_builtinImageCaption"];
			if (typeof imageCaption === "string" && state.text.endsWith(imageCaption)) {
				delete finalResult["_builtinImageCaption"];
			}
			const finalChoice = (finalResult as unknown as ModelResponse).choices?.[0];
			const capabilityVisibleDeltas = state.messageItem !== undefined || state.reasoningItem !== undefined;
			if (finalChoice?.message && context.imageHistory) {
				const publicMessage = {
					...finalChoice.message,
					content: capabilityVisibleDeltas
						? state.text + (typeof finalResult["_builtinImageCaption"] === "string" ? finalResult["_builtinImageCaption"] : "")
						: finalChoice.message.content,
				};
				await context.imageHistory.bind(chatMessagesToResponsesInput([publicMessage], toolRegistry));
			}
			if (finalResult["usage"] !== undefined) {
				state.usage = finalResult["usage"] as Usage;
			}
			// 上游详情由请求作用域的旁路通道记录，重建结果对象不会丢；这里只拼下游协议字段。
			streamResult = {
				...finalResult,
				_responseProtocol: "chat_completions",
				_stream: true,
				stream: modelResponseToSyntheticStream(finalResult, capabilityVisibleDeltas),
			};
		} else {
			streamResult = await litellmRouter.completion(model, messages as never, optionalParams, modelResolutionTrace);
		}
		// 上游已经返回迭代器，下游却可能在中继接手前关闭。此时不能再刷新响应头。
		if (signal.aborted) {
			const stream = streamResult["stream"];
			if (isAsyncIterable(stream)) {
				void stream[Symbol.asyncIterator]()
					.return?.()
					.catch(() => undefined);
			}
			signal.throwIfAborted();
		}
	} catch (error) {
		// 能力分支会先写出 response.created / response.in_progress，再逐块下发真实上游增量。
		// 这条 SSE 一旦开始，失败就必须以 Responses 的终态事件收尾：继续向上抛会让上层把
		// chat 格式的 {error} 帧塞进这条流，客户端读不到 response.failed，只看到被截断的响应。
		const endTime = new Date();
		const clientAborted = signal.aborted && error === signal.reason;
		const failedAfterSseStarted = !signal.aborted && capabilitySseStarted && res.headersSent;
		const failureBody = failedAfterSseStarted
			? buildStreamResponse(state, requestBody, "failed", {
					code: streamErrorCode(error),
					message: errorMessage(error),
				})
			: undefined;
		if (failureBody !== undefined) {
			writeTerminalEvent(res, state, "response.failed", { response: failureBody });
			if (!res.writableEnded) {
				res.end();
			}
		}
		await commitResponsesSpend(spend, {
			endTime: endTime,
			model: model,
			requestBody: requestBody,
			response: failureBody,
			error: error,
			upstreamLogContext: getUpstreamLogContext(error),
			status: clientAborted ? SpendLogStatus.Aborted : SpendLogStatus.Failure,
			...getResultModelResolutionMetadata(error as unknown as Record<string, unknown>),
		});
		if (clientAborted || failureBody !== undefined) {
			return;
		}
		throw error;
	}
	const stream = streamResult["stream"];
	if (streamResult["_stream"] !== true || !isAsyncIterable(stream)) {
		const error = ApiError.unavailable("Provider 未返回流式响应");
		const endTime = new Date();
		await commitResponsesSpend(spend, {
			endTime: endTime,
			model: model,
			requestBody: requestBody,
			error: error,
			upstreamLogContext: getUpstreamLogContext(streamResult),
			status: SpendLogStatus.Failure,
			...getResultModelResolutionMetadata(streamResult),
		});
		throw error;
	}
	if (streamResult["_responseProtocol"] === "responses") {
		await relayNativeResponsesStream(context, streamResult, stream, signal);
		return;
	}

	const stopKeepalive = await beginResponsesStream(context, streamResult);

	let streamingCheckpointScheduler: StreamingCheckpointScheduler<StreamingCheckpoint> | undefined;
	if (spend !== undefined) {
		const checkpointSink = spend.checkpointSink("streaming_execution");
		streamingCheckpointScheduler = new StreamingCheckpointScheduler<StreamingCheckpoint>(
			bindLiveCheckpoint<StreamingCheckpoint>(
				spend.requestId,
				() => {
					const response = buildStreamResponse(state, requestBody, "in_progress", null);
					const upstream = getUpstreamLogContext(streamResult);
					return {
						protocol: "responses",
						state: "in_progress",
						response: response as unknown as Record<string, unknown>,
						usage: (state.usage ?? null) as unknown as Record<string, unknown> | null,
						upstream_request: (upstream?.request ?? null) as Record<string, unknown> | null,
						upstream_response: (upstream?.response ?? null) as Record<string, unknown> | null,
					};
				},
				checkpointSink,
			),
		);
	}

	if (!signal.aborted && !capabilitySseStarted) {
		writeEvent(res, state, "response.created", {
			response: buildStreamResponse(state, requestBody, "in_progress", null),
		});
		writeEvent(res, state, "response.in_progress", {
			response: buildStreamResponse(state, requestBody, "in_progress", null),
		});
	}

	try {
		for await (const chunk of readResponsesStream(stream, signal)) {
			consumeChatStreamChunk(chunk, state, res);
			streamingCheckpointScheduler?.onChunk();
		}
		assertStreamReadable(state);
		writeCompletedEvents(res, state);
		const terminalStatus =
			state.finishReason === "length" ? "incomplete" : state.finishReason === "content_filter" ? "failed" : "completed";
		const terminalError =
			terminalStatus === "failed" ? { code: "content_filter", message: "Response blocked by content filter" } : null;
		const completed = buildStreamResponse(state, requestBody, terminalStatus, terminalError);
		writeTerminalEvent(
			res,
			state,
			terminalStatus === "incomplete"
				? "response.incomplete"
				: terminalStatus === "failed"
					? "response.failed"
					: "response.completed",
			{ response: completed },
		);
		if (!res.writableEnded) {
			res.end();
		}
		const endTime = new Date();
		const loggedCompleted = { ...completed } as Record<string, unknown>;
		// 客户端响应由重建后的公开字段组成；能力循环的内部记账只补进落库副本。
		copyBuiltinBookkeeping(loggedCompleted, streamResult);
		const spendInfo = (streamResult as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
		await streamingCheckpointScheduler?.dispose();
		await commitResponsesSpend(spend, {
			endTime: endTime,
			model: model,
			requestBody: requestBody,
			response: loggedCompleted,
			usage: state.usage as unknown as Record<string, unknown> | undefined,
			spendInfo: spendInfo,
			upstreamLogContext: getUpstreamLogContext(streamResult),
			status: terminalError ? SpendLogStatus.Failure : SpendLogStatus.Success,
			error: terminalError ? Object.assign(new Error(terminalError.message), { code: terminalError.code }) : undefined,
			...getResultModelResolutionMetadata(streamResult),
		});
	} catch (error) {
		const endTime = new Date();
		// Classify the error that won the race, before any later disconnect can change the flag.
		const status = signal.aborted && error === signal.reason ? SpendLogStatus.Aborted : SpendLogStatus.Failure;
		const errorCode = status === SpendLogStatus.Aborted ? "client_aborted" : streamErrorCode(error);
		const failureBody = buildStreamResponse(state, requestBody, "failed", { code: errorCode, message: errorMessage(error) });
		if (!signal.aborted) {
			writeTerminalEvent(res, state, "response.failed", { response: failureBody });
			if (!res.writableEnded) {
				res.end();
			}
		}
		await streamingCheckpointScheduler?.dispose();
		await commitResponsesSpend(spend, {
			endTime: endTime,
			model: model,
			requestBody: requestBody,
			response: failureBody,
			usage: state.usage as unknown as Record<string, unknown> | undefined,
			error: error,
			upstreamLogContext: getUpstreamLogContext(streamResult),
			status: status,
			...getResultModelResolutionMetadata(streamResult),
		});
	} finally {
		stopKeepalive();
		if (!res.writableEnded && !signal.aborted) {
			res.end();
		}
	}
}

async function relayNativeResponsesStream(
	context: ResponsesStreamContext,
	streamResult: Record<string, unknown>,
	stream: AsyncIterable<unknown>,
	signal: AbortSignal,
): Promise<void> {
	const { res, requestBody, toolRegistry, spend, req, model } = context;
	const stopKeepalive = await beginResponsesStream(context, streamResult);

	const nativeAccumulator = new NativeResponsesAccumulator();
	let streamingCheckpointScheduler: StreamingCheckpointScheduler<StreamingCheckpoint> | undefined;
	if (spend !== undefined) {
		const checkpointSink = spend.checkpointSink("streaming_execution");
		streamingCheckpointScheduler = new StreamingCheckpointScheduler<StreamingCheckpoint>(
			bindLiveCheckpoint<StreamingCheckpoint>(
				spend.requestId,
				() => {
					const response = nativeAccumulator.snapshot();
					if (response === null) {
						return null;
					}
					const upstream = getUpstreamLogContext(streamResult);
					return {
						protocol: "responses_native",
						state: "in_progress",
						response: response,
						usage: isRecord(response["usage"]) ? response["usage"] : null,
						upstream_request: (upstream?.request ?? null) as Record<string, unknown> | null,
						upstream_response: (upstream?.response ?? null) as Record<string, unknown> | null,
					};
				},
				checkpointSink,
			),
		);
	}
	let terminalType: "response.completed" | "response.incomplete" | "response.failed" | undefined;
	let terminalResponse: Record<string, unknown> | undefined;
	let upstreamTerminalResponse: Record<string, unknown> | undefined;
	let lastSequence = -1;
	// TTFT 取首个语义增量（推理/正文/工具参数）的到达时间。response.created 等包络事件由本端立即转发，
	// 把它算作首字会让每次请求的 TTFT 都接近 0，反而掩盖真实的首字延迟。
	let firstSemanticDeltaAt: Date | undefined;

	try {
		for await (const chunk of readResponsesStream(stream, signal)) {
			if (typeof chunk !== "object" || chunk === null || Array.isArray(chunk)) {
				throw ApiError.unavailable("Provider 返回 malformed Responses stream event");
			}
			const upstreamEvent = structuredClone(chunk) as Record<string, unknown>;
			const event = structuredClone(upstreamEvent);
			if (event["error"] !== undefined && typeof event["type"] !== "string") {
				throw ApiError.unavailable(errorMessage(event["error"]));
			}
			const type = event["type"];
			if (typeof type !== "string" || type.length === 0) {
				throw ApiError.unavailable("Provider 返回缺少 type 的 Responses stream event");
			}
			if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
				upstreamTerminalResponse =
					typeof upstreamEvent["response"] === "object" &&
					upstreamEvent["response"] !== null &&
					!Array.isArray(upstreamEvent["response"])
						? structuredClone(upstreamEvent["response"] as Record<string, unknown>)
						: undefined;
			}
			restoreNativeResponsesPayload(event, requestBody, toolRegistry);
			// 上游失败终态可能只有错误。只补齐已经转发的增量，原始上游终态仍独立留存。
			if (type === "response.failed" && isRecord(event["response"])) {
				event["response"] = nativeAccumulator.failureSnapshot(event["response"]);
			}
			if (typeof event["sequence_number"] === "number") {
				lastSequence = Math.max(lastSequence, event["sequence_number"] as number);
			}
			// TTFT 终点取「首个语义增量写回下游」的时刻：response.created 等包络事件由本端
			// 立即转发，把它算作首字会让每次请求的 TTFT 都接近 0，反而掩盖真实的首字延迟。
			res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
			if (firstSemanticDeltaAt === undefined && hasNativeResponsesContent(event)) {
				firstSemanticDeltaAt = markFirstContentFrame(req);
			}
			nativeAccumulator.accumulate(event);
			streamingCheckpointScheduler?.onChunk();
			if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
				terminalType = type;
				terminalResponse =
					typeof event["response"] === "object" && event["response"] !== null && !Array.isArray(event["response"])
						? (event["response"] as Record<string, unknown>)
						: undefined;
				break;
			}
		}
		if (!terminalType || !terminalResponse) {
			throw ApiError.unavailable(RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE);
		}
		if (!res.writableEnded) {
			res.end();
		}
		const endTime = new Date();

		const spendInfo = (streamResult as { _spendInfo?: DeploymentSpendInfo })._spendInfo;
		// 终态已发给客户端。响应侧估价只补充账务用量，失败时账本仍可用原始 token 和部署价格结算。
		const usage = isRecord(terminalResponse["usage"]) ? { ...terminalResponse["usage"] } : undefined;
		if (usage) {
			try {
				calculateAndSetCost(
					{ ...terminalResponse, usage: usage } as unknown as ModelResponse,
					model,
					spendInfo?.customCostPerToken,
				);
			} catch (error) {
				logger.error("Responses 流终态估价失败，保留原始用量结算", {
					requestId: context.requestId,
					errorType: error instanceof Error ? error.name : typeof error,
				});
			}
		}
		const failure = terminalResponse["error"];
		const message = isRecord(failure) ? failure["message"] : failure;
		let terminalError: Error | undefined;
		if (terminalType === "response.failed") {
			const terminalMessage = errorMessage(message ?? "Responses failed");
			const resolution =
				spendInfo?.customLlmProvider === undefined
					? undefined
					: classifyProviderStreamEvent(spendInfo.customLlmProvider, {
							type: "response.failed",
							response: terminalResponse,
						});
			terminalError =
				resolution === undefined
					? Object.assign(new Error(terminalMessage), {
							code: isRecord(failure) ? failure["code"] : undefined,
						})
					: providerErrorFromResolution(resolution, terminalMessage, { upstreamStatus: 200, stage: "terminal" });
		}
		await streamingCheckpointScheduler?.dispose();
		// 流中错误可能已由协议转换前的上游记录保留，不能再用转换后的 Responses 对象把它覆盖。
		const upstream = getUpstreamLogContext(streamResult);
		await commitResponsesSpend(spend, {
			endTime: endTime,
			model: model,
			requestBody: requestBody,
			response: terminalResponse,
			usage: usage,
			spendInfo: spendInfo,
			error: terminalError,
			completionStartTime: firstSemanticDeltaAt ?? null,
			upstreamLogContext:
				upstream?.response?.body === undefined ? withUpstreamResponseBody(upstream, upstreamTerminalResponse) : upstream,
			status: terminalType === "response.failed" ? SpendLogStatus.Failure : SpendLogStatus.Success,
			...getResultModelResolutionMetadata(streamResult),
		});
	} catch (error) {
		const endTime = new Date();
		// Classify the error that won the race, before any later disconnect can change the flag.
		const status = signal.aborted && error === signal.reason ? SpendLogStatus.Aborted : SpendLogStatus.Failure;
		const errorCode = status === SpendLogStatus.Aborted ? "client_aborted" : streamErrorCode(error);
		const partial = nativeAccumulator.snapshot();
		const failedResponse = {
			id: partial?.["id"] || `resp_${randomUUID()}`,
			object: "response",
			created_at: Math.floor(Date.now() / 1000),
			status: "failed",
			error: { code: errorCode, message: errorMessage(error) },
			incomplete_details: null,
			model: model,
			output: partial?.["output"] ?? [],
			usage: null,
		};
		if (!signal.aborted && !res.writableEnded) {
			const failedEvent = {
				type: "response.failed",
				sequence_number: lastSequence + 1,
				response: failedResponse,
			};
			res.write(`event: response.failed\ndata: ${JSON.stringify(failedEvent)}\n\n`);
			res.end();
		}
		await streamingCheckpointScheduler?.dispose();
		await commitResponsesSpend(spend, {
			endTime: endTime,
			model: model,
			requestBody: requestBody,
			response: status === SpendLogStatus.Aborted ? (partial ?? undefined) : failedResponse,
			error: error,
			completionStartTime: firstSemanticDeltaAt ?? null,
			upstreamLogContext: getUpstreamLogContext(error) ?? getUpstreamLogContext(streamResult),
			status: status,
			...getResultModelResolutionMetadata(streamResult),
		});
	} finally {
		stopKeepalive();
		if (!res.writableEnded && !signal.aborted) {
			res.end();
		}
	}
}

async function* modelResponseToSyntheticStream(
	result: Record<string, unknown>,
	skipVisibleText = false,
): AsyncGenerator<Record<string, unknown>> {
	const response = result as unknown as ModelResponse;
	const choice = response.choices?.[0];
	if (!choice) {
		throw ApiError.unavailable("识图 Agent Loop 没有返回 completion choice");
	}
	const base = {
		id: response.id,
		object: "chat.completion.chunk",
		created: response.created,
		model: response.model,
	};
	yield { ...base, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] };
	const delta: Record<string, unknown> = {};
	if (
		(!skipVisibleText || typeof result["_builtinImageCaption"] === "string") &&
		typeof choice.message.content === "string" &&
		choice.message.content.length > 0
	) {
		delta["content"] = choice.message.content;
	}
	if (!skipVisibleText && choice.message.reasoning_content) {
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
	if (Array.isArray(result["_builtinGeneratedImages"])) {
		delta["_builtinGeneratedImages"] = result["_builtinGeneratedImages"];
	}
	if (Object.keys(delta).length > 0) {
		yield { ...base, choices: [{ index: 0, delta: delta, finish_reason: null }] };
	}
	yield {
		...base,
		choices: [{ index: 0, delta: {}, finish_reason: choice.finish_reason }],
		...(response.usage ? { usage: response.usage, _usage: response.usage } : {}),
	};
}
