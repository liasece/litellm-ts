/**
 * OpenAI Chat Completions 的字段读写。
 *
 * 只放 chat 报文里字段本身的知识：`finish_reason` 词表、`usage` 形状、思考文本的
 * 三种写法（`reasoning_content`、`reasoning_details`、`thinking`）。方向胶水和
 * 跨协议判断留在各 pair 里。
 *
 * chat 是多数客户端实际使用的协议，所以这里的读函数要容忍历史写法：第三方兼容层
 * 会把思考文本放在不同字段上，读的时候按优先级取第一个非空值。
 */

import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../shared/access";
import { normalizeErrorType } from "../shared/errors";
import type { FinishReason } from "../shared/finish";
import type { ProtocolUsage } from "../shared/usage";

/**
 * chat 的 `finish_reason` 归一化成通用结束原因。
 *
 * `function_call` 是旧版函数调用写法，和 `tool_calls` 同义。未知值按 `stop` 处理，
 * 因为客户端最关心的是「还能不能继续」。
 * @param reason - 上游 `finish_reason`
 */
export function readChatFinish(reason: string | undefined): FinishReason {
	switch (reason) {
		case "length":
			return "length";
		case "tool_calls":
		case "function_call":
			return "tool_calls";
		case "content_filter":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * 通用结束原因写成 chat 的 `finish_reason`。
 *
 * 有工具调用时优先报 `tool_calls`，但被长度截断或内容过滤时保持原样，理由同
 * {@link import("./anthropic").writeAnthropicStopReason}。
 * @param reason - 归一化结束原因
 * @param hasToolCalls - 本次响应是否带工具调用
 */
export function writeChatFinish(reason: string, hasToolCalls: boolean): string {
	if (hasToolCalls && reason !== "length" && reason !== "content_filter") {
		return "tool_calls";
	}
	switch (reason) {
		case "length":
			return "length";
		case "tool_calls":
			return "tool_calls";
		case "content_filter":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * 归一化用量写成 chat 的 `usage`。
 *
 * chat 的 `prompt_tokens` 与 `completion_tokens` 都采用「含缓存、含思考」的口径，
 * 正好与归一化用量一致，所以只做搬移；明细字段按上游是否给出决定写不写。
 * @param usage - 归一化用量
 */
export function encodeChatUsage(usage: ProtocolUsage): Record<string, unknown> {
	return {
		prompt_tokens: usage.inputTokens,
		completion_tokens: usage.outputTokens,
		total_tokens: usage.totalTokens,
		...(usage.cachedTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: usage.cachedTokens } }),
		...(usage.reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
	};
}

/**
 * 读取 chat 形状的 `usage`。
 *
 * 这里同时接受 Responses 的别名（`input_tokens`/`output_tokens`、`*_tokens_details`），
 * 因为网关内部有几处把 Responses 的用量按 chat 形状转手。缺失的字段按 0 处理，
 * 缓存与思考明细缺失时保持 undefined，避免写出「0 个缓存 token」这种假数据。
 * @param usage - 上游 `usage`
 */
export function decodeChatUsage(usage: Record<string, unknown> | undefined): ProtocolUsage {
	const promptDetails = recordAt(usage, "prompt_tokens_details", "input_tokens_details");
	const completionDetails = recordAt(usage, "completion_tokens_details", "output_tokens_details");
	const inputTokens = numberAt(usage, "prompt_tokens", "input_tokens") ?? 0;
	const outputTokens = numberAt(usage, "completion_tokens", "output_tokens") ?? 0;
	const cachedTokens = numberAt(promptDetails, "cached_tokens") ?? numberAt(usage, "cache_read_input_tokens");
	const reasoningTokens = numberAt(completionDetails, "reasoning_tokens") ?? numberAt(usage, "reasoning_tokens");
	return {
		inputTokens: inputTokens,
		outputTokens: outputTokens,
		totalTokens: numberAt(usage, "total_tokens") ?? inputTokens + outputTokens,
		...(cachedTokens === undefined ? {} : { cachedTokens: cachedTokens }),
		...(reasoningTokens === undefined ? {} : { reasoningTokens: reasoningTokens }),
	};
}

/**
 * 从 chat 形状的记录里读思考文本。
 *
 * 优先取 `reasoning_content`、`reasoning`、`thinking` 里的第一个非空字符串，
 * 没有就拼接 `reasoning_details[].text`。三种写法是同一段思考的不同来源，
 * 已经取到直接字段时不再拼接明细，避免把同一段话读两遍。
 * @param record - 消息、delta 或历史条目
 */
export function chatReasoningText(record: Record<string, unknown>): string {
	const direct = stringAt(record, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		return direct;
	}
	const texts: string[] = [];
	for (const item of asRecordArray(record["reasoning_details"])) {
		const text = stringAt(item, "text", "content");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	return texts.join("");
}

/**
 * 把任意上游错误体写成 chat 形状的 error。
 *
 * 上游错误体的 `message`/`type` 可能包在 `error` 对象里，也可能直接平铺在顶层，
 * 两种都见过。chat 的形状固定成 `{ error: { message, type, param, code } }`，
 * `param` 与 `code` 保留空值：错误分类已经落在 `type` 上，客户端只按 `message`
 * 展示，再补一份细分字段没有接收方。
 * @param body - 上游错误响应体
 */
export function encodeChatError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { error: { message: message, type: normalizeErrorType(type), param: null, code: null } };
}
