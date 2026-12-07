/**
 * OpenAI Chat → Gemini 的非流式响应翻译。
 *
 * 方向反过来以后，落差集中在这些地方：
 *
 * 1. 消息结构。chat 只有一条 choices[0].message，正文可以是字符串，也可以是 text、image_url、
 *    file、refusal 混排的块数组；Gemini 把它们统统放进 candidates[0].content.parts。相邻的文本块
 *    在 Gemini 里没有理由拆开，这里按顺序合并成一个 text part，而 refusal、图片、文件会打断合并，
 *    因为它们在 parts 里是不同形状的片段。
 *
 * 2. 工具调用。chat 的 tool_calls 参数是 JSON 字符串、调用 ID 可能带着 `__thought__签名` 后缀
 *    （上一轮我们为了不丢 Gemini 的 thoughtSignature 而附上去的）。Gemini 要的是 name + args 对象，
 *    所以这里把 ID 拆回干净的调用 ID、把参数串解析成对象，签名重新挂回 part 上的 thoughtSignature。
 *
 * 3. 思考。chat 的 reasoning_content、thinking_blocks 在 Gemini 用带 thought:true 的 text part
 *    表达；Gemini 3+ 回放时还要求签名，但 chat 侧没有签名可带，因此这里只输出文本，不带
 *    thoughtSignature。
 *
 * 4. 用量与结束原因。Gemini 的 usageMetadata 把思考 token 单独算在 thoughtsTokenCount 里、
 *    candidatesTokenCount 不含思考部分，而 chat 的 completion_tokens 含推理 token，所以要把
 *    reasoning_tokens 从 completion_tokens 里减出来。结束原因上 Gemini 只有 STOP/MAX_TOKENS/
 *    SAFETY 几种粗粒度值，chat 的 stop 与 tool_calls 都只能落成 STOP，客户端据 parts 里有没有
 *    functionCall 自行判断。
 *
 * 错误载荷不回 Gemini 形状：旧管线对 Gemini 入口沿用 chat 风格的 { error: { message, ... } }，
 * 客户端按这个结构读错误，这里保持一致。
 */

import type { ResponseTranslator, TranslationContext } from "../../types";
import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import { parseDataUrl } from "../../shared/media";
import { splitThoughtSignature } from "../../shared/thoughtSignature";

/**
 * 判断响应体是不是错误载荷。
 * @param body - chat 响应体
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
 * 把 Google 风格的状态码归一到 OpenAI/Anthropic 的错误类型。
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
 * 把 chat 风格的错误载荷翻译成入口协议错误结构。
 *
 * 入口是 Gemini 时仍沿用 chat 形状，这是旧管线对 Gemini 入口的处理方式，客户端已按它解析。
 * @param body - 错误载荷
 */
function translateError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { error: { message: message, type: normalizeErrorType(type), param: null, code: null } };
}

/**
 * 把 chat 的思考字段整理成 Gemini 的 thought 文本列表。
 *
 * chat 里同一段思考可能同时出现在 reasoning_content 和 thinking_blocks，重复的只保留一次。
 * @param message - choices[0].message
 */
function thinkingTextsOf(message: Record<string, unknown>): string[] {
	const texts: string[] = [];
	const direct = stringAt(message, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		texts.push(direct);
	} else {
		const joined = asRecordArray(message["reasoning_details"])
			.map((item) => stringAt(item, "text", "content") ?? "")
			.filter((text) => text.length > 0)
			.join("");
		if (joined.length > 0) {
			texts.push(joined);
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
 * 把 data URL 或远程地址落成 Gemini 的 inlineData/fileData。
 * @param url - 图片或文件地址
 */
function geminiMediaPartOf(url: string): Record<string, unknown> | undefined {
	const dataUrl = parseDataUrl(url);
	if (dataUrl !== undefined) {
		return { inlineData: { mimeType: dataUrl.mediaType, data: dataUrl.data } };
	}
	if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("gs://") || url.startsWith("files/")) {
		return { fileData: { fileUri: url } };
	}
	return undefined;
}

/**
 * 把 chat 的正文内容翻成 Gemini 的 parts。
 *
 * chat 允许同一段文本被拆成多个 text 块，Gemini 侧没有这个约定，所以相邻文本先攒起来再输出；
 * refusal、图片、文件属于不同片段，会把文本攒批截断。
 * @param content - choices[0].message.content
 */
function contentPartsOf(content: unknown): Record<string, unknown>[] {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [{ text: content }];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	const parts: Record<string, unknown>[] = [];
	let pendingText = "";
	const flushText = (): void => {
		if (pendingText.length > 0) {
			parts.push({ text: pendingText });
		}
		pendingText = "";
	};
	for (const item of content) {
		if (typeof item === "string") {
			if (item.length > 0) {
				pendingText += item;
			}
			continue;
		}
		const part = asRecord(item);
		if (part === undefined) {
			continue;
		}
		const type = stringAt(part, "type");
		if (type === "text" || type === "input_text" || type === "output_text") {
			const text = stringAt(part, "text");
			if (text !== undefined && text.length > 0) {
				pendingText += text;
			}
			continue;
		}
		if (type === "image_url" || type === "image") {
			const imageUrl = part["image_url"];
			const imageRecord = asRecord(imageUrl);
			const url = typeof imageUrl === "string" ? imageUrl : (stringAt(imageRecord, "url") ?? stringAt(part, "url"));
			if (url === undefined || url.length === 0) {
				continue;
			}
			flushText();
			const media = geminiMediaPartOf(url);
			if (media !== undefined) {
				parts.push(media);
			}
			continue;
		}
		if (type === "file") {
			const file = recordAt(part, "file") ?? part;
			const data = stringAt(file, "file_data", "data");
			const fileId = stringAt(file, "file_id");
			if (data === undefined && fileId === undefined) {
				continue;
			}
			// chat 的文件引用在 Gemini 响应 parts 里没有对应形状，只能丢弃；但它仍是一段独立
			// 片段，会打断相邻文本的合并，所以先在这里把攒着的文本收尾。
			flushText();
			continue;
		}
		if (type === "refusal") {
			const text = stringAt(part, "refusal", "text");
			if (text !== undefined && text.length > 0) {
				flushText();
				parts.push({ text: text });
			}
			continue;
		}
		if (type === "input_audio" || type === "audio") {
			// chat 的音频输入在 Gemini parts 里没有对应形状，丢弃。
			continue;
		}
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			pendingText += text;
		}
	}
	flushText();
	return parts;
}

/**
 * 把 chat 的 tool_calls 翻成 Gemini 的 functionCall parts。
 * @param value - choices[0].message.tool_calls
 */
function toolCallPartsOf(value: unknown): Record<string, unknown>[] {
	const parts: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		const fn = recordAt(raw, "function");
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		// 调用 ID 末尾可能带着上一轮附上的 thoughtSignature，拆干净再交给 Gemini。
		const split = splitThoughtSignature(stringAt(raw, "id") ?? generateId("call"));
		const signature =
			split.signature ??
			stringAt(recordAt(raw, "provider_specific_fields"), "thought_signature") ??
			stringAt(recordAt(fn, "provider_specific_fields"), "thought_signature");
		parts.push({
			...(signature === undefined ? {} : { thoughtSignature: signature }),
			functionCall: {
				id: split.id,
				name: name,
				args: parseArgumentsObject(stringifyArguments(fn?.["arguments"])),
			},
		});
	}
	return parts;
}

/**
 * 把 chat 的 usage 翻成 Gemini 的 usageMetadata。
 *
 * chat 的 completion_tokens 含推理 token，Gemini 的 candidatesTokenCount 不含，所以要从
 * completion_tokens 里减掉 reasoning_tokens 再写；缓存写入在 Gemini 没有字段，丢弃。
 * @param value - chat 响应的 usage
 */
function geminiUsageOf(value: unknown): Record<string, unknown> {
	const usage = asRecord(value);
	const promptDetails = recordAt(usage, "prompt_tokens_details", "input_tokens_details");
	const completionDetails = recordAt(usage, "completion_tokens_details", "output_tokens_details");
	const input = numberAt(usage, "prompt_tokens", "input_tokens") ?? 0;
	const output = numberAt(usage, "completion_tokens", "output_tokens") ?? 0;
	const cached = numberAt(promptDetails, "cached_tokens") ?? numberAt(usage, "cache_read_input_tokens");
	const reasoningTokens = numberAt(completionDetails, "reasoning_tokens") ?? numberAt(usage, "reasoning_tokens");
	return {
		promptTokenCount: input,
		candidatesTokenCount: Math.max(0, output - (reasoningTokens ?? 0)),
		totalTokenCount: numberAt(usage, "total_tokens") ?? input + output,
		...(cached === undefined ? {} : { cachedContentTokenCount: cached }),
		...(reasoningTokens === undefined ? {} : { thoughtsTokenCount: reasoningTokens }),
	};
}

/**
 * 把 chat 的 finish_reason 翻成 Gemini 的 finishReason。
 *
 * Gemini 没有「以工具调用结束」这个值，chat 的 stop 与 tool_calls 都落成 STOP；length 与
 * content_filter 分别对应 MAX_TOKENS 与 SAFETY。
 * @param choice - choices[0]
 */
function geminiFinishReasonOf(choice: Record<string, unknown> | undefined): string {
	switch (stringAt(choice, "finish_reason")) {
		case "length":
			return "MAX_TOKENS";
		case "content_filter":
			return "SAFETY";
		default:
			return "STOP";
	}
}

/**
 * 把 chat 非流式响应翻译回 Gemini 响应。
 * @param body - chat 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context: TranslationContext): Record<string, unknown> => {
	if (isErrorBody(body)) {
		return translateError(body);
	}
	const choice = asRecordArray(body["choices"])[0];
	const message = recordAt(choice, "message") ?? {};
	const parts: Record<string, unknown>[] = [];
	for (const text of thinkingTextsOf(message)) {
		parts.push({ text: text, thought: true });
	}
	parts.push(...contentPartsOf(message["content"]));
	const refusal = stringAt(message, "refusal");
	if (refusal !== undefined && refusal.length > 0) {
		// refusal 在 parts 里是独立片段，不能并进前一段文本。
		parts.push({ text: refusal });
	}
	parts.push(...toolCallPartsOf(message["tool_calls"]));
	return {
		responseId: stringAt(body, "id") ?? generateId("chatcmpl"),
		modelVersion: context.model,
		candidates: [
			{
				content: { role: "model", parts: parts },
				finishReason: geminiFinishReasonOf(choice),
				index: 0,
			},
		],
		usageMetadata: geminiUsageOf(body["usage"]),
	};
};
