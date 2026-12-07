/**
 * chat → messages 非流式响应直转。
 *
 * 响应正文的载体不同：chat 把正文放在 `choices[0].message.content`（字符串或片段数组），
 * messages 用扁平的 `content` 块数组，并且块类型按语义划分。转换时文本块要按 messages 的
 * 规则合并相邻项、丢掉空文本，否则客户端会看到本不该出现的空文本块；思考则落成独立的
 * thinking 块，chat 的 `reasoning_content`、`reasoning_details`、`thinking_blocks` 三种写法
 * 都要能读。messages 没有拒答字段，chat 的 `refusal` 只能当普通文本块送出。
 *
 * 工具调用的差别在 ID 与参数形态：chat 的 `tool_calls[].function.arguments` 是 JSON 字符串，
 * messages 的 `tool_use.input` 是对象，所以参数要重新解析；解析失败只能给空对象，不能让整条
 * 响应失败。调用 ID 末尾可能带着 Gemini thoughtSignature（chat 侧用 ID 携带签名），写回
 * messages 前要剥掉并归一化成 Anthropic 允许的字符集。chat 的 id 也要归一化成 `msg_` 前缀，
 * 有些客户端按前缀判断响应类型。
 *
 * 用量口径不同：messages 的 `input_tokens` 不含缓存命中和缓存写入，两者单独列
 * `cache_read_input_tokens` / `cache_creation_input_tokens`，而 chat 的 `prompt_tokens` 是包含
 * 它们的总数，所以要在出口做减法并夹到非负。结束原因同样是一张对照表：chat 的
 * `tool_calls` 对应 `tool_use`，`length` 对应 `max_tokens`，`content_filter` 对应 `refusal`，
 * 其余按 `end_turn` 处理；带工具调用时 messages 侧仍要求 `stop_reason=tool_use`。
 */

import type { ResponseTranslator } from "../../types";
import { arrayAt, asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, sanitizeToolId, toAnthropicId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import { splitThoughtSignature } from "../../shared/thoughtSignature";

/**
 * 判断响应体是否为错误载荷；错误要按入口协议的错误结构返回，不能当成正文翻译。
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
 * 把 Google 风格的状态码归一到 Anthropic 的错误类型。
 * @param type - 错误类型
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
 * 把上游错误载荷翻译成 messages 的错误结构。
 * @param body - 上游响应体
 */
function messagesError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	return {
		type: "error",
		error: {
			type: normalizeErrorType(
				stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error",
			),
			message: stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败",
		},
	};
}

/**
 * 把 content 归一为待遍历的元素序列；字符串内容等价于单个文本元素。
 * @param content - chat 消息内容
 */
function elementsOf(content: unknown): readonly unknown[] {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [content];
	}
	return Array.isArray(content) ? content : [];
}

/**
 * 读取思考文本：chat 有 reasoning_content、reasoning_details、thinking_blocks 三种写法。
 * @param message - 待写入的 chat 消息
 */
function reasoningTexts(message: Record<string, unknown>): string[] {
	const texts: string[] = [];
	const direct = stringAt(message, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		texts.push(direct);
	} else {
		const details = arrayAt(message, "reasoning_details");
		if (details !== undefined) {
			const joined: string[] = [];
			for (const item of details) {
				const text = stringAt(asRecord(item), "text", "content");
				if (text !== undefined && text.length > 0) {
					joined.push(text);
				}
			}
			if (joined.length > 0) {
				texts.push(joined.join(""));
			}
		}
	}
	// reasoning_details 与 reasoning_content 是同一段思考的两种写法，已经取过就不再重复；
	// thinking_blocks 可能补充额外块，按文本去重后追加。
	for (const block of asRecordArray(message["thinking_blocks"])) {
		const text = stringAt(block, "thinking", "text");
		if (text !== undefined && text.length > 0 && !texts.includes(text)) {
			texts.push(text);
		}
	}
	return texts;
}

/**
 * chat 图片地址 → messages 图片块；data URL 拆成 base64 source。
 * @param url - 图片或文件地址
 */
function imageBlock(url: string): Record<string, unknown> {
	const comma = url.indexOf(",");
	const prefix = url.slice(0, comma);
	if (url.startsWith("data:") && prefix.endsWith(";base64")) {
		const mediaType = url.slice(5, prefix.length - 7) || "image/png";
		return { type: "image", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) } };
	}
	if (url.startsWith("data:")) {
		const mediaType = url.slice(5, comma).split(";")[0] || "image/png";
		return { type: "image", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) } };
	}
	return { type: "image", source: { type: "url", url: url } };
}

/**
 * chat 文件地址 → messages 文档块；data URL 拆成 base64 source。
 * @param url - 图片或文件地址
 * @param title - 文档标题
 */
function documentBlock(url: string, title: string | undefined): Record<string, unknown> {
	const titleField = title === undefined ? {} : { title: title };
	if (url.startsWith("data:")) {
		const comma = url.indexOf(",");
		const header = url.slice(5, comma);
		const mediaType = header.endsWith(";base64") ? header.slice(0, -7) : (header.split(";")[0] ?? "application/pdf");
		return { type: "document", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) }, ...titleField };
	}
	return { type: "document", source: { type: "url", url: url }, ...titleField };
}

/**
 * 读取 chat usage，折算成 Anthropic 的 token 口径。
 * @param usage - chat 用量
 */
function anthropicUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> {
	const prompt = recordAt(usage, "prompt_tokens_details", "input_tokens_details");
	const input = numberAt(usage, "prompt_tokens", "input_tokens") ?? 0;
	const output = numberAt(usage, "completion_tokens", "output_tokens") ?? 0;
	const cached = numberAt(prompt, "cached_tokens") ?? numberAt(usage, "cache_read_input_tokens");
	const created = numberAt(prompt, "cache_creation_tokens", "cache_write_tokens") ?? numberAt(usage, "cache_creation_input_tokens");
	return {
		input_tokens: Math.max(0, input - (cached ?? 0) - (created ?? 0)),
		output_tokens: output,
		...(cached !== undefined && cached > 0 ? { cache_read_input_tokens: cached } : {}),
		...(created !== undefined && created > 0 ? { cache_creation_input_tokens: created } : {}),
	};
}

/**
 * chat finish_reason → Anthropic stop_reason。
 * @param reason - 结束原因
 * @param hasToolCalls - 是否出现工具调用
 */
function finishToAnthropic(reason: string, hasToolCalls: boolean): string {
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
 * chat finish_reason → 归一化结束原因；带工具调用时以调用为准。
 * @param choice - chat 的 choice
 * @param hasToolCalls - 是否出现工具调用
 */
function finishReasonOf(choice: Record<string, unknown> | undefined, hasToolCalls: boolean): string {
	switch (stringAt(choice, "finish_reason")) {
		case "length":
			return "length";
		case "content_filter":
			return "content_filter";
		case "tool_calls":
		case "function_call":
			return "tool_calls";
		default:
			return hasToolCalls ? "tool_calls" : "stop";
	}
}

/**
 * 翻译入口响应。
 * @param body - 上游响应体
 * @param context - 模型映射上下文
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isErrorBody(body)) {
		return messagesError(body);
	}
	const choice = asRecordArray(body["choices"])[0];
	const message = recordAt(choice, "message") ?? {};
	const content: Record<string, unknown>[] = [];
	// 相邻文本块在 messages 里等价于一段文本，但要按片段边界合并：夹在中间的思考或拒答
	// 会截断合并，空文本片段只在紧跟前一段文本时才有意义。
	let openText = false;
	const mergeText = (text: string): void => {
		const last = content.at(-1);
		if (openText && last !== undefined) {
			last["text"] = `${String(last["text"])}${text}`;
			return;
		}
		if (text.length === 0) {
			return;
		}
		content.push({ type: "text", text: text });
		openText = true;
	};
	const pushBlock = (block: Record<string, unknown>): void => {
		content.push(block);
		openText = false;
	};
	let hasToolUse = false;
	for (const text of reasoningTexts(message)) {
		pushBlock({ type: "thinking", thinking: text });
	}
	for (const element of elementsOf(message["content"])) {
		if (typeof element === "string") {
			if (element.length > 0) {
				mergeText(element);
			}
			continue;
		}
		const part = asRecord(element);
		if (part === undefined) {
			continue;
		}
		const type = stringAt(part, "type");
		if (type === "text" || type === "input_text" || type === "output_text") {
			const text = stringAt(part, "text");
			if (text !== undefined && text.length > 0) {
				mergeText(text);
			}
			continue;
		}
		if (type === "image_url" || type === "image") {
			const imageUrl = part["image_url"];
			const image = asRecord(imageUrl);
			const url = typeof imageUrl === "string" ? imageUrl : (stringAt(image, "url") ?? stringAt(part, "url"));
			if (url !== undefined && url.length > 0) {
				pushBlock(imageBlock(url));
			}
			continue;
		}
		if (type === "file") {
			const file = recordAt(part, "file") ?? part;
			const data = stringAt(file, "file_data", "data");
			const fileId = stringAt(file, "file_id");
			const title = stringAt(file, "filename", "name");
			if (data !== undefined) {
				pushBlock(documentBlock(data, title));
			} else if (fileId !== undefined) {
				pushBlock({
					type: "document",
					source: { type: "file", file_id: fileId },
					...(title === undefined ? {} : { title: title }),
				});
			}
			continue;
		}
		if (type === "refusal") {
			const text = stringAt(part, "refusal", "text");
			if (text !== undefined && text.length > 0) {
				// 拒答是独立片段，即使渲染成文本块也不能和相邻文本合并。
				pushBlock({ type: "text", text: text });
			}
			continue;
		}
		if (type === "input_audio" || type === "audio") {
			continue;
		}
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			mergeText(text);
		}
	}
	const refusal = stringAt(message, "refusal");
	if (refusal !== undefined && refusal.length > 0) {
		pushBlock({ type: "text", text: refusal });
	}
	for (const raw of asRecordArray(message["tool_calls"])) {
		const fn = recordAt(raw, "function");
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		// 调用 ID 可能带着 Gemini 的 thoughtSignature 后缀，messages 侧只认裸 ID。
		const split = splitThoughtSignature(stringAt(raw, "id") ?? generateId("call"));
		pushBlock({
			type: "tool_use",
			id: sanitizeToolId(split.id),
			name: name,
			input: parseArgumentsObject(stringifyArguments(fn?.["arguments"])),
		});
		hasToolUse = true;
	}
	return {
		id: toAnthropicId(stringAt(body, "id") ?? generateId("chatcmpl")),
		type: "message",
		role: "assistant",
		model: context.model,
		content: content,
		stop_reason: finishToAnthropic(finishReasonOf(choice, hasToolUse), hasToolUse),
		stop_sequence: null,
		usage: anthropicUsage(recordAt(body, "usage")),
	};
};
