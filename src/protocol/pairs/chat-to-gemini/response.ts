/**
 * 上游 gemini（generateContent）→ 入口 chat（OpenAI Chat Completions）的响应翻译。
 *
 * 两侧的结构差异与这里的取舍：
 *
 * 消息结构。Gemini 返回 candidates[].content.parts[]，角色恒为 model；chat 只有一条 choice，
 * 正文放在 message.content。Gemini 的 parts 可以混排文本、inlineData/fileData 媒体、思考与
 * 函数调用，chat 把它们拆到 content、reasoning_content 与 tool_calls 三个位置：纯文本对话
 * 保持字符串形态（空正文给 null），一旦出现媒体就改成片段数组，媒体顺序按 parts 原顺序保留。
 *
 * 工具调用。Gemini 的 functionCall 参数是对象，chat 要求 JSON 字符串，所以参数在这里
 * 序列化一次。Gemini 的调用没有稳定 ID，上游没给 ID 时补一个随机 ID。Gemini 3+ 的
 * functionCall 可能带 thoughtSignature，chat 没有签名字段，只能把签名附在调用 ID 末尾，
 * 客户端原样回传 ID 时请求侧才能还原。
 *
 * 思考。thought=true 的 part 转成 reasoning_content，多个思考片段用换行拼接；思考签名
 * 在 chat 响应里没有可放的位置，这里丢弃（chat 入口的思考回放本来也不被 Gemini 接受）。
 *
 * 用量。Gemini 把思考 token 单列在 thoughtsTokenCount，chat 约定输出 token 已包含思考，
 * 所以 completion_tokens 是 candidatesTokenCount 与 thoughtsTokenCount 之和，同时把思考量
 * 写进 completion_tokens_details.reasoning_tokens 供计费解释；缓存命中写进
 * prompt_tokens_details.cached_tokens。
 *
 * 结束原因。Gemini 的 finishReason 要归一到 chat 的四类。工具调用是独立于 finishReason 的
 * 信号：只要响应里出现了函数调用且 finishReason 是 STOP，就要报 tool_calls，否则客户端会
 * 以为这一轮没有工具要执行而中断。promptFeedback.blockReason 表示整轮被安全策略拦截，
 * 对应 content_filter，此时正文为空。
 */

import { arrayAt, asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";
import { embedThoughtSignature } from "../../shared/thoughtSignature";
import type { ResponseTranslator } from "../../types";

/** 归一化后的结束原因；与 chat 的 finish_reason 一一对应。 */
type ChatFinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/** 归一化后的 token 用量。 */
interface ChatUsage {
	/** 输入 token */
	readonly inputTokens: number;
	/** 输出 token，含思考 */
	readonly outputTokens: number;
	/** 总 token */
	readonly totalTokens: number;
	/** 缓存命中 token */
	readonly cachedTokens?: number;
	/** 思考 token */
	readonly reasoningTokens?: number;
}

/** 响应正文里按原顺序排列的一段内容。 */
type ChatContentEntry =
	| {
			/** 文本 */
			readonly type: "text";
			/** 文本内容 */
			readonly text: string;
	  }
	| {
			/** 已经编码好的 chat 媒体片段 */
			readonly type: "media";
			/** image_url 或 file 片段 */
			readonly part: Record<string, unknown>;
	  };

/**
 * 判断响应体是不是错误载荷。
 * @param body - 上游响应体
 */
function isUpstreamError(body: Record<string, unknown>): boolean {
	if (stringAt(body, "type") === "error") {
		return true;
	}
	const error = body["error"];
	if (error === undefined || error === null) {
		return false;
	}
	return typeof error === "string" || asRecord(error) !== undefined;
}

/**
 * 把 Google 风格的状态码归一到 chat 的错误类型。
 * @param type - 上游错误类型
 */
function normalizeErrorType(type: string): string {
	switch (type.toUpperCase()) {
		case "RESOURCE_EXHAUSTED":
			return "rate_limit_error";
		case "UNAUTHENTICATED":
			return "authentication_error";
		case "PERMISSION_DENIED":
			return "permission_error";
		case "INVALID_ARGUMENT":
			return "invalid_request_error";
		case "NOT_FOUND":
			return "not_found_error";
		case "UNAVAILABLE":
			return "overloaded_error";
		case "INTERNAL":
		case "UNKNOWN":
			return "api_error";
		default:
			return type;
	}
}

/**
 * 把上游错误载荷翻译成 chat 的错误结构。
 * @param body - 错误载荷
 */
function chatErrorBody(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { error: { message: message, type: normalizeErrorType(type), param: null, code: null } };
}

/**
 * 从 Gemini usageMetadata 归一化用量。
 * @param usage - usageMetadata 对象
 */
function usageOf(usage: Record<string, unknown> | undefined): ChatUsage {
	const inputTokens = numberAt(usage, "promptTokenCount") ?? 0;
	const reasoningTokens = numberAt(usage, "thoughtsTokenCount");
	const outputTokens = (numberAt(usage, "candidatesTokenCount") ?? 0) + (reasoningTokens ?? 0);
	return {
		inputTokens: inputTokens,
		outputTokens: outputTokens,
		totalTokens: numberAt(usage, "totalTokenCount") ?? inputTokens + outputTokens,
		...(numberAt(usage, "cachedContentTokenCount") === undefined ? {} : { cachedTokens: numberAt(usage, "cachedContentTokenCount") }),
		...(reasoningTokens === undefined ? {} : { reasoningTokens: reasoningTokens }),
	};
}

/**
 * 把用量写成 chat 的 usage 字段。
 * @param usage - 归一化用量
 */
function chatUsage(usage: ChatUsage): Record<string, unknown> {
	return {
		prompt_tokens: usage.inputTokens,
		completion_tokens: usage.outputTokens,
		total_tokens: usage.totalTokens,
		...(usage.cachedTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: usage.cachedTokens } }),
		...(usage.reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
	};
}

/**
 * 把 Gemini 的 inlineData/fileData 片段写成 chat 的媒体片段。
 * @param part - Gemini part
 */
function chatMediaPartOf(part: Record<string, unknown>): Record<string, unknown> | undefined {
	const inline = recordAt(part, "inlineData");
	if (inline !== undefined) {
		const mimeType = stringAt(inline, "mimeType") ?? "image/png";
		const data = stringAt(inline, "data") ?? "";
		const url = `data:${mimeType};base64,${data}`;
		return mimeType.startsWith("image/") ? { type: "image_url", image_url: { url: url } } : { type: "file", file: { file_data: url } };
	}
	const fileData = recordAt(part, "fileData");
	if (fileData !== undefined) {
		const mimeType = stringAt(fileData, "mimeType") ?? "application/octet-stream";
		const fileUri = stringAt(fileData, "fileUri");
		if (fileUri !== undefined) {
			return mimeType.startsWith("image/")
				? { type: "image_url", image_url: { url: fileUri } }
				: { type: "file", file: { file_data: fileUri } };
		}
	}
	return undefined;
}

/**
 * 把 Gemini 的 finishReason 归一化为 chat 的结束原因。
 * @param reason - Gemini finishReason
 */
function finishFromGemini(reason: string | undefined): ChatFinishReason {
	switch (reason) {
		case "MAX_TOKENS":
			return "length";
		case "SAFETY":
		case "RECITATION":
		case "BLOCKLIST":
		case "PROHIBITED_CONTENT":
		case "SPII":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * 把归一化结束原因写成 chat 的 finish_reason。
 * @param reason - 归一化原因
 * @param hasToolCalls - 响应里是否有工具调用
 */
function finishToChat(reason: ChatFinishReason, hasToolCalls: boolean): string {
	if (hasToolCalls && reason !== "length" && reason !== "content_filter") {
		return "tool_calls";
	}
	return reason;
}

/**
 * 把 Gemini 响应体翻译成 chat 响应体。
 * @param body - Gemini 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isUpstreamError(body)) {
		return chatErrorBody(body);
	}
	const candidate = asRecordArray(body["candidates"])[0];
	const content = recordAt(candidate, "content");
	const entries: ChatContentEntry[] = [];
	const thinkingTexts: string[] = [];
	const toolCalls: Record<string, unknown>[] = [];
	for (const raw of arrayAt(content, "parts") ?? []) {
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		const text = stringAt(part, "text");
		if (text !== undefined) {
			if (booleanAt(part, "thought") === true) {
				// 只有签名、没有正文的思考片段对 chat 没有可表达的形态，直接跳过。
				if (text.length > 0) {
					thinkingTexts.push(text);
				}
			} else if (text.length > 0) {
				entries.push({ type: "text", text: text });
			}
			continue;
		}
		const media = chatMediaPartOf(part);
		if (media !== undefined) {
			entries.push({ type: "media", part: media });
			continue;
		}
		const functionCall = recordAt(part, "functionCall");
		if (functionCall !== undefined) {
			const name = stringAt(functionCall, "name") ?? "";
			if (name.length === 0) {
				continue;
			}
			const id = stringAt(functionCall, "id") ?? generateId("call");
			toolCalls.push({
				// chat 没有签名字段，签名只能随调用 ID 回传给客户端，下一轮请求再还原。
				id: embedThoughtSignature(id, stringAt(part, "thoughtSignature")),
				type: "function",
				function: { name: name, arguments: stringifyArguments(functionCall["args"]) },
			});
			continue;
		}
		// functionResponse 与 executableCode 等内建能力在响应里没有 chat 对应物，忽略。
	}
	const hasMedia = entries.some((entry) => entry.type === "media");
	const plainText = entries.map((entry) => (entry.type === "text" ? entry.text : "")).join("");
	let messageContent: unknown = plainText;
	if (hasMedia) {
		// 有媒体时 chat 只能用片段数组表达，文本也要跟着改成片段。
		messageContent = entries.map((entry) => (entry.type === "text" ? { type: "text", text: entry.text } : entry.part));
	} else if (plainText.length === 0) {
		messageContent = null;
	}
	const thinking = thinkingTexts.join("\n");
	const hasToolCalls = toolCalls.length > 0;
	const finishReasonRaw = stringAt(candidate, "finishReason");
	const blockReason = stringAt(recordAt(body, "promptFeedback"), "blockReason");
	let finishReason: ChatFinishReason = "stop";
	if (finishReasonRaw !== undefined) {
		finishReason = hasToolCalls && finishReasonRaw === "STOP" ? "tool_calls" : finishFromGemini(finishReasonRaw);
	} else if (blockReason !== undefined) {
		finishReason = "content_filter";
	} else if (hasToolCalls) {
		finishReason = "tool_calls";
	}
	return {
		id: stringAt(body, "responseId") ?? generateId("gemini"),
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: context.model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: messageContent,
					...(thinking.length === 0 ? {} : { reasoning_content: thinking }),
					...(hasToolCalls ? { tool_calls: toolCalls } : {}),
				},
				finish_reason: finishToChat(finishReason, hasToolCalls),
			},
		],
		usage: chatUsage(usageOf(recordAt(body, "usageMetadata"))),
	};
};
