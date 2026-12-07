/**
 * Anthropic Messages → Gemini 响应转换。
 *
 * Messages 的响应是 `content` 块数组加 `stop_reason`/`usage`；Gemini 要的是
 * `candidates[0].content.parts` 加 `finishReason`/`usageMetadata`。这一对转换的取舍
 * 如下，全部按旧管线逐字段复刻。
 *
 * 消息结构：文本块直接变成 text part，相邻文本合并成一个 part；Messages 的图片/文档块
 * 转成 Gemini 的 inlineData（data URL）或 fileData（http/gs/files 地址）。Gemini 的
 * inlineData 解析不出裸数据时（例如 data URL 的载荷为空）只能丢弃该 part，因为 Gemini
 * 没有「空内联数据」这种表达。
 *
 * 工具调用：Messages 的 tool_use 变成 functionCall；Gemini 没有工具结果字段，敏感方向
 * 上事务性约定是响应里不出现 tool_result，所以这类块直接丢弃。调用参数串解析失败时
 * 给上游一个空对象，避免把非法 JSON 写进 functionCall.args。
 *
 * 思考：Messages 的 thinking 块变成 thought:true 的 text part 并带回 signature；空文本
 * 的思考块、以及 redacted_thinking 没有可展示内容，只能丢弃。Gemini 的思考没有独立
 * 的「已脱敏」表达。
 *
 * 用量：Anthropic 的 input_tokens 不含缓存读写，Gemini 的 promptTokenCount 要含全部输入，
 * 所以把 cache_read_input_tokens 与 cache_creation_input_tokens 加回输入；缓存命中用
 * cachedContentTokenCount 表达，缓存写入在 Gemini 没有对应字段，只能丢掉。
 *
 * 结束原因：max_tokens/model_context_window_exceeded 映射成 MAX_TOKENS，refusal/sensitive
 * 映射成 SAFETY，其余（end_turn、tool_use 等）都映射成 STOP，因此 Gemini 侧看不出
 * 「因为工具调用结束」这一区别；命中的 stop_sequence 在 Gemini 没有字段可放，也丢弃。
 *
 * 错误载荷：上游返回错误时不能走响应映射，按旧管线归一成 Gemini 的 `error` 结构。
 */

import { asRecord, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import { parseDataUrl } from "../../shared/media";
import type { ResponseTranslator } from "../../types";

/** 响应缺少 id 时补随机 ID 用的前缀；与旧管线一致，Messages 用 msg 前缀。 */
const GEMINI_RESPONSE_ID_PREFIX = "msg";

/** Gemini 接受为 fileData 的地址前缀；其余远程地址无法表达。 */
const FILE_URI_PREFIXES = ["http://", "https://", "gs://", "files/"] as const;

/** 一段文本在转换过程中可以被后续文本追加的落点。 */
interface OpenText {
	/** 已经写进 parts 的 part 对象。 */
	part: Record<string, unknown>;
	/** 当前累计的文本。 */
	text: string;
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
 * 把 Google 风格的状态码归一到 Anthropic/OpenAI 的错误类型；未知类型原样保留。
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
 * 把错误载荷归一成 Gemini 的错误结构。
 * @param body - 错误载荷
 */
function errorResponse(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { error: { message: message, type: normalizeErrorType(type), param: null, code: null } };
}

/**
 * 把图片或文档地址包装成 Gemini 的 inlineData/fileData；无法表达时返回 undefined。
 * @param url - data URL 或远程地址
 */
function filePart(url: string): Record<string, unknown> | undefined {
	const dataUrl = parseDataUrl(url);
	if (dataUrl !== undefined) {
		return { inlineData: { mimeType: dataUrl.mediaType, data: dataUrl.data } };
	}
	for (const prefix of FILE_URI_PREFIXES) {
		if (url.startsWith(prefix)) {
			return { fileData: { fileUri: url } };
		}
	}
	return undefined;
}

/**
 * 把 Messages 的图片块翻译成 Gemini part。
 * @param block - Messages 内容块
 */
function imagePart(block: Record<string, unknown>): Record<string, unknown> | undefined {
	const source = recordAt(block, "source") ?? {};
	const sourceType = stringAt(source, "type");
	if (sourceType === "base64") {
		const mediaType = stringAt(source, "media_type") ?? "image/png";
		const data = stringAt(source, "data") ?? "";
		return filePart(`data:${mediaType};base64,${data}`);
	}
	if (sourceType === "url") {
		const url = stringAt(source, "url");
		return url === undefined ? undefined : filePart(url);
	}
	return undefined;
}

/**
 * 把 Messages 的文档块翻译成 Gemini part。
 *
 * Gemini 的文档响应位置只能放文本；文档附件没有对应字段，因此 base64/URL 文档在响应
 * 方向会被丢弃，只有纯文本文档能落到 text part。
 * @param block - Messages 内容块
 */
function documentPart(block: Record<string, unknown>): Record<string, unknown> | undefined {
	const source = recordAt(block, "source") ?? {};
	if (stringAt(source, "type") === "text") {
		return { text: stringAt(source, "data") ?? "" };
	}
	return undefined;
}

/**
 * 把非文本内容块翻译成 Gemini part；不能表达时返回 undefined。
 * @param block - Messages 内容块
 */
function mediaPart(block: Record<string, unknown>): Record<string, unknown> | undefined {
	switch (stringAt(block, "type")) {
		case "image":
			return imagePart(block);
		case "document":
			return documentPart(block);
		default:
			return undefined;
	}
}

/**
 * 判断这个内容块能否解码出内容。
 *
 * 只有解码出的块才打断相邻文本的合并；被解码阶段忽略的块不能留下痕迹，否则文本会被
 * 拆成多个 part。
 * @param block - Messages 内容块
 */
function blockDecodes(block: Record<string, unknown>): boolean {
	switch (stringAt(block, "type") ?? "text") {
		case "text":
			return (stringAt(block, "text") ?? "").length > 0 || cacheControlPresent(block);
		case "image": {
			const source = recordAt(block, "source") ?? {};
			const sourceType = stringAt(source, "type");
			if (sourceType === "base64") {
				return true;
			}
			if (sourceType === "url") {
				return stringAt(source, "url") !== undefined;
			}
			return sourceType === "file" && stringAt(source, "file_id") !== undefined;
		}
		case "document": {
			const source = recordAt(block, "source") ?? {};
			const sourceType = stringAt(source, "type");
			if (sourceType === "base64" || sourceType === "text") {
				return true;
			}
			return sourceType === "url" && stringAt(source, "url") !== undefined;
		}
		case "tool_use":
		case "tool_result":
		case "thinking":
		case "redacted_thinking":
			return true;
		default:
			return (stringAt(block, "text") ?? "").length > 0;
	}
}

/**
 * 判断内容块是否带 cache_control；它不影响 Gemini 输出，但会让空文本块也参与解码。
 * @param block - Messages 内容块
 */
function cacheControlPresent(block: Record<string, unknown>): boolean {
	const type = stringAt(recordAt(block, "cache_control"), "type");
	return type !== undefined && type.length > 0;
}

/**
 * 把 Messages 内容数组翻译成 Gemini parts。
 *
 * 只有文本需要合并：Gemini 的 text part 不允许把一次回答拆成多段；工具、思考、附件都
 * 各自成为独立 part，顺序保持原样。
 * @param content - Messages 响应的 content 字段
 */
function contentParts(content: unknown): Record<string, unknown>[] {
	const blocks: unknown[] = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
	const parts: Record<string, unknown>[] = [];
	let openText: OpenText | undefined;
	for (const raw of blocks) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				openText = appendTextPart(parts, raw, openText);
			}
			continue;
		}
		const block = asRecord(raw);
		if (block === undefined || !blockDecodes(block)) {
			continue;
		}
		switch (stringAt(block, "type") ?? "text") {
			case "text": {
				const text = stringAt(block, "text") ?? "";
				if (text.length > 0) {
					openText = appendTextPart(parts, text, openText);
				}
				break;
			}
			case "image":
			case "document": {
				openText = undefined;
				const media = mediaPart(block);
				if (media !== undefined) {
					parts.push(media);
				}
				break;
			}
			case "thinking": {
				openText = undefined;
				const thinking = stringAt(block, "thinking") ?? "";
				if (thinking.length > 0) {
					const signature = stringAt(block, "signature");
					parts.push({
						text: thinking,
						thought: true,
						...(signature === undefined ? {} : { thoughtSignature: signature }),
					});
				}
				break;
			}
			case "tool_use": {
				openText = undefined;
				parts.push({
					functionCall: {
						id: stringAt(block, "id") ?? generateId("toolu"),
						name: stringAt(block, "name") ?? "",
						args: parseArgumentsObject(stringifyArguments(block["input"])),
					},
				});
				break;
			}
			case "tool_result":
			case "redacted_thinking": {
				openText = undefined;
				break;
			}
			default: {
				// 未知类型的块在解码时按文本处理；空文本不产生 part，也不打断合并。
				const text = stringAt(block, "text");
				if (text !== undefined && text.length > 0) {
					openText = appendTextPart(parts, text, openText);
				}
			}
		}
	}
	return parts;
}

/**
 * 把一段文本追加到相邻的 text part，或新开一个 part。
 * @param parts - Gemini parts
 * @param text - 文本
 * @param open - 当前可追加的 text part
 */
function appendTextPart(parts: Record<string, unknown>[], text: string, open: OpenText | undefined): OpenText {
	if (open !== undefined) {
		open.text += text;
		open.part["text"] = open.text;
		return open;
	}
	const part: Record<string, unknown> = { text: text };
	parts.push(part);
	return { part: part, text: text };
}

/**
 * 把 Messages usage 换算成 Gemini usageMetadata。
 * @param usage - Messages 的 usage 对象
 */
function usageMetadata(usage: Record<string, unknown> | undefined): Record<string, unknown> {
	const input = numberAt(usage, "input_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens") ?? 0;
	const cached = numberAt(usage, "cache_read_input_tokens");
	const created = numberAt(usage, "cache_creation_input_tokens");
	const promptTokens = input + (cached ?? 0) + (created ?? 0);
	return {
		promptTokenCount: promptTokens,
		candidatesTokenCount: Math.max(0, output),
		totalTokenCount: promptTokens + output,
		...(cached === undefined ? {} : { cachedContentTokenCount: cached }),
	};
}

/**
 * 把 Messages stop_reason 换算成 Gemini finishReason。
 *
 * 旧管线先归一成「长度/安全/工具/停止」，再由 Gemini 编码器收敛；这里直接写出收敛后的
 * 结果：工具调用与普通结束在 Gemini 都是 STOP。
 * @param stopReason - Messages 的 stop_reason
 */
function finishReason(stopReason: string | undefined): string {
	switch (stopReason) {
		case "max_tokens":
		case "model_context_window_exceeded":
			return "MAX_TOKENS";
		case "refusal":
		case "sensitive":
			return "SAFETY";
		default:
			return "STOP";
	}
}

/**
 * 把 Messages 响应体翻译成 Gemini 响应体。
 * @param body - Messages 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isErrorBody(body)) {
		return errorResponse(body);
	}
	const parts = contentParts(body["content"]);
	return {
		responseId: stringAt(body, "id") ?? generateId(GEMINI_RESPONSE_ID_PREFIX),
		modelVersion: context.model,
		candidates: [
			{
				content: { role: "model", parts: parts },
				finishReason: finishReason(stringAt(body, "stop_reason")),
				index: 0,
			},
		],
		usageMetadata: usageMetadata(recordAt(body, "usage")),
	};
};
