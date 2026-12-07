/**
 * messages → chat 响应翻译。
 *
 * 两侧的响应骨架差别不大，但字段落点不同：Messages 的 content 是内容块数组，chat 的
 * message.content 可以是字符串，也可以是一组 text/image_url/file 片段。这里按块顺序同时
 * 维护两条路径：只有纯文本且没有 cache_control 时输出字符串（空文本输出 null，保持 chat
 * 对助手空回复的表示），否则输出片段数组。
 *
 * 工具调用从 tool_use 块翻译成 tool_calls[].function，参数对象转回 JSON 字符串；消息结构
 * 里没有与 thoughtSignature 对应的字段，所以这里不往调用 ID 里附加任何签名。
 *
 * 思考块映射到消息级的 reasoning_content：chat 只有一个文本字段，多个思考块按换行拼接，
 * 空文本（redacted_thinking）不贡献内容，签名在 chat 侧没有位置，直接丢弃。
 *
 * 用量和结束原因都只在响应方向出现。Anthropic 的 input_tokens 不含缓存命中与写入，chat
 * 的 prompt_tokens 要求包含它们，所以先把缓存量加回去；total_tokens 两边都没有给全，按
 * 输入加输出现算。结束原因 max_tokens/context_window 归为 length，refusal/sensitive 归为
 * content_filter；只要出现过 tool_use，除这两种原因外一律报 tool_calls，因为 chat 客户端
 * 靠 tool_calls 决定是否继续执行工具。
 */

import type { ResponseTranslator } from "../../types";
import { asRecord, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";
import { readAnthropicCacheControl, readAnthropicFinish } from "../../codec/anthropic";
import { writeChatFinish } from "../../codec/chat";
import { isErrorBody, normalizeErrorType } from "../../shared/errors";

/** 归一化后的结束原因；只在本文件内使用。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/**
 * 把上游错误载荷翻译成 chat 错误结构。
 * @param body - 错误载荷
 */
function translateError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return {
		error: {
			message: message,
			type: normalizeErrorType(type),
			param: null,
			code: null,
		},
	};
}

/**
 * 从 Anthropic 图片块解出 chat 的 image_url 地址。
 *
 * base64 source 在这里重新拼成 data URL，url source 原样透传；file source 没有图片地址，
 * 只能退化成 file 片段，由调用方按文档处理。
 * @param block - 图片块
 */
function imageUrlOf(block: Record<string, unknown>): string | undefined {
	const source = recordAt(block, "source") ?? {};
	const sourceType = stringAt(source, "type");
	if (sourceType === "base64") {
		const mediaType = stringAt(source, "media_type") ?? "image/png";
		const data = stringAt(source, "data") ?? "";
		return `data:${mediaType};base64,${data}`;
	}
	if (sourceType === "url") {
		return stringAt(source, "url");
	}
	return undefined;
}

/**
 * 把 Anthropic 文档块解出 chat 能携带的内容。
 *
 * 纯文本文档降级成 text 片段，内联和远程文档走 file 片段；title 映射为 filename。
 * @param block - 文档块
 */
function fileOfDocument(block: Record<string, unknown>): Record<string, unknown> | undefined {
	const source = recordAt(block, "source") ?? {};
	const sourceType = stringAt(source, "type");
	const title = stringAt(block, "title");
	const titleField = title === undefined ? {} : { filename: title };
	if (sourceType === "base64") {
		const mediaType = stringAt(source, "media_type") ?? "application/pdf";
		const data = stringAt(source, "data") ?? "";
		return { type: "file", file: { file_data: `data:${mediaType};base64,${data}`, ...titleField } };
	}
	if (sourceType === "text") {
		return { type: "text", text: stringAt(source, "data") ?? "" };
	}
	if (sourceType === "url") {
		const url = stringAt(source, "url");
		if (url !== undefined) {
			return { type: "file", file: { file_data: url, ...titleField } };
		}
	}
	return undefined;
}

/**
 * 把 messages 响应体翻译成 chat 响应体。
 * @param body - messages 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isErrorBody(body)) {
		return translateError(body);
	}
	const texts: string[] = [];
	const entries: Record<string, unknown>[] = [];
	const thinkingTexts: string[] = [];
	const toolCalls: Record<string, unknown>[] = [];
	let hasMedia = false;
	let hasTextCache = false;
	const appendText = (text: string, cacheControl: Record<string, unknown> | undefined): void => {
		texts.push(text);
		if (cacheControl !== undefined) {
			hasTextCache = true;
		}
		entries.push({
			type: "text",
			text: text,
			...(cacheControl === undefined ? {} : { cache_control: cacheControl }),
		});
	};
	const content = body["content"];
	if (typeof content === "string") {
		if (content.length > 0) {
			appendText(content, undefined);
		}
	} else if (Array.isArray(content)) {
		for (const raw of content) {
			if (typeof raw === "string") {
				if (raw.length > 0) {
					appendText(raw, undefined);
				}
				continue;
			}
			const block = asRecord(raw);
			if (block === undefined) {
				continue;
			}
			switch (stringAt(block, "type") ?? "text") {
				case "text": {
					const text = stringAt(block, "text") ?? "";
					const cacheControl = readAnthropicCacheControl(block);
					if (text.length > 0 || cacheControl !== undefined) {
						appendText(text, cacheControl);
					}
					break;
				}
				case "image": {
					const url = imageUrlOf(block);
					if (url !== undefined) {
						hasMedia = true;
						entries.push({ type: "image_url", image_url: { url: url } });
						break;
					}
					const source = recordAt(block, "source") ?? {};
					const fileId = stringAt(source, "file_id");
					if (fileId !== undefined) {
						hasMedia = true;
						entries.push({ type: "file", file: { file_id: fileId } });
					}
					break;
				}
				case "document": {
					const entry = fileOfDocument(block);
					if (entry !== undefined) {
						hasMedia = true;
						entries.push(entry);
					}
					break;
				}
				case "tool_use": {
					toolCalls.push({
						id: stringAt(block, "id") ?? generateId("toolu"),
						type: "function",
						function: {
							name: stringAt(block, "name") ?? "",
							arguments: stringifyArguments(block["input"]),
						},
					});
					break;
				}
				case "tool_result":
					break;
				case "thinking": {
					thinkingTexts.push(stringAt(block, "thinking") ?? "");
					break;
				}
				case "redacted_thinking": {
					thinkingTexts.push("");
					break;
				}
				default: {
					const text = stringAt(block, "text");
					if (text !== undefined && text.length > 0) {
						appendText(text, undefined);
					}
				}
			}
		}
	}
	const joinedText = texts.join("");
	const chatContent: unknown = !hasMedia && !hasTextCache ? (joinedText.length === 0 ? null : joinedText) : entries;
	const thinking = thinkingTexts.filter((text) => text.length > 0).join("\n");
	const hasToolCalls = toolCalls.length > 0;
	const baseFinish = readAnthropicFinish(stringAt(body, "stop_reason"));
	const finishReason: FinishReason =
		baseFinish === "length" || baseFinish === "content_filter" ? baseFinish : hasToolCalls ? "tool_calls" : baseFinish;
	const usageRecord = recordAt(body, "usage");
	const input = numberAt(usageRecord, "input_tokens") ?? 0;
	const output = numberAt(usageRecord, "output_tokens") ?? 0;
	const cached = numberAt(usageRecord, "cache_read_input_tokens");
	const cacheCreation = numberAt(usageRecord, "cache_creation_input_tokens");
	const promptTokens = input + (cached ?? 0) + (cacheCreation ?? 0);
	const usage: Record<string, unknown> = {
		prompt_tokens: promptTokens,
		completion_tokens: output,
		total_tokens: promptTokens + output,
	};
	if (cached !== undefined) {
		usage["prompt_tokens_details"] = { cached_tokens: cached };
	}
	return {
		id: stringAt(body, "id") ?? generateId("msg"),
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: context.model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: chatContent,
					...(thinking.length === 0 ? {} : { reasoning_content: thinking }),
					...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
				},
				finish_reason: writeChatFinish(finishReason, hasToolCalls),
			},
		],
		usage: usage,
	};
};
