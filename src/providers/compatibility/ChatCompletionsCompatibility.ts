/**
 * Chat Completions 上游请求兼容的统一入口。
 *
 * 只做 Provider 已声明的最小补偿：角色改名、强制工具选择时关闭思考、tool_call
 * id 前缀、max_completion_tokens 改名。协议转换与普通参数白名单不在这里。
 * 所有规则都由 `ChatCompletionsRequestCompatibility` 的字段逐项开启。
 */

import type { Message } from "../../types/openai";
import type { ChatCompletionsRequestCompatibility } from "../../types/upstreamCompatibility";

/**
 * DeepSeek thinking 模式只拒绝 `required` 与指定 function 的 tool_choice；
 * `auto`/`none` 都合法（`none` 只是关闭工具调用），不能连带关闭思考。
 * @param value - tool_choice 的原始值
 */
function forcesToolChoice(value: unknown): boolean {
	if (value === "required") {
		return true;
	}
	return (
		typeof value === "object" && value !== null && !Array.isArray(value) && (value as Record<string, unknown>)["type"] === "function"
	);
}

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

	if (compatibility?.developerRoleToSystem === true) {
		const mapped = nextMessages.map((message) => (message.role === "developer" ? { ...message, role: "system" } : message));
		if (mapped.some((message, index) => message !== nextMessages[index])) {
			nextMessages = mapped;
		}
	}

	if (compatibility?.disableThinkingForForcedToolChoice === true && forcesToolChoice(nextOptionalParams["tool_choice"])) {
		// DeepSeek thinking 模式支持自动选择工具，但不接受 required 与指定工具。
		nextOptionalParams = { ...nextOptionalParams, thinking: { type: "disabled" } };
		delete nextOptionalParams["reasoning_effort"];
	}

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
