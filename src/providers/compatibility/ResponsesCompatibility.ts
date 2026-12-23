/**
 * Responses 上游请求兼容的统一入口。
 *
 * 目前有两类规则：DeepSeek 要求当前轮工具调用回显 reasoning 占位，vLLM 不接受
 * 任何加密推理块。是否开启由 Provider 的 `upstreamRequestCompatibility().responses`
 * 声明；没有声明时不复制、不改写请求体。
 */

import type { ResponsesRequestCompatibility } from "../../types/upstreamCompatibility";
import { backfillDeepSeekResponsesReasoning } from "./deepseekResponsesHistory";
import { stripEncryptedReasoningContent } from "./EncryptedReasoningReplay";

/**
 * @param body - 已设置本次尝试上游模型与流式字段的 Responses 请求体
 * @param compatibility - 该出口的兼容档案
 */
export function applyResponsesCompatibility(
	body: Record<string, unknown>,
	compatibility: ResponsesRequestCompatibility | undefined,
): Record<string, unknown> {
	let result = body;
	if (compatibility?.stripEncryptedReasoning === true) {
		result = stripEncryptedReasoningContent(result);
	}
	if (compatibility?.reasoningHistoryEcho === true) {
		result = backfillDeepSeekResponsesReasoning(result);
	}
	return result;
}
