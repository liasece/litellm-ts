/**
 * gemini 上游 → messages 入口的非流式响应翻译。
 *
 * 逐字段对照之后，两侧的错位集中在这几处：
 *
 * 1. 消息骨架：Gemini 只返回 candidates[0].content.parts，没有 id、没有 stop 序列；
 *    Messages 要求顶层 id（msg_ 前缀）、role、content 块数组，并且 stop_sequence 必须
 *    显式给 null。响应 ID 用 responseId，缺失时生成一个，并统一归一化成 msg_ 前缀形状。
 *    连续文本片段在 Messages 里应该是一块，所以相邻文本合并；但思考块与工具结果即使
 *    自己没产出内容，也会把左右文本切开，不能跨过它们合并。
 * 2. 工具调用：Gemini 的 functionCall.args 是对象，Messages 的 tool_use.input 也是对象，
 *    所以这里是往返无损的；区别是 Gemini 的函数调用 ID 常常缺失，只能生成一个，而且
 *    调用 ID 的字符集要按 Anthropic 的形状清洗。functionResponse 不会出现在模型响应里，
 *    遇到时只当分隔符处理，不产块。
 * 3. 思考：Gemini 用 `thought:true` + thoughtSignature 表示思考，Messages 用 thinking
 *    块的 signature；空文本只有签名时 Messages 侧不产出内容块，但签名本身不能丢，
 *    所以空文本思考同样按分隔符处理。
 * 4. 用量：Gemini 的 promptTokenCount 含缓存命中，candidatesTokenCount 不含思考 token。
 *    Messages 的 input_tokens 要减掉缓存部分，缓存单独放 cache_read_input_tokens；
 *    思考 token 并入 output_tokens，因为 Anthropic 的 output_tokens 本来就算思考。
 * 5. 结束原因：Gemini 的 STOP 同时表示正常结束与工具调用，只有确认响应里带了工具调用
 *    才翻译成 tool_use；MAX_TOKENS 对应 max_tokens，安全类原因对应 refusal（Messages 的
 *    拒答语义），promptFeedback.blockReason 表示请求被安全策略拦下，同样按 refusal。
 */

import type { ResponseTranslator } from "../../types";
import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, sanitizeToolId, toAnthropicId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";

/** 归一化后的结束原因；Messages 侧只区分这四种。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/** 归一化用量；字段含义与 Messages 的 usage 对齐。 */
interface Usage {
	/** 输入 token，已含缓存命中。 */
	inputTokens: number;
	/** 输出 token，已含思考 token。 */
	outputTokens: number;
	/** 总 token。 */
	totalTokens: number;
	/** 缓存命中 token。 */
	cachedTokens?: number;
	/** 缓存写入 token。 */
	cacheCreationTokens?: number;
	/** 思考 token。 */
	reasoningTokens?: number;
}

/**
 * 从 Gemini usageMetadata 归一化用量。
 * @param usage - usageMetadata 对象
 */
function usageFromGemini(usage: Record<string, unknown> | undefined): Usage {
	const input = numberAt(usage, "promptTokenCount") ?? 0;
	const thoughts = numberAt(usage, "thoughtsTokenCount");
	const output = (numberAt(usage, "candidatesTokenCount") ?? 0) + (thoughts ?? 0);
	const cachedTokens = numberAt(usage, "cachedContentTokenCount");
	const cacheCreationTokens = numberAt(usage, "cacheCreationTokenCount");
	return {
		inputTokens: input,
		outputTokens: output,
		totalTokens: numberAt(usage, "totalTokenCount") ?? input + output,
		...(cachedTokens === undefined ? {} : { cachedTokens: cachedTokens }),
		...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens: cacheCreationTokens }),
		...(thoughts === undefined ? {} : { reasoningTokens: thoughts }),
	};
}

/**
 * 把归一化用量翻译成 Messages 的 usage。
 * @param usage - 归一化用量
 */
function anthropicUsage(usage: Usage): Record<string, unknown> {
	const cached = usage.cachedTokens ?? 0;
	const created = usage.cacheCreationTokens ?? 0;
	return {
		input_tokens: Math.max(0, usage.inputTokens - cached - created),
		output_tokens: usage.outputTokens,
		...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		...(created > 0 ? { cache_creation_input_tokens: created } : {}),
	};
}

/**
 * Gemini finishReason 转归一化结束原因。
 * @param reason - finishReason
 */
function finishFromGemini(reason: string | undefined): FinishReason {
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
 * 归一化结束原因转 Messages 的 stop_reason。
 *
 * 响应里出现工具调用时，只要不是因为截断或安全拦截结束，对客户端都应该报 tool_use，
 * 否则客户端会把「模型正在调工具」当成正常收尾而结束这一轮。
 * @param reason - 归一化结束原因
 * @param hasToolUse - 是否带工具调用
 */
function finishToAnthropic(reason: FinishReason, hasToolUse: boolean): string {
	if (hasToolUse && reason !== "length" && reason !== "content_filter") {
		return "tool_use";
	}
	switch (reason) {
		case "length":
			return "max_tokens";
		case "tool_calls":
			return "tool_use";
		case "content_filter":
			return "refusal";
		default:
			return "end_turn";
	}
}

/**
 * 把 Gemini 的媒体片段翻译成 Messages 的 image/document 块。
 *
 * inlineData 是内联字节，直接还原成 base64 source；fileData 只有地址，只能给 url source。
 * 文档没有 title，media_type 从 data URL 的头里取。
 * @param kind - 片段种类
 * @param url - 还原出的地址或 data URL
 */
function mediaBlockOf(kind: "image" | "document", url: string): Record<string, unknown> {
	const comma = url.indexOf(",");
	if (!url.startsWith("data:") || comma < 0) {
		return { type: kind, source: { type: "url", url: url } };
	}
	const header = url.slice(5, comma);
	const base64 = header.endsWith(";base64");
	const declared = base64 ? header.slice(0, -7) : (header.split(";")[0] ?? "");
	// 图片缺媒体类型时补 image/png；文档没有这个兜底，空类型原样写回。
	const mediaType = declared.length > 0 || kind === "document" ? declared : "image/png";
	return {
		type: kind,
		source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) },
	};
}

/**
 * 读取 Gemini 片段里的内联/文件媒体。
 * @param part - Gemini part
 */
function mediaOf(part: Record<string, unknown>): { kind: "image" | "document"; url: string } | undefined {
	const inline = recordAt(part, "inlineData");
	if (inline !== undefined) {
		const mimeType = stringAt(inline, "mimeType") ?? "image/png";
		const url = `data:${mimeType};base64,${stringAt(inline, "data") ?? ""}`;
		return { kind: mimeType.startsWith("image/") ? "image" : "document", url: url };
	}
	const fileData = recordAt(part, "fileData");
	if (fileData !== undefined) {
		const fileUri = stringAt(fileData, "fileUri");
		if (fileUri !== undefined) {
			const mimeType = stringAt(fileData, "mimeType") ?? "application/octet-stream";
			return { kind: mimeType.startsWith("image/") ? "image" : "document", url: fileUri };
		}
	}
	return undefined;
}

/**
 * 把 Google 风格的状态码归一到 Anthropic 的错误类型。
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
 * 判断响应体是否为错误载荷。
 * @param body - 上游响应体
 */
function isErrorBody(body: Record<string, unknown>): boolean {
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
 * 把错误载荷翻译成 Messages 的错误结构。
 *
 * Gemini 的错误把信息放在 error.message，把状态码放在 error.status/code；
 * Messages 只认 type + message，所以状态码要按语义归一成 Anthropic 的错误类型。
 * @param body - 错误载荷
 */
function errorBody(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { type: "error", error: { type: normalizeErrorType(type), message: message } };
}

/**
 * 把 gemini 响应体翻译成 messages 响应体。
 * @param body - gemini 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isErrorBody(body)) {
		return errorBody(body);
	}
	const candidate = asRecordArray(body["candidates"])[0];
	const content = recordAt(candidate, "content");
	const rawParts = Array.isArray(content?.["parts"]) ? content["parts"] : [];
	const contentBlocks: Record<string, unknown>[] = [];
	let text = "";
	let hasToolUse = false;
	const flushText = (): void => {
		if (text.length > 0) {
			contentBlocks.push({ type: "text", text: text });
			text = "";
		}
	};
	const pushBlock = (block: Record<string, unknown> | undefined): void => {
		flushText();
		if (block !== undefined) {
			contentBlocks.push(block);
		}
	};
	for (const raw of rawParts) {
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		const value = stringAt(part, "text");
		if (value !== undefined) {
			if (booleanAt(part, "thought") === true) {
				const signature = stringAt(part, "thoughtSignature");
				// 思考块即使没有正文也要切断文本；签名存在时再补块，空文本不产出内容。
				pushBlock(
					value.length > 0
						? { type: "thinking", thinking: value, ...(signature === undefined ? {} : { signature: signature }) }
						: undefined,
				);
			} else if (value.length > 0) {
				text += value;
			}
			continue;
		}
		const media = mediaOf(part);
		if (media !== undefined) {
			pushBlock(mediaBlockOf(media.kind, media.url));
			continue;
		}
		const functionCall = recordAt(part, "functionCall");
		if (functionCall !== undefined) {
			const name = stringAt(functionCall, "name") ?? "";
			if (name.length > 0) {
				hasToolUse = true;
				pushBlock({
					type: "tool_use",
					id: sanitizeToolId(stringAt(functionCall, "id") ?? generateId("call")),
					name: name,
					input: parseArgumentsObject(stringifyArguments(functionCall["args"])),
				});
			}
			continue;
		}
		if (recordAt(part, "functionResponse") !== undefined) {
			// Gemini 只会在请求里用 functionResponse；真出现在响应里时无法映射成内容块，
			// 但它仍然占了序列中的一个位置，所以只切断文本。
			pushBlock(undefined);
		}
	}
	flushText();
	const finishReasonRaw = stringAt(candidate, "finishReason");
	const blocked = stringAt(recordAt(body, "promptFeedback"), "blockReason") !== undefined;
	const finishReason: FinishReason =
		finishReasonRaw === undefined
			? blocked
				? "content_filter"
				: hasToolUse
					? "tool_calls"
					: "stop"
			: hasToolUse && finishReasonRaw === "STOP"
				? "tool_calls"
				: finishFromGemini(finishReasonRaw);
	return {
		id: toAnthropicId(stringAt(body, "responseId") ?? generateId("gemini")),
		type: "message",
		role: "assistant",
		model: context.model,
		content: contentBlocks,
		stop_reason: finishToAnthropic(
			finishReason,
			contentBlocks.some((block) => block["type"] === "tool_use"),
		),
		stop_sequence: null,
		usage: anthropicUsage(usageFromGemini(recordAt(body, "usageMetadata"))),
	};
};
