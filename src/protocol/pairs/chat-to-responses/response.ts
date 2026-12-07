/**
 * responses → chat 非流式响应转换。
 *
 * responses 的响应体是「输出项数组 + 状态机」：正文在 message 项的 content 里，工具调用是
 * 独立的 function_call 项，思考是 reasoning 项，异常通过 status 与 error 字段表达。chat 的
 * 响应体只有一条 choices[0].message，所以这里把输出项按出现顺序折叠回同一条消息：文本与
 * 图片叠进 content，思考拼成 reasoning_content，拒答拼成 refusal，工具调用收集成
 * tool_calls。折叠会丢掉 responses 的项 ID、status、annotations 等 chat 没有容器的字段，
 * 这是协议本身的表达力差异，旧管线同样丢弃。
 *
 * 工具调用上，responses 的 function_call 用 call_id 关联结果，chat 用 tool_calls[].id；
 * 两边都能表达任意字符串 ID，因此直接透传，不做前缀归一化（旧管线也是这样）。
 *
 * 思考上，responses 把摘要放在 reasoning.summary（少数兼容实现放在 content），chat 只有
 * reasoning_content 一个字符串字段，多段思考只好用换行拼起来；reasoning 项的
 * encrypted_content 是上游不透明签名，chat 没有字段可带，这里只取文本。
 *
 * 用量两边都是 prompt/completion 与 input/output 的区别：responses 的 input_tokens 已经把
 * 缓存命中算在内，chat 的 prompt_tokens 同样包含缓存，所以数值直接对应，缓存与推理明细
 * 分别落到 prompt_tokens_details 与 completion_tokens_details。需要注意 chat 没有
 * cache_creation_tokens 的容器，这部分明细会丢。
 *
 * 结束原因是最容易出错的地方：chat 的 finish_reason 要由 responses 的 status 与是否有工具
 * 调用共同决定。completed 时看是否调用过工具，incomplete 时按 incomplete_details.reason
 * 区分长度截断与内容过滤，failed 时按旧管线的语义在有工具调用时仍报 tool_calls，否则报
 * stop，而不是自造一个 error 结束原因，因为 chat 客户端不认识它。
 */

import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";
import type { ResponseTranslator, TranslationContext } from "../../types";

/** 当前时间（秒）。 */
function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/**
 * 判断响应体是否为错误载荷。
 *
 * 有的上游用 {type:"error"}，有的用 {error:{...}}，还有的只给 {error:"字符串"}；三种都要
 * 走错误分支，而不是当成正常响应去解析空 choices。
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
 * 把 Google 风格的状态码归一到 OpenAI 的错误类型。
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
 * 把错误载荷翻译成 chat 的错误结构。
 * @param body - 错误载荷
 */
function convertError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { error: { message: message, type: normalizeErrorType(type), param: null, code: null } };
}

/**
 * 把 responses 的 usage 翻译成 chat 的 usage。
 *
 * 这里是流式与非流式共用的映射：responses 的缓存与推理明细不在顶层，而在两个 details
 * 对象里，chat 也正好用 details 承载，所以除 cache_creation_tokens 外都能一一对应。
 * @param usage - responses usage 对象
 */
export function chatUsageFromResponsesUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> {
	const inputDetails = recordAt(usage, "input_tokens_details", "prompt_tokens_details");
	const outputDetails = recordAt(usage, "output_tokens_details", "completion_tokens_details");
	const input = numberAt(usage, "input_tokens", "prompt_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens", "completion_tokens") ?? 0;
	const cached = numberAt(inputDetails, "cached_tokens");
	const reasoning = numberAt(outputDetails, "reasoning_tokens");
	return {
		prompt_tokens: input,
		completion_tokens: output,
		total_tokens: numberAt(usage, "total_tokens") ?? input + output,
		...(cached === undefined ? {} : { prompt_tokens_details: { cached_tokens: cached } }),
		...(reasoning === undefined ? {} : { completion_tokens_details: { reasoning_tokens: reasoning } }),
	};
}

/**
 * 汇总 reasoning 项的文本。
 *
 * 优先取 summary 里的 summary_text，摘要为空时退回 content 里的推理正文，多段之间直接
 * 拼接（旧管线如此，不加分隔），这样只发 content 的兼容上游也不会丢思考。
 * @param item - reasoning 输出项
 */
function reasoningItemText(item: Record<string, unknown>): string {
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

/** chat 响应消息的拼装过程状态。 */
interface ChatMessageBuilder {
	/** 已按出现顺序排好的 content 数组（只有出现图片或文件时才会被使用）。 */
	readonly contentItems: Record<string, unknown>[];
	/** 正文文本片段，用于「只有文本时 content 是字符串」的形态。 */
	readonly textParts: string[];
	/** 思考文本片段。 */
	readonly thinkingTexts: string[];
	/** 拒答文本片段。 */
	readonly refusalTexts: string[];
	/** 工具调用。 */
	readonly toolCalls: Record<string, unknown>[];
	/** 是否出现过图片或文件，决定 content 用数组还是字符串。 */
	hasMedia: boolean;
}

/**
 * 把 responses 的消息内容翻译成 chat 的 content 片段。
 *
 * chat 的 content 数组同时承载文本、图片与文件，且顺序有意义，因此文本片段必须留在
 * 原来的位置上；否则「文字、图片、文字」会被压成「文字、文字、图片」。
 * @param content - message 项的 content 字段
 * @param builder - 消息拼装状态
 */
function appendOutputContent(content: unknown, builder: ChatMessageBuilder): void {
	const appendText = (value: string): void => {
		builder.textParts.push(value);
		builder.contentItems.push({ type: "text", text: value });
	};
	const appendFile = (file: Record<string, unknown>): void => {
		builder.hasMedia = true;
		builder.contentItems.push({ type: "file", file: file });
	};
	if (typeof content === "string") {
		if (content.length > 0) {
			appendText(content);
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
		switch (stringAt(part, "type")) {
			case "input_text":
			case "output_text":
			case "text": {
				const text = stringAt(part, "text") ?? "";
				if (text.length > 0) {
					appendText(text);
				}
				break;
			}
			case "input_image":
			case "image_url": {
				const imageUrl = part["image_url"];
				const image = asRecord(imageUrl);
				const url = typeof imageUrl === "string" ? imageUrl : stringAt(image, "url");
				if (url !== undefined && url.length > 0) {
					const detail = stringAt(image, "detail") ?? stringAt(part, "detail");
					builder.hasMedia = true;
					builder.contentItems.push({
						type: "image_url",
						image_url: {
							url: url,
							...(detail === undefined ? {} : { detail: detail }),
						},
					});
				}
				break;
			}
			case "input_file": {
				const fileId = stringAt(part, "file_id");
				const data = stringAt(part, "file_data");
				const filename = stringAt(part, "filename");
				if (fileId !== undefined) {
					appendFile({ file_id: fileId, ...(filename === undefined ? {} : { filename: filename }) });
				} else if (data !== undefined) {
					appendFile({ file_data: data, ...(filename === undefined ? {} : { filename: filename }) });
				}
				break;
			}
			case "refusal": {
				const text = stringAt(part, "refusal", "text");
				if (text !== undefined && text.length > 0) {
					builder.refusalTexts.push(text);
				}
				break;
			}
			default: {
				const text = stringAt(part, "text");
				if (text !== undefined && text.length > 0) {
					appendText(text);
				}
			}
		}
	}
}

/**
 * 根据 responses 的 status 与工具调用情况判断 chat 的 finish_reason。
 *
 * failed 时仍然按「有工具调用就报 tool_calls」处理，因为 chat 没有与 failed 对应的结束
 * 原因，自造一个会让客户端解析失败；这是旧管线已经确定的取舍。
 * @param body - responses 响应体
 * @param hasToolCalls - 是否输出了工具调用
 */
function finishReasonOf(body: Record<string, unknown>, hasToolCalls: boolean): string {
	const status = stringAt(body, "status");
	if (status === "incomplete") {
		const reason = stringAt(recordAt(body, "incomplete_details"), "reason");
		return reason === "content_filter" ? "content_filter" : "length";
	}
	return hasToolCalls ? "tool_calls" : "stop";
}

/**
 * 把 responses 响应体翻译成 chat 响应体。
 * @param body - responses 响应体
 * @param context - 模型映射
 */
function convert(body: Record<string, unknown>, context: TranslationContext): Record<string, unknown> {
	const builder: ChatMessageBuilder = {
		contentItems: [],
		textParts: [],
		thinkingTexts: [],
		refusalTexts: [],
		toolCalls: [],
		hasMedia: false,
	};
	for (const item of asRecordArray(body["output"])) {
		switch (stringAt(item, "type")) {
			case "message": {
				appendOutputContent(item["content"], builder);
				break;
			}
			case "function_call": {
				const name = stringAt(item, "name");
				if (name !== undefined && name.length > 0) {
					builder.toolCalls.push({
						id: stringAt(item, "call_id", "id") ?? generateId("call"),
						type: "function",
						function: { name: name, arguments: stringifyArguments(item["arguments"]) },
					});
				}
				break;
			}
			case "reasoning": {
				const text = reasoningItemText(item);
				if (text.length > 0) {
					builder.thinkingTexts.push(text);
				}
				break;
			}
			default:
				break;
		}
	}
	const thinking = builder.thinkingTexts.join("\n");
	const refusal = builder.refusalTexts.join("");
	const text = builder.textParts.join("");
	const content = builder.hasMedia ? builder.contentItems : text.length === 0 ? null : text;
	return {
		id: stringAt(body, "id") ?? generateId("resp"),
		object: "chat.completion",
		created: numberAt(body, "created_at") ?? nowSeconds(),
		model: context.model,
		choices: [
			{
				index: 0,
				message: {
					role: "assistant",
					content: content,
					...(thinking.length === 0 ? {} : { reasoning_content: thinking }),
					...(refusal.length === 0 ? {} : { refusal: refusal }),
					...(builder.toolCalls.length === 0 ? {} : { tool_calls: builder.toolCalls }),
				},
				finish_reason: finishReasonOf(body, builder.toolCalls.length > 0),
			},
		],
		usage: chatUsageFromResponsesUsage(recordAt(body, "usage")),
	};
}

/**
 * responses 响应体 → chat 响应体。
 * @param body - responses 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body: Record<string, unknown>, context: TranslationContext) => {
	if (isErrorBody(body)) {
		return convertError(body);
	}
	return convert(body, context);
};
