/**
 * chat → responses 的非流式响应翻译。
 *
 * Chat 把一轮输出压在一个 choices[0].message 里：正文在 content，思考在 reasoning_content，
 * 拒答在 refusal，工具调用在 tool_calls；Responses 要把它拆成 output 数组，正文与拒答各成
 * 一个 message 条目，思考成为 reasoning 条目，每个工具调用成为独立的 function_call 条目，
 * 并且每个条目都要带稳定 ID。
 *
 * 结束原因的映射是单向收敛的：chat 的 finish_reason 只有 stop/length/tool_calls/content_filter，
 * Responses 用 status 与 incomplete_details 表达同一件事——length 与 content_filter 记为
 * incomplete，其余 completed。反过来 Responses 的 failed 在 chat 侧没有对应值，所以本方向
 * 不会产生 failed。
 *
 * 用量字段名不同但含义一致：chat 的 prompt_tokens/completion_tokens 对应 responses 的
 * input_tokens/output_tokens，缓存命中与思考 token 分别挪进 input_tokens_details 与
 * output_tokens_details。chat 的 cache_creation_tokens 在 responses 的用量结构里没有位置，
 * 只能丢弃；这不会影响总额，因为总额按 total_tokens 原样搬运。
 *
 * 思考签名与图片在 Responses 的输出里没有对应位置：chat 响应里的图片本来也不会出现，
 * 而思考签名（thinking_blocks）只用于回放给要求签名的上游，这里连同工具调用 ID 上的
 * 签名后缀一起去掉，交给客户端的是干净的文本与调用 ID。
 */

import type { ResponseTranslator } from "../../types";
import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, toResponsesId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";
import { splitThoughtSignature } from "../../shared/thoughtSignature";
import { decodeChatUsage, readChatFinish } from "../../codec/chat";
import { unwrapCustomToolInput } from "../../shared/responsesCustomTool";
import { planResponsesChatTools } from "./toolPlan";

/** chat 消息内容里能跨协议表达的文本形态。 */
interface ChatContentTexts {
	/** 正文文本，按片段顺序。 */
	readonly texts: string[];
	/** 内容数组里的拒答文本，按片段顺序。 */
	readonly refusals: string[];
}

/** chat 响应里的工具调用。 */
interface ChatToolCall {
	/** 去掉签名后缀的调用 ID。 */
	readonly id: string;
	/** 工具名。 */
	readonly name: string;
	/** 参数 JSON 字符串。 */
	readonly arguments: string;
}

/**
 * 解码 chat 消息内容，只保留 Responses 输出用得上的正文与拒答文本。
 * @param content - message.content 字段
 */
function decodeContentTexts(content: unknown): ChatContentTexts {
	const texts: string[] = [];
	const refusals: string[] = [];
	const pushText = (value: string | undefined): void => {
		if (value !== undefined && value.length > 0) {
			texts.push(value);
		}
	};
	if (typeof content === "string") {
		pushText(content);
		return { texts: texts, refusals: refusals };
	}
	if (!Array.isArray(content)) {
		return { texts: texts, refusals: refusals };
	}
	for (const raw of content) {
		if (typeof raw === "string") {
			pushText(raw);
			continue;
		}
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		switch (stringAt(part, "type")) {
			case "text":
			case "input_text":
			case "output_text": {
				pushText(stringAt(part, "text"));
				break;
			}
			case "refusal": {
				// Responses 把拒答单独成段，chat 可能把它放在内容数组里。
				const refusal = stringAt(part, "refusal", "text");
				if (refusal !== undefined && refusal.length > 0) {
					refusals.push(refusal);
				}
				break;
			}
			case "image_url":
			case "image":
			case "file":
			case "input_audio":
			case "audio":
				break;
			default: {
				pushText(stringAt(part, "text"));
			}
		}
	}
	return { texts: texts, refusals: refusals };
}

/**
 * 收集 chat 消息里的思考文本。
 *
 * 上游可能给 reasoning_content、reasoning 或 thinking_blocks 中的任意一种；同一段文本
 * 反复出现时只保留一次，避免 reasoning 条目里出现重复内容。
 * @param message - 助手消息
 */
function messageThinkingTexts(message: Record<string, unknown>): string[] {
	const texts: string[] = [];
	const direct = stringAt(message, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		texts.push(direct);
	}
	if (texts.length === 0) {
		const details = message["reasoning_details"];
		if (Array.isArray(details)) {
			const joined: string[] = [];
			for (const item of details) {
				const record = asRecord(item);
				const text = stringAt(record, "text", "content");
				if (text !== undefined && text.length > 0) {
					joined.push(text);
				}
			}
			if (joined.length > 0) {
				texts.push(joined.join(""));
			}
		}
	}
	for (const block of asRecordArray(message["thinking_blocks"])) {
		const text = stringAt(block, "thinking", "text");
		if (text !== undefined && text.length > 0 && !texts.includes(text)) {
			texts.push(text);
		}
	}
	return texts;
}

/**
 * 解码 chat 的 tool_calls。
 * @param value - message.tool_calls 字段
 */
function decodeToolCalls(value: unknown): ChatToolCall[] {
	const calls: ChatToolCall[] = [];
	for (const raw of asRecordArray(value)) {
		const fn = recordAt(raw, "function");
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		// 调用 ID 末尾可能带 Gemini thoughtSignature；Responses 没有签名位置，只保留裸 ID。
		const split = splitThoughtSignature(stringAt(raw, "id") ?? generateId("call"));
		calls.push({ id: split.id, name: name, arguments: stringifyArguments(fn?.["arguments"]) });
	}
	return calls;
}

/**
 * 把 chat 非流式响应翻译成 responses 响应体。
 * @param body - chat 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	const choice = asRecordArray(body["choices"])[0];
	const message = recordAt(choice, "message") ?? {};
	const thinkingTexts = messageThinkingTexts(message);
	const contentTexts = decodeContentTexts(message["content"]);
	const refusalField = stringAt(message, "refusal");
	const refusals =
		refusalField !== undefined && refusalField.length > 0 ? [...contentTexts.refusals, refusalField] : contentTexts.refusals;
	const toolCalls = decodeToolCalls(message["tool_calls"]);
	const baseFinish = readChatFinish(stringAt(choice, "finish_reason"));
	const finishReason =
		baseFinish === "length" || baseFinish === "content_filter" ? baseFinish : toolCalls.length > 0 ? "tool_calls" : baseFinish;
	const responseId = toResponsesId(stringAt(body, "id") ?? generateId("chatcmpl"));
	const usage = decodeChatUsage(recordAt(body, "usage"));
	const toolPlan = planResponsesChatTools(context.requestBody ?? {});

	// Responses 的 output 是有序条目数组：思考、正文/拒答、工具调用各占一项，索引写进条目 ID。
	const output: Record<string, unknown>[] = [];
	let index = 0;
	if (thinkingTexts.length > 0) {
		output.push({
			id: `${responseId}_reasoning_${index}`,
			type: "reasoning",
			status: "completed",
			summary: [{ type: "summary_text", text: thinkingTexts.join("") }],
		});
		index++;
	}
	const text = contentTexts.texts.join("");
	const refusal = refusals.join("");
	if (text.length > 0 || refusal.length > 0) {
		const content: Record<string, unknown>[] = [];
		if (text.length > 0) {
			content.push({ type: "output_text", annotations: [], logprobs: [], text: text });
		}
		if (refusal.length > 0) {
			content.push({ type: "refusal", refusal: refusal });
		}
		output.push({
			id: `${responseId}_message_${index}`,
			type: "message",
			status: "completed",
			role: "assistant",
			content: content,
		});
		index++;
	}
	for (const call of toolCalls) {
		const identity = toolPlan.byChatName.get(call.name);
		const name = identity?.name ?? call.name;
		if (identity?.custom === true) {
			output.push({
				id: `${responseId}_custom_${index}`,
				type: "custom_tool_call",
				status: "completed",
				call_id: call.id,
				name: name,
				...(identity.namespace === undefined ? {} : { namespace: identity.namespace }),
				input: unwrapCustomToolInput(call.arguments),
			});
		} else {
			output.push({
				id: `${responseId}_function_${index}`,
				type: "function_call",
				status: "completed",
				call_id: call.id,
				name: name,
				...(identity?.namespace === undefined ? {} : { namespace: identity.namespace }),
				arguments: call.arguments,
			});
		}
		index++;
	}

	const status =
		finishReason === "length" || finishReason === "content_filter"
			? "incomplete"
			: finishReason === "stop" || finishReason === "tool_calls"
				? "completed"
				: "failed";
	const now = Math.floor(Date.now() / 1000);
	return {
		id: responseId,
		object: "response",
		created_at: numberAt(body, "created") ?? now,
		completed_at: status === "completed" ? now : null,
		status: status,
		error: status === "failed" ? { code: "upstream_error", message: "上游返回失败状态" } : null,
		incomplete_details:
			status === "incomplete" ? { reason: finishReason === "content_filter" ? "content_filter" : "max_output_tokens" } : null,
		instructions: null,
		model: context.model,
		output: output,
		parallel_tool_calls: true,
		previous_response_id: null,
		reasoning: { effort: null, summary: null },
		store: false,
		temperature: 1,
		text: { format: { type: "text" } },
		tool_choice: "auto",
		tools: [],
		top_p: 1,
		truncation: "disabled",
		usage: {
			input_tokens: usage.inputTokens,
			input_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
			output_tokens: usage.outputTokens,
			output_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
			total_tokens: usage.totalTokens,
		},
		user: null,
		metadata: {},
	};
};
