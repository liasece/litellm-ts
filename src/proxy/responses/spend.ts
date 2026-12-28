/**
 * Responses 请求的记账提交。
 *
 * 非流式响应与两种流式中转都要走同一个收尾动作，而记账细节（模型、用量、上游日志上下文、
 * 失败释放）只有一处判断，因此单独成文件；端点与中转模块都只依赖它，不反向依赖对方。
 */

import { SpendLogStatus } from "../../types/spend";
import type { DeploymentSpendInfo } from "../../types/spendInfo";
import type { UpstreamLogContext } from "../../types/upstreamLog";
import type { SpendSession } from "../../usecases/spend/SpendUseCase";
import { logger } from "./logging";
import type { ResponsesCreateRequest } from "./types";

/**
 * 把一次 Responses 请求的业务结果写进账本。
 *
 * 成功只结算，失败与中途断连还要释放预留，两条路径都由会话负责；这里只负责把
 * Responses 的业务字段翻译成结算细节。记账异常必须吞掉：响应已经发出去了，
 * 账务问题不能反过来把一次成功的请求判成失败，旧实现的 try/catch 就写在等价位置。
 * @param spend - 本次请求的记账会话；没有数据库或未认证时为 undefined，直接跳过
 * @param context - 业务结果
 */
export async function commitResponsesSpend(
	spend: SpendSession | undefined,
	context: {
		model: string;
		requestBody: ResponsesCreateRequest;
		response?: unknown;
		usage?: Record<string, unknown>;
		spendInfo?: DeploymentSpendInfo;
		fallbackModels?: string[];
		modelResolutionChain?: import("../../router/ModelResolutionTrace").ModelResolutionChainEntry[];
		routingTrace?: import("../../router/ModelResolutionTrace").RoutingTraceEntry[];
		fallbackDecision?: import("../../core/stream/StreamFallbackDecision").StreamFallbackDecision;
		attemptedRetries?: number;
		error?: unknown;
		upstreamLogContext?: UpstreamLogContext;
		completionStartTime?: Date | null;
		endTime: Date;
		status: SpendLogStatus;
	},
): Promise<void> {
	if (spend === undefined) {
		return;
	}
	const details = {
		model: context.model,
		modelGroup: context.model,
		modelId: context.spendInfo?.modelId,
		customLlmProvider: context.spendInfo?.customLlmProvider,
		apiBase: context.spendInfo?.apiBase,
		customCostPerToken: context.spendInfo?.customCostPerToken,
		deploymentModel: context.spendInfo?.deploymentModel,
		completionStartTime: context.completionStartTime,
		endTime: context.endTime,
		messages: context.requestBody.input,
		response: context.response,
		usage: context.usage,
		error: context.error,
		upstreamLogContext: context.upstreamLogContext,
		status: context.status,
		metadataOverrides:
			context.error === undefined && context.fallbackDecision === undefined
				? undefined
				: {
						...(context.error === undefined
							? {}
							: {
									termination_reason:
										context.status === SpendLogStatus.Aborted ? "client_disconnected" : "request_failed",
								}),
						...(context.fallbackDecision === undefined ? {} : { stream_fallback: context.fallbackDecision }),
					},
		fallbackModels: context.fallbackModels,
		modelResolutionChain: context.modelResolutionChain,
		routingTrace: context.routingTrace,
		attemptedRetries: context.attemptedRetries,
	};
	try {
		if (context.status === SpendLogStatus.Success) {
			await spend.settle(details);
			return;
		}
		await spend.fail(details);
	} catch (accountingError) {
		logger.error("Responses 花费账务提交失败", { accountingError: accountingError, requestId: spend.requestId });
	}
}
