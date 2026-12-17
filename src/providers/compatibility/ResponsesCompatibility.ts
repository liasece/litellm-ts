/**
 * Responses 上游请求兼容的统一入口。
 *
 * 目前只有 DeepSeek 官方 Responses 端点要求当前轮的工具调用回显 reasoning 占位。
 * 是否开启由 Provider 的 `upstreamRequestCompatibility().responses` 声明；没有
 * 声明时不复制、不改写请求体。
 */

import type { ResponsesRequestCompatibility } from "../../types/upstreamCompatibility";
import { backfillDeepSeekResponsesReasoning } from "./deepseekResponsesHistory";

/**
 * @param body - 已设置本次尝试上游模型与流式字段的 Responses 请求体
 * @param compatibility - 该出口的兼容档案
 */
export function applyResponsesCompatibility(
	body: Record<string, unknown>,
	compatibility: ResponsesRequestCompatibility | undefined,
): Record<string, unknown> {
	if (compatibility?.reasoningHistoryEcho === true) {
		return backfillDeepSeekResponsesReasoning(body);
	}
	return body;
}
