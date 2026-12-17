/**
 * Anthropic Messages 上游请求兼容的统一入口。
 *
 * 所有「为绕开上游能力缺口而改写已构造好的 Messages 请求体」的行为按固定顺序
 * 经过这里。是否开启由 Provider 的 `upstreamRequestCompatibility().anthropicMessages`
 * 显式声明；没有声明时只保留按模型目录归一的 thinking 能力适配，不会碰其余字节。
 */

import type { AnthropicMessagesRequestCompatibility } from "../../types/upstreamCompatibility";
import { applyAnthropicToolChangeCompatibility } from "./AnthropicToolChanges";
import { normalizeAnthropicThinking } from "./AnthropicThinkingCompatibility";
import { projectDeepSeekClaudeCodePrefix } from "./DeepSeekAnthropicCache";
import { backfillAnthropicThinkingHistory } from "./deepseekAnthropicHistory";

/**
 * 依次应用已启用的 Anthropic Messages 请求体兼容。只在需要时复制；没有改写的
 * 输入保持原字节，未声明的能力不会开启。
 * @param body - 已剥离路由内部字段并套用部署覆盖的请求体
 * @param model - 本次尝试的实际上游模型
 * @param compatibility - 该出口的兼容档案；缺省表示上游原生支持，不做兼容改写
 */
export function applyAnthropicMessagesCompatibility(
	body: Record<string, unknown>,
	model: string,
	compatibility: AnthropicMessagesRequestCompatibility | undefined,
): Record<string, unknown> {
	let next = body;
	if (compatibility?.claudeCodePrefixProjection === true) {
		next = projectDeepSeekClaudeCodePrefix(next, model);
	}
	next = normalizeAnthropicThinking(next, model);
	if (compatibility?.toolChanges !== undefined) {
		next = applyAnthropicToolChangeCompatibility(next, compatibility.toolChanges);
	}
	if (compatibility?.thinkingHistoryEcho === true) {
		next = backfillAnthropicThinkingHistory(next);
	}
	return next;
}
