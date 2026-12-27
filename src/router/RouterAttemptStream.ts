import { redactConfiguredSecrets } from "../core/api/redactConfiguredSecrets";
import { isPrivacyRejection } from "../privacy/PrivacyDispatch";
import { chooseInformativeProviderError } from "../core/api/ProviderErrorPriority";
import { logger } from "../core/utils/logger";
import type { Deployment } from "../types/router";
import { getDeploymentKey } from "./RouterModelGroupCache";
import { invokeRouterCallback } from "./RouterCallbacks";
import { guardReasoningStream } from "./ReasoningRepetition";
import { resolveDeploymentProvider } from "./RouterSpendInfo";
import { providerStreamChunkError } from "./RouterExecutor";
import { copyModelResolutionChain, copyRoutingTrace, type ModelResolutionTraceCollector } from "./ModelResolutionTrace";
import { recordUpstreamStreamError } from "./UpstreamExchange";
import type { RequestFallbackPlan } from "./FallbackPlanCursor";
import type { AttemptControl } from "./FallbackExecution";
import type { ExecuteRequestFn, RouterExecContext } from "./RouterExecutionTypes";
import { attachUpstreamLogContext, getUpstreamLogContext } from "./UpstreamLogContext";
import { StreamSessionState } from "../core/stream/StreamSemantics";
import {
	attachStreamFallbackDecision,
	recordStreamFallbackDecision,
	type StreamFallbackDecision,
} from "../core/stream/StreamFallbackDecision";
import { adaptFallbackStream } from "./RouterStreamWrapper";
import { streamErrorPayloadMessage } from "./StreamErrorPayload";

interface StreamInput {
	ctx: RouterExecContext;
	control: AttemptControl<Record<string, unknown>>;
	plan: RequestFallbackPlan;
	signal?: AbortSignal;
	streamAbortController?: AbortController;
	modelResolutionTrace?: ModelResolutionTraceCollector;
	deployment: Deployment;
	execResult: Awaited<ReturnType<ExecuteRequestFn>>;
	stream: AsyncGenerator<unknown>;
	metadata: Record<string, unknown>;
}
/**
 * 响应头到达时先返回可迭代的结果。正文提交之前发生的流内错误交回原调度器，
 * 包装器只适配上下游协议，保留调用方已经持有的结果对象。
 * @param input - 本次响应及持有名额的请求控制器
 */
export function routerAttemptStream(input: StreamInput): Record<string, unknown> {
	const { ctx, control, plan, signal, streamAbortController, modelResolutionTrace, deployment, execResult, stream, metadata } = input;
	const { response, body, responseProtocol = "chat_completions" } = execResult;
	const {
		step: { model, resolvedModel },
		startedAt: startTime,
	} = control;
	const depKey = getDeploymentKey(deployment);
	const releaseSlot = control.holdSlot();
	let publicStreamResult: Record<string, unknown> = {};
	let closingStream = false;
	let fallbackStream: AsyncGenerator<unknown> | undefined;
	const deploymentProvider = resolveDeploymentProvider(deployment);
	const streamProtocol = responseProtocol === "responses" ? "responses" : "chat_completions";
	let currentDecision: StreamFallbackDecision | undefined;
	const decide = (decision: StreamFallbackDecision): StreamFallbackDecision => {
		currentDecision = recordStreamFallbackDecision(decision, streamProtocol);
		publicStreamResult["_fallbackDecision"] = currentDecision;
		return currentDecision;
	};
	const preserveDecision = (): void => {
		if (currentDecision !== undefined) {
			publicStreamResult["_fallbackDecision"] = currentDecision;
		}
	};
	const ownedStream = (async function* () {
		// 单一提交状态机：envelope/思考/usage 不锁定候选，只有真正写出的答案才锁定。
		const streamSession = new StreamSessionState();
		let emitted = false;
		try {
			for await (const chunk of guardReasoningStream(stream, response, deployment)) {
				if (typeof chunk === "object" && chunk !== null) {
					const chunkRecord = chunk as Record<string, unknown>;
					// provider 策略同时识别 chat 的 {error} 与 Responses 的 response.failed，
					// 并把 HTTP 200 错误体里的等价状态带进 Router 的 fallback/冷却判断。
					const chunkError = providerStreamChunkError(deploymentProvider, chunkRecord);
					if (chunkError !== undefined) {
						recordUpstreamStreamError(chunkRecord);
						throw chunkError;
					}
				}
				if (!emitted) {
					const value = execResult.ttft;
					if (ctx.recordTtft) {
						ctx.recordTtft(deployment, value);
					} else {
						ctx.ttft.set(depKey, value);
					}
				}
				emitted = true;
				streamSession.observe(chunk);
				yield chunk;
			}
			ctx.cooldownManager.recordSuccess(depKey);
			invokeRouterCallback(ctx.routerCallbacks, "onSuccess", deployment, body, Date.now() - startTime);
		} catch (error) {
			const streamFailure = error instanceof Error ? error : new Error(String(error));
			streamFailure.message = redactConfiguredSecrets(streamFailure.message, {
				...deployment.litellm_params,
				...execResult.upstreamLogContext?.request.headers,
			});
			const attemptedModels = plan.attempted;
			if (closingStream || signal?.aborted) {
				control.failure(streamFailure, true);
				if (!closingStream && signal?.aborted) {
					const decision = decide({
						outcome: "aborted",
						reason: "client_aborted",
						attempted_models: [...attemptedModels],
					});
					attachStreamFallbackDecision(streamFailure, decision);
				}
				return;
			}

			control.failure(streamFailure);
			// 只有已经下发答案内容时才能就地终结；包络/思考阶段断流仍然可以换候选。
			if (streamSession.answerLocked) {
				const decision = decide({
					outcome: "skipped",
					reason: "answer_committed",
					attempted_models: [...attemptedModels],
					...(streamSession.lockedBy === undefined ? {} : { locked_by: streamSession.lockedBy }),
				});
				attachStreamFallbackDecision(streamFailure, decision);
				if (responseProtocol === "responses") {
					// 原生 Responses 的调用方只认 response.failed 终态；不能在这里注入 chat 的
					// {error} 块，否则 relay 会把它当成坏帧，重新压成 503。
					throw streamFailure;
				}
				yield { error: streamFailure.message };
				return;
			}
			const finalFailure = chooseInformativeProviderError(control.step.previousError, streamFailure);

			const continuation = control.resume(streamFailure);
			if (continuation) {
				const nextModel = [...attemptedModels].at(-1) ?? model;
				try {
					const result = await continuation;
					if (result["stream"]) {
						fallbackStream = result["stream"] as AsyncGenerator<unknown>;
						const fallbackProtocol = result["_responseProtocol"] === "responses" ? "responses" : "chat_completions";
						const adapted = adaptFallbackStream(fallbackStream, responseProtocol, fallbackProtocol, model, nextModel);
						for await (const chunk of adapted) {
							streamSession.observe(chunk);
							Object.assign(publicStreamResult, {
								...result,
								stream: publicStreamResult["stream"],
								_responseProtocol: responseProtocol,
							});
							attachUpstreamLogContext(publicStreamResult, getUpstreamLogContext(result));
							preserveDecision();
							yield chunk;
						}
						decide({
							outcome: "fallback_succeeded",
							reason: "failure_before_answer",
							attempted_models: [...attemptedModels],
						});
						return;
					}
				} catch (failure) {
					if (closingStream || signal?.aborted) {
						if (!closingStream && signal?.aborted) {
							const decision = decide({
								outcome: "aborted",
								reason: "client_aborted",
								attempted_models: [...attemptedModels],
							});
							attachStreamFallbackDecision(failure, decision);
						}
						return;
					}
					if (isPrivacyRejection(failure)) {
						throw failure;
					}

					// 候选可能在首帧前失败，不能依赖上面循环里的结果复制来保存路由记录。
					if (modelResolutionTrace) {
						publicStreamResult["_fallbackModels"] = [...modelResolutionTrace.fallbackModels];
						publicStreamResult["_modelResolutionChain"] = copyModelResolutionChain(modelResolutionTrace);
						publicStreamResult["_routingTrace"] = copyRoutingTrace(modelResolutionTrace);
					}
					const fallbackErrorText = redactConfiguredSecrets(
						failure instanceof Error ? failure.message : streamErrorPayloadMessage(failure),
						deployment.litellm_params,
					);
					logger.warn(
						`[Router] 流式 fallback 候选 ${nextModel} 失败` +
							`（主候选 ${resolvedModel}：${streamFailure.message}）：${fallbackErrorText}`,
					);
					if (streamSession.answerLocked) {
						const decision = decide({
							outcome: "skipped",
							reason: "answer_committed",
							attempted_models: [...attemptedModels],
							...(streamSession.lockedBy === undefined ? {} : { locked_by: streamSession.lockedBy }),
						});
						attachStreamFallbackDecision(failure, decision);
						if (responseProtocol === "responses") {
							throw failure;
						}
						yield { error: fallbackErrorText };
						return;
					}
				}
			}
			const reason = plan.exhaustedReason();
			const decision = decide({
				outcome: "exhausted",
				reason: reason,
				attempted_models: [...attemptedModels],
			});
			attachStreamFallbackDecision(finalFailure, decision);
			throw finalFailure;
		} finally {
			releaseSlot();
		}
	})();
	const originalReturn = ownedStream.return.bind(ownedStream);
	ownedStream.return = async (value) => {
		closingStream = true;
		streamAbortController?.abort();
		execResult.cancelStream?.();
		releaseSlot();
		void fallbackStream?.return(undefined).catch(() => undefined);
		try {
			return await originalReturn(value);
		} finally {
			releaseSlot();
		}
	};

	publicStreamResult = attachUpstreamLogContext({ ...metadata, _stream: true, stream: ownedStream }, execResult.upstreamLogContext);
	return publicStreamResult;
}
