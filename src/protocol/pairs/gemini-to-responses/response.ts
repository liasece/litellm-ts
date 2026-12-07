/**
 * OpenAI Responses 响应体 → Gemini generateContent 响应体。
 *
 * Responses 把一次回答拆成 output 项：message 里放 output_text、reasoning 里放摘要、
 * function_call 里放调用；Gemini 只有 candidates[0].content.parts 一层，所以这里把各项
 * 按原顺序展平成 parts。文本与思考在 Gemini 侧都是 text 片段，用 thought 标记区分；
 * 工具调用写成 functionCall，参数从 JSON 字符串解析回对象。
 *
 * 取舍说明：
 * - Responses 的 output 里可能包含 input_file 这类文件项，Gemini 的响应 parts 没有可回显
 *   的文件形态，只能丢弃；正文里相邻的文本片段则合并成一个 text 片段，避免客户端看到碎片。
 * - 思考片段只有带正文时才写 thought 片段；Responses 的 `encrypted_content` 在 Gemini 侧最接近
 *   `thoughtSignature`，因此原样写回 thoughtSignature，签名内容本身由上游解释，网关不做转换。
 * - Responses 的 status 与 incomplete_details 只能压成 Gemini 的 finishReason：超长和不完整
 *   都写 MAX_TOKENS，内容过滤写 SAFETY，失败写 OTHER，其余一律 STOP。
 * - 用量做一次有损换算：Responses 的 input/output/total 直接对应 Gemini 的三个计数，
 *   缓存命中写 cachedContentTokenCount；思考 token 从输出里拆出来写 thoughtsTokenCount，
 *   并从 candidatesTokenCount 里扣掉。
 * - 响应 ID 原样写进 responseId，模型名用客户端请求的模型名，保证客户端只看到自己认识的值。
 */

import type { ResponseTranslator } from "../../types";
import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import { inlineDataOf } from "../../shared/media";

/** Responses output 项里能翻译到 Gemini 的内容。 */
type ResponsesPiece =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "refusal"; readonly text: string }
	| { readonly kind: "reasoning"; readonly text: string; readonly signature?: string }
	| { readonly kind: "image"; readonly url: string }
	| { readonly kind: "document" }
	| { readonly kind: "toolCall"; readonly id: string; readonly name: string; readonly argumentsJson: string };

/**
 * 汇总一条 reasoning 项里的文本。
 * @param item - reasoning 项
 */
function reasoningText(item: Record<string, unknown>): string {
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
 * 解码 message 项的 content 数组。
 * @param content - content 字段
 * @param pieces - 输出片段
 */
function appendContentPieces(content: unknown, pieces: ResponsesPiece[]): void {
	if (typeof content === "string") {
		if (content.length > 0) {
			pieces.push({ kind: "text", text: content });
		}
		return;
	}
	if (!Array.isArray(content)) {
		return;
	}
	for (const raw of content) {
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		const type = stringAt(part, "type");
		if (type === "input_text" || type === "output_text" || type === "text") {
			const text = stringAt(part, "text") ?? "";
			if (text.length > 0) {
				pieces.push({ kind: "text", text: text });
			}
			continue;
		}
		if (type === "input_image" || type === "image_url") {
			const imageRef = part["image_url"];
			const imageRecord = asRecord(imageRef);
			const url = typeof imageRef === "string" ? imageRef : stringAt(imageRecord, "url");
			if (url !== undefined && url.length > 0) {
				pieces.push({ kind: "image", url: url });
			}
			continue;
		}
		if (type === "input_file") {
			// Gemini 的响应 parts 没有回显文件的形态，但保留占位，避免相邻文本被错误合并。
			if (stringAt(part, "file_id") !== undefined || stringAt(part, "file_data") !== undefined) {
				pieces.push({ kind: "document" });
			}
			continue;
		}
		if (type === "refusal") {
			const text = stringAt(part, "refusal", "text");
			if (text !== undefined && text.length > 0) {
				pieces.push({ kind: "refusal", text: text });
			}
			continue;
		}
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			pieces.push({ kind: "text", text: text });
		}
	}
}

/**
 * 把 Responses 的 output 项展平成片段序列。
 * @param value - output 字段
 */
function convertOutput(value: unknown): ResponsesPiece[] {
	const pieces: ResponsesPiece[] = [];
	for (const item of asRecordArray(value)) {
		const type = stringAt(item, "type");
		if (type === "message") {
			appendContentPieces(item["content"], pieces);
			continue;
		}
		if (type === "function_call") {
			const name = stringAt(item, "name");
			if (name !== undefined && name.length > 0) {
				pieces.push({
					kind: "toolCall",
					id: stringAt(item, "call_id", "id") ?? generateId("call"),
					name: name,
					argumentsJson: stringifyArguments(item["arguments"]),
				});
			}
			continue;
		}
		if (type === "reasoning") {
			const encrypted = stringAt(item, "encrypted_content");
			pieces.push({
				kind: "reasoning",
				text: reasoningText(item),
				...(encrypted === undefined ? {} : { signature: encrypted }),
			});
		}
	}
	return pieces;
}

/**
 * 合并相邻文本片段；空的文本片段直接丢弃。
 * @param pieces - 内容片段
 */
function mergeAdjacentText(pieces: readonly ResponsesPiece[]): ResponsesPiece[] {
	const merged: ResponsesPiece[] = [];
	for (const piece of pieces) {
		const previous = merged.at(-1);
		if (piece.kind === "text" && previous?.kind === "text") {
			merged[merged.length - 1] = { kind: "text", text: previous.text + piece.text };
			continue;
		}
		if (piece.kind === "text" && piece.text.length === 0) {
			continue;
		}
		merged.push(piece);
	}
	return merged;
}

/**
 * 把图片地址写成 Gemini 的 inlineData 或 fileData。
 * @param url - data URL 或远程地址
 */
function filePartOf(url: string): Record<string, unknown> | undefined {
	const inline = inlineDataOf(url);
	if (inline !== undefined) {
		return { inlineData: { mimeType: inline.mimeType, data: inline.data } };
	}
	if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("gs://") || url.startsWith("files/")) {
		return { fileData: { fileUri: url } };
	}
	return undefined;
}

/**
 * 把片段序列写成 Gemini parts。
 * @param pieces - 内容片段
 */
function convertParts(pieces: readonly ResponsesPiece[]): Record<string, unknown>[] {
	const parts: Record<string, unknown>[] = [];
	for (const piece of mergeAdjacentText(pieces)) {
		switch (piece.kind) {
			case "text": {
				parts.push({ text: piece.text });
				break;
			}
			case "refusal": {
				parts.push({ text: piece.text });
				break;
			}
			case "reasoning": {
				if (piece.text.length > 0) {
					parts.push({
						text: piece.text,
						thought: true,
						...(piece.signature === undefined ? {} : { thoughtSignature: piece.signature }),
					});
				}
				break;
			}
			case "image": {
				const filePart = filePartOf(piece.url);
				if (filePart !== undefined) {
					parts.push(filePart);
				}
				break;
			}
			case "toolCall": {
				parts.push({
					functionCall: {
						id: piece.id,
						name: piece.name,
						args: parseArgumentsObject(piece.argumentsJson),
					},
				});
				break;
			}
			default: {
				// 文件项在 Gemini 响应里没有对应写法。
				break;
			}
		}
	}
	return parts;
}

/**
 * 把 Responses usage 写成 Gemini usageMetadata。
 * @param usage - usage 字段
 */
function convertUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> {
	const inputDetails = recordAt(usage, "input_tokens_details", "prompt_tokens_details");
	const outputDetails = recordAt(usage, "output_tokens_details", "completion_tokens_details");
	const inputTokens = numberAt(usage, "input_tokens", "prompt_tokens") ?? 0;
	const outputTokens = numberAt(usage, "output_tokens", "completion_tokens") ?? 0;
	const cachedTokens = numberAt(inputDetails, "cached_tokens");
	const reasoningTokens = numberAt(outputDetails, "reasoning_tokens");
	return {
		promptTokenCount: inputTokens,
		candidatesTokenCount: Math.max(0, outputTokens - (reasoningTokens ?? 0)),
		totalTokenCount: numberAt(usage, "total_tokens") ?? inputTokens + outputTokens,
		...(cachedTokens === undefined ? {} : { cachedContentTokenCount: cachedTokens }),
		...(reasoningTokens === undefined ? {} : { thoughtsTokenCount: reasoningTokens }),
	};
}

/**
 * 把 Responses 的 status 与 incomplete_details 写成 Gemini finishReason。
 * @param body - Responses 响应体
 */
function finishReasonOf(body: Record<string, unknown>): string {
	const status = stringAt(body, "status");
	if (status === "failed") {
		return "OTHER";
	}
	if (status === "incomplete") {
		return stringAt(recordAt(body, "incomplete_details"), "reason") === "content_filter" ? "SAFETY" : "MAX_TOKENS";
	}
	return "STOP";
}

/**
 * 把 Responses 响应体翻译回 Gemini 响应体。
 * @param body - Responses 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	return {
		responseId: stringAt(body, "id") ?? generateId("resp"),
		modelVersion: context.model,
		candidates: [
			{
				content: { role: "model", parts: convertParts(convertOutput(body["output"])) },
				finishReason: finishReasonOf(body),
				index: 0,
			},
		],
		usageMetadata: convertUsage(recordAt(body, "usage")),
	};
};
