/**
 * responses → messages 的非流式响应翻译。
 *
 * 响应侧的差异集中在三处。第一是结构：Responses 把一轮输出拆成 output 项数组，
 * 正文在 message 项的 content 里，工具调用是独立的 function_call 项，思考是
 * reasoning 项（文本藏在 summary 或 content 里，签名在 encrypted_content）；Messages
 * 则把所有内容压回一条 assistant 消息的 content 块数组。这里的顺序规则是：先按
 * output 项顺序展开，再把相邻的正文片段合并成一个 text 块——工具调用、思考、拒答
 * 都会切断合并，因为 Messages 里它们本来就是不同的块。思考项文本为空时不成块；
 * reasoning 的 encrypted_content 落到 thinking 块的 signature 上。
 *
 * 第二是结束原因：Responses 没有 stop_reason，只有 status（completed / incomplete /
 * failed）加 incomplete_details.reason。incomplete 一律映射成 max_tokens，除非原因是
 * content_filter；failed 映射成错误原因，但仍按 Messages 的 stop_reason 输出，所以
 * 没有工具调用时会得到 end_turn。有工具调用且不是 length / content_filter 时，
 * stop_reason 统一是 tool_use。
 *
 * 第三是用量：Responses 的 input_tokens 含缓存命中，Messages 的 input_tokens 不含，
 * 缓存命中与写入分别放在 cache_read_input_tokens 和 cache_creation_input_tokens。
 * 所以换算时要从输入里扣掉这两项，并保证不为负；按旧管线，reasoning_tokens 不写回
 * Messages。错误响应体不进这条路径，直接按 Messages 的 error 形状输出。
 */

import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, sanitizeToolId, toAnthropicId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import type { ResponseTranslator } from "../../types";

/** Messages 的结束原因。 */
type MessagesStopReason = "end_turn" | "max_tokens" | "tool_use" | "refusal";

/** 归一化后的结束原因，只保留这一对协议用得到的几种。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

/**
 * 把归一化结束原因写成 Messages 的 stop_reason。
 *
 * 带工具调用时，只要不是长度截断或被内容策略拦截，Anthropic 都期望 tool_use。
 * @param reason - 归一化原因
 * @param hasToolCalls - 内容里是否带工具调用
 */
function stopReasonOf(reason: FinishReason, hasToolCalls: boolean): MessagesStopReason {
	if (hasToolCalls && reason !== "length" && reason !== "content_filter") {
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
 * 把 Responses 的 status 与 incomplete_details 判定成结束原因。
 * @param body - Responses 响应体
 * @param hasToolCalls - 内容里是否带工具调用
 */
function finishReasonOf(body: Record<string, unknown>, hasToolCalls: boolean): FinishReason {
	const status = stringAt(body, "status");
	if (status === "incomplete") {
		const reason = stringAt(recordAt(body, "incomplete_details"), "reason");
		return reason === "content_filter" ? "content_filter" : "length";
	}
	if (status === "failed") {
		return "error";
	}
	return hasToolCalls ? "tool_calls" : "stop";
}

/**
 * 把 Responses 的 usage 换算成 Messages 的 usage。
 *
 * Responses 的输入 token 包含缓存命中与缓存写入，Messages 的 input_tokens 只算未命中
 * 部分；两项缓存计数只在非零时出现。reasoning_tokens 不回写，因为 Messages 的用量
 * 结构里没有对应字段。
 * @param usage - Responses usage 对象
 */
function messagesUsageOf(usage: Record<string, unknown> | undefined): Record<string, unknown> {
	const inputDetails = recordAt(usage, "input_tokens_details", "prompt_tokens_details");
	const input = numberAt(usage, "input_tokens", "prompt_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens", "completion_tokens") ?? 0;
	const cached = numberAt(inputDetails, "cached_tokens") ?? 0;
	const created = numberAt(inputDetails, "cache_creation_tokens") ?? 0;
	return {
		input_tokens: Math.max(0, input - cached - created),
		output_tokens: output,
		...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		...(created > 0 ? { cache_creation_input_tokens: created } : {}),
	};
}

/**
 * 拼接 Responses reasoning 项的思考文本。
 * @param item - reasoning 输出项
 */
function reasoningTextOf(item: Record<string, unknown>): string {
	const texts: string[] = [];
	for (const part of asRecordArray(item["summary"])) {
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	if (texts.length === 0) {
		for (const part of asRecordArray(item["content"])) {
			const text = stringAt(part, "text");
			if (text !== undefined && text.length > 0) {
				texts.push(text);
			}
		}
	}
	return texts.join("");
}

/**
 * 把 Responses 的图片地址落成 Messages 的 image 块。
 *
 * data URL 拆成 base64 source（媒体类型从 data URL 头取），远程地址保留成 url
 * source。Responses 的 detail 在 Messages 里没有位置，直接丢。
 * @param url - input_image.image_url
 */
function imageBlockOf(url: string): Record<string, unknown> {
	const prefix = url.slice(0, url.indexOf(","));
	const isBase64 = url.startsWith("data:") && prefix.endsWith(";base64");
	if (isBase64) {
		const comma = url.indexOf(",");
		const mediaType = url.slice(5, prefix.length - 7) || "image/png";
		return { type: "image", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) } };
	}
	if (url.startsWith("data:")) {
		const comma = url.indexOf(",");
		const mediaType = url.slice(5, comma).split(";")[0] || "image/png";
		return { type: "image", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) } };
	}
	return { type: "image", source: { type: "url", url: url } };
}

/**
 * 把 Responses 的 input_file 落成 Messages 的 document 块。
 *
 * 有 file_id 时用 Anthropic 的 file source；否则把 file_data 当作媒体地址，data URL
 * 拆成 base64 source，远程地址保留 url source。标题对应 Messages 的 title。
 * @param fileId - input_file.file_id
 * @param dataUrl - input_file.file_data
 * @param title - input_file.filename
 */
function documentBlockOf(
	fileId: string | undefined,
	dataUrl: string | undefined,
	title: string | undefined,
): Record<string, unknown> | undefined {
	const titleField = title === undefined ? {} : { title: title };
	if (fileId !== undefined) {
		return { type: "document", source: { type: "file", file_id: fileId }, ...titleField };
	}
	if (dataUrl === undefined) {
		return undefined;
	}
	if (dataUrl.startsWith("data:")) {
		const comma = dataUrl.indexOf(",");
		const header = dataUrl.slice(5, comma);
		const mediaType = header.endsWith(";base64") ? header.slice(0, -7) : (header.split(";")[0] ?? "application/pdf");
		return {
			type: "document",
			source: { type: "base64", media_type: mediaType, data: dataUrl.slice(comma + 1) },
			...titleField,
		};
	}
	return { type: "document", source: { type: "url", url: dataUrl }, ...titleField };
}

/**
 * 把 Responses 响应体展开成 Messages 的 content 块数组。
 *
 * 正文片段按出现顺序累积，遇到任何非正文片段就先收口，保证合并边界与旧管线一致：
 * 相邻正文合并，被工具调用、思考、图片、文档、拒答隔开的正文各自成块。
 * @param body - Responses 响应体
 */
function messagesContentOf(body: Record<string, unknown>): Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [];
	let pendingText: string | undefined;
	const flushText = (): void => {
		if (pendingText === undefined) {
			return;
		}
		blocks.push({ type: "text", text: pendingText });
		pendingText = undefined;
	};
	for (const item of asRecordArray(body["output"])) {
		const type = stringAt(item, "type");
		if (type === "message") {
			const rawContent = item["content"];
			if (typeof rawContent === "string") {
				if (rawContent.length > 0) {
					pendingText = (pendingText ?? "") + rawContent;
				}
				continue;
			}
			for (const part of asRecordArray(rawContent)) {
				const partType = stringAt(part, "type");
				if (partType === "input_image" || partType === "image_url") {
					const imageUrl = part["image_url"];
					const imageRecord = asRecord(imageUrl);
					const url = typeof imageUrl === "string" ? imageUrl : stringAt(imageRecord, "url");
					if (url === undefined || url.length === 0) {
						continue;
					}
					flushText();
					blocks.push(imageBlockOf(url));
					continue;
				}
				if (partType === "input_file") {
					const fileId = stringAt(part, "file_id");
					const fileData = stringAt(part, "file_data");
					const filename = stringAt(part, "filename");
					if (fileId === undefined && fileData === undefined) {
						continue;
					}
					flushText();
					const block = documentBlockOf(fileId, fileData, filename);
					if (block !== undefined) {
						blocks.push(block);
					}
					continue;
				}
				if (partType === "refusal") {
					const text = stringAt(part, "refusal", "text");
					if (text === undefined || text.length === 0) {
						continue;
					}
					flushText();
					blocks.push({ type: "text", text: text });
					continue;
				}
				const text = stringAt(part, "text");
				if (text === undefined || text.length === 0) {
					continue;
				}
				pendingText = (pendingText ?? "") + text;
			}
			continue;
		}
		if (type === "function_call") {
			const name = stringAt(item, "name");
			if (name === undefined || name.length === 0) {
				continue;
			}
			flushText();
			blocks.push({
				type: "tool_use",
				id: sanitizeToolId(stringAt(item, "call_id", "id") ?? generateId("call")),
				name: name,
				input: parseArgumentsObject(stringifyArguments(item["arguments"])),
			});
			continue;
		}
		if (type === "reasoning") {
			flushText();
			const text = reasoningTextOf(item);
			if (text.length > 0) {
				const signature = stringAt(item, "encrypted_content");
				blocks.push({
					type: "thinking",
					thinking: text,
					...(signature === undefined ? {} : { signature: signature }),
				});
			}
		}
	}
	flushText();
	return blocks;
}

/**
 * 判断响应体是否为错误载荷。
 * @param body - 响应体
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
 * 把错误载荷翻译成 Messages 的 error 结构。
 * @param body - 错误载荷
 */
function messagesErrorOf(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { type: "error", error: { type: normalizeErrorType(type), message: message } };
}

/**
 * 把 Responses 非流式响应体翻译成 Messages 响应体。
 * @param body - Responses 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isErrorBody(body)) {
		return messagesErrorOf(body);
	}
	const content = messagesContentOf(body);
	const hasToolCalls = content.some((block) => block["type"] === "tool_use");
	return {
		id: toAnthropicId(stringAt(body, "id") ?? generateId("resp")),
		type: "message",
		role: "assistant",
		model: context.model,
		content: content,
		stop_reason: stopReasonOf(finishReasonOf(body, hasToolCalls), hasToolCalls),
		stop_sequence: null,
		usage: messagesUsageOf(recordAt(body, "usage")),
	};
};
