/**
 * Chat Completions 上游请求兼容的统一入口。
 *
 * 只做 Provider 已声明的最小补偿：tool_call id 前缀、max_completion_tokens
 * 改名。协议转换与普通参数白名单不在这里。所有规则都由
 * `ChatCompletionsRequestCompatibility` 的字段逐项开启。
 *
 * 2026-12-17 直接对 DeepSeek Chat 的消融探针均返回 200：developer role、以及
 * thinking 模式下的 required / 指定 function tool_choice 都不再需要改写，故已删除
 * 对应字段与实现。不要再凭旧文档把这两个规则加回来。
 */

import type { Message } from "../../types/openai";
import type { ChatCompletionsRequestCompatibility } from "../../types/upstreamCompatibility";

/**
 * 应用已启用的 Chat Completions 兼容改写。输入不修改：需要变更的消息、数组和
 * 参数对象都是新副本；没有命中的输入返回原引用。
 * @param messages - OpenAI 风格 messages
 * @param optionalParams - 请求可选参数
 * @param compatibility - 该出口的兼容档案；缺省不改写
 */
export function applyChatCompletionsCompatibility(
	messages: Message[],
	optionalParams: Record<string, unknown>,
	compatibility: ChatCompletionsRequestCompatibility | undefined,
): { messages: Message[]; optionalParams: Record<string, unknown> } {
	let nextMessages = messages;
	let nextOptionalParams = optionalParams;

	if (compatibility?.stripToolUseIdPrefix === true) {
		let changed = false;
		const mapped = nextMessages.map((message) => {
			if (message.role !== "assistant" || !Array.isArray(message.tool_calls)) {
				return message;
			}
			let callsChanged = false;
			const toolCalls = message.tool_calls.map((toolCall) => {
				if (typeof toolCall.id !== "string" || !toolCall.id.startsWith("toolu_")) {
					return toolCall;
				}
				callsChanged = true;
				return { ...toolCall, id: toolCall.id.slice("toolu_".length) };
			});
			if (!callsChanged) {
				return message;
			}
			changed = true;
			return { ...message, tool_calls: toolCalls };
		});
		if (changed) {
			nextMessages = mapped;
		}
	}

	if (compatibility?.mapMaxCompletionTokensToMaxTokens === true && typeof nextOptionalParams["max_completion_tokens"] === "number") {
		nextOptionalParams = { ...nextOptionalParams };
		const maxCompletionTokens = nextOptionalParams["max_completion_tokens"] as number;
		if (typeof nextOptionalParams["max_tokens"] === "number") {
			nextOptionalParams["max_tokens"] = Math.max(nextOptionalParams["max_tokens"] as number, maxCompletionTokens);
		} else {
			nextOptionalParams["max_tokens"] = maxCompletionTokens;
		}
		delete nextOptionalParams["max_completion_tokens"];
	}

	return { messages: nextMessages, optionalParams: nextOptionalParams };
}
