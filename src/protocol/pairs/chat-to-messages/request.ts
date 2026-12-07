/**
 * chat → messages 请求翻译。
 *
 * 两种协议的消息骨架不同：chat 把 system 提示放在消息列表里（role 为 system/developer），
 * 内容可以是字符串，也可以是 text/image_url/file 片段数组；messages 把系统提示提到顶层
 * system，消息内容一律是内容块数组，角色只有 user/assistant。因此这里按消息顺序遍历 chat
 * 消息时，system 片段被横向收集到顶层，其余消息按角色直接落成内容块。
 *
 * 工具调用两侧形状也不一样：chat 用 tool_calls[].function.{name,arguments} 加独立的 tool
 * 角色消息携带结果，messages 用 tool_use/tool_result 内容块，且要求 tool_result 必须能对上
 * 一条历史 tool_use。因此要先扫全量助手消息收集已出现的调用 ID，再逐条判断工具结果能否配对；
 * 对不上的结果没有合法表达方式，退化成普通用户文本，这是上游校验约束决定的取舍。
 *
 * 思考内容在 chat 侧是消息级的 reasoning_content/thinking_blocks，在 messages 侧是 assistant
 * 消息里的 thinking 块，并且 Anthropic 只接受带签名的思考块。chat 来源没有签名，所以这里
 * 保留思考文本、不补签名，交由上游 Provider 边界决定是否剔除。
 *
 * 用量与结束原因不经过请求方向，这里不涉及；请求方向需要对齐的是 max_tokens 的默认值
 * （Anthropic 必填）与 thinking 预算：chat 的 reasoning_effort 先换算成 Anthropic 的
 * budget_tokens，并保证预算与 max_tokens 之间留出至少 1024 token 的正文空间，否则上游会
 * 直接拒绝请求。
 */

import type { RequestTranslator } from "../../types";
import { arrayAt, asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, sanitizeToolId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import { splitThoughtSignature } from "../../shared/thoughtSignature";

/** Anthropic 要求 max_tokens 必填；调用方没给时使用这个默认值。 */
const DEFAULT_MAX_TOKENS = 32000;

/** 思考预算的下限，Anthropic 不接受更小的预算。 */
const MIN_THINKING_BUDGET = 1024;

/**
 * 读取 Anthropic 形状的 cache_control；type 缺失时视为没有标记。
 * @param record - 含 cache_control 的对象
 */
function readCacheControl(record: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const raw = asRecord(record?.["cache_control"]);
	if (raw === undefined) {
		return undefined;
	}
	const type = stringAt(raw, "type");
	if (type === undefined) {
		return undefined;
	}
	const ttl = stringAt(raw, "ttl");
	return ttl === undefined ? { type: type } : { type: type, ttl: ttl };
}

/**
 * 构造 messages 文本块。
 * @param text - 文本
 * @param cacheControl - 提示缓存标记
 */
function textBlock(text: string, cacheControl: Record<string, unknown> | undefined): Record<string, unknown> {
	return {
		type: "text",
		text: text,
		...(cacheControl === undefined ? {} : { cache_control: cacheControl }),
	};
}

/**
 * 把 chat 的 image_url/image 片段转成 messages 图片块。
 *
 * data URL 拆成 Anthropic 的 base64 source，其余地址原样放进 url source；detail 在
 * Messages 协议里没有对应字段，直接丢弃。
 * @param item - chat 内容片段
 */
function imageBlock(item: Record<string, unknown>): Record<string, unknown> | undefined {
	const imageUrl = item["image_url"];
	const imageRecord = asRecord(imageUrl);
	const url = typeof imageUrl === "string" ? imageUrl : (stringAt(imageRecord, "url") ?? stringAt(item, "url"));
	if (url === undefined || url.length === 0) {
		return undefined;
	}
	const cacheControl = readCacheControl(item);
	const cache = cacheControl === undefined ? {} : { cache_control: cacheControl };
	const comma = url.indexOf(",");
	const prefix = url.slice(0, comma);
	if (url.startsWith("data:") && prefix.endsWith(";base64")) {
		const mediaType = url.slice(5, prefix.length - 7) || "image/png";
		return {
			type: "image",
			source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) },
			...cache,
		};
	}
	if (url.startsWith("data:")) {
		const mediaType = url.slice(5, comma).split(";")[0] || "image/png";
		return {
			type: "image",
			source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) },
			...cache,
		};
	}
	return { type: "image", source: { type: "url", url: url }, ...cache };
}

/**
 * 把 chat 的 file 片段转成 messages 文档块。
 *
 * 内联文件（file_data/data）按 data URL 拆成 base64 source 或 url source，已上传文件
 * （file_id）走 file source；文件名在两个分支都映射为 title。
 * @param item - chat 内容片段
 */
function fileBlock(item: Record<string, unknown>): Record<string, unknown> | undefined {
	const file = recordAt(item, "file") ?? item;
	const data = stringAt(file, "file_data", "data");
	const fileId = stringAt(file, "file_id");
	const title = stringAt(file, "filename", "name");
	const titleField = title === undefined ? {} : { title: title };
	if (data !== undefined) {
		if (!data.startsWith("data:")) {
			return { type: "document", source: { type: "url", url: data }, ...titleField };
		}
		const comma = data.indexOf(",");
		const header = data.slice(5, comma);
		const mediaType = header.endsWith(";base64") ? header.slice(0, -7) : (header.split(";")[0] ?? "application/pdf");
		return {
			type: "document",
			source: { type: "base64", media_type: mediaType, data: data.slice(comma + 1) },
			...titleField,
		};
	}
	if (fileId !== undefined) {
		return { type: "document", source: { type: "file", file_id: fileId }, ...titleField };
	}
	return undefined;
}

/**
 * 取出 chat 助手消息里的思考文本。
 *
 * reasoning_content/reasoning/thinking 是同一份内容的三个常见字段名，reasoning_details
 * 则是分片数组；两者同时出现时前者优先，和客户端回放历史时的习惯一致。
 * @param message - chat 助手消息
 */
function reasoningText(message: Record<string, unknown>): string {
	const direct = stringAt(message, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		return direct;
	}
	const details = arrayAt(message, "reasoning_details");
	if (details === undefined) {
		return "";
	}
	const texts: string[] = [];
	for (const item of details) {
		const text = stringAt(asRecord(item), "text", "content");
		if (text) {
			texts.push(text);
		}
	}
	return texts.join("");
}

/**
 * 生成 assistant 消息开头的 thinking 块。
 *
 * chat 的 thinking_blocks 是结构化历史，可能和 reasoning_content 重复，重复项不再回放，
 * 避免上游把同一段思考算两次。
 * @param message - chat 助手消息
 */
function thinkingBlocks(message: Record<string, unknown>): Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [];
	const seen = new Set<string>();
	const reasoning = reasoningText(message);
	if (reasoning.length > 0) {
		seen.add(reasoning);
		blocks.push({ type: "thinking", thinking: reasoning });
	}
	for (const block of asRecordArray(message["thinking_blocks"])) {
		const text = stringAt(block, "thinking", "text");
		if (text !== undefined && text.length > 0 && !seen.has(text)) {
			seen.add(text);
			blocks.push({ type: "thinking", thinking: text });
		}
	}
	return blocks;
}

/**
 * 把 chat 内容翻译成 messages 内容块，按出现顺序追加到 blocks。
 *
 * 相邻文本会合并成一个文本块：合并时缓存标记取靠前的那个，这样消息级 cache_control
 * 只在文本块自己没有标记时才补上。图片和文件片段在解码阶段可能被丢掉（缺 url/data），
 * 丢掉时不能打断文本合并。
 * @param blocks - 输出内容块
 * @param content - chat 消息 content 字段
 * @param messageCache - 消息级 cache_control
 */
function appendContentBlocks(blocks: Record<string, unknown>[], content: unknown, messageCache: Record<string, unknown> | undefined): void {
	let pendingText = "";
	let pendingCache: Record<string, unknown> | undefined;
	let pending = false;
	const flush = (): void => {
		if (!pending) {
			return;
		}
		blocks.push(textBlock(pendingText, pendingCache ?? messageCache));
		pendingText = "";
		pendingCache = undefined;
		pending = false;
	};
	const appendText = (text: string, cacheControl: Record<string, unknown> | undefined): void => {
		if (pending) {
			pendingText += text;
			pendingCache = pendingCache ?? cacheControl;
			return;
		}
		if (text.length === 0) {
			return;
		}
		pendingText = text;
		pendingCache = cacheControl;
		pending = true;
	};
	if (typeof content === "string") {
		appendText(content, undefined);
		flush();
		return;
	}
	if (!Array.isArray(content)) {
		return;
	}
	for (const raw of content) {
		if (typeof raw === "string") {
			appendText(raw, undefined);
			continue;
		}
		const item = asRecord(raw);
		if (item === undefined) {
			continue;
		}
		const type = stringAt(item, "type");
		switch (type) {
			case "text":
			case "input_text":
			case "output_text": {
				const text = stringAt(item, "text");
				if (text !== undefined && text.length > 0) {
					appendText(text, readCacheControl(item));
				}
				break;
			}
			case "image_url":
			case "image": {
				const block = imageBlock(item);
				if (block !== undefined) {
					flush();
					blocks.push(block);
				}
				break;
			}
			case "file": {
				const block = fileBlock(item);
				if (block !== undefined) {
					flush();
					blocks.push(block);
				}
				break;
			}
			case "refusal": {
				const text = stringAt(item, "refusal", "text");
				if (text !== undefined && text.length > 0) {
					flush();
					blocks.push(textBlock(text, messageCache));
				}
				break;
			}
			case "input_audio":
			case "audio":
				break;
			default: {
				const text = stringAt(item, "text");
				if (text !== undefined && text.length > 0) {
					appendText(text, undefined);
				}
			}
		}
	}
	flush();
}

/**
 * 把 chat 助手消息的工具调用翻译成 tool_use 块。
 *
 * 调用 ID 末尾可能带着 Gemini thoughtSignature，回放前先剥掉；Anthropic 的 ID 只接受
 * 字母数字和 _-，所以统一过一遍字符集归一化。
 * @param blocks - 输出内容块
 * @param value - chat 消息的 tool_calls 字段
 */
function appendToolCallBlocks(blocks: Record<string, unknown>[], value: unknown): void {
	for (const raw of asRecordArray(value)) {
		const fn = recordAt(raw, "function");
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const id = splitThoughtSignature(stringAt(raw, "id") ?? generateId("call")).id;
		blocks.push({
			type: "tool_use",
			id: sanitizeToolId(id),
			name: name,
			input: parseArgumentsObject(stringifyArguments(fn?.["arguments"])),
		});
	}
}

/**
 * 收集所有助手消息里出现过的工具调用 ID。
 *
 * tool_result 必须对上一条历史 tool_use，而客户端可能把工具结果放在任意位置，所以先扫
 * 全量助手消息；调用 ID 同样要先剥掉 thoughtSignature 后缀才能和结果对上。
 * @param messages - chat 消息列表
 */
function collectToolCallIds(messages: readonly Record<string, unknown>[]): Set<string> {
	const ids = new Set<string>();
	for (const message of messages) {
		if ((stringAt(message, "role") ?? "user") !== "assistant") {
			continue;
		}
		for (const raw of asRecordArray(message["tool_calls"])) {
			const fn = recordAt(raw, "function");
			const name = stringAt(fn, "name");
			if (name === undefined || name.length === 0) {
				continue;
			}
			ids.add(splitThoughtSignature(stringAt(raw, "id") ?? generateId("call")).id);
		}
	}
	return ids;
}

/**
 * 把一条 chat 工具消息翻译成 tool_result 块，返回空数组表示没有可输出的内容。
 *
 * 能对上历史 tool_use 的结果走 tool_result 块，纯文本直接塞字符串，带图片/文件时用
 * 嵌套内容块；对不上时 Anthropic 会拒绝请求，所以退回普通文本或媒体块。
 * @param message - chat 工具消息
 * @param seenToolIds - 历史工具调用 ID
 * @param emittedToolResults - 已输出的工具结果 ID
 * @param messageCache - 消息级 cache_control
 */
function toolResultBlocks(
	message: Record<string, unknown>,
	seenToolIds: ReadonlySet<string>,
	emittedToolResults: Set<string>,
	messageCache: Record<string, unknown> | undefined,
): Record<string, unknown>[] {
	const toolCallId = splitThoughtSignature(stringAt(message, "tool_call_id") ?? "").id;
	if (emittedToolResults.has(toolCallId)) {
		return [];
	}
	const content = message["content"];
	let textOnly = true;
	let text = "";
	let sawPart = false;
	const nested: Record<string, unknown>[] = [];
	const appendText = (value: string): void => {
		if (value.length === 0) {
			return;
		}
		sawPart = true;
		text += value;
		nested.push(textBlock(value, undefined));
	};
	const appendMedia = (block: Record<string, unknown> | undefined): void => {
		if (block === undefined) {
			return;
		}
		sawPart = true;
		textOnly = false;
		nested.push(block);
	};
	if (typeof content === "string") {
		appendText(content);
	} else if (Array.isArray(content)) {
		for (const raw of content) {
			if (typeof raw === "string") {
				appendText(raw);
				continue;
			}
			const item = asRecord(raw);
			if (item === undefined) {
				continue;
			}
			switch (stringAt(item, "type")) {
				case "text":
				case "input_text":
				case "output_text": {
					const value = stringAt(item, "text");
					if (value !== undefined) {
						appendText(value);
					}
					break;
				}
				case "image_url":
				case "image":
					appendMedia(imageBlock(item));
					break;
				case "file":
					appendMedia(fileBlock(item));
					break;
				case "refusal": {
					const value = stringAt(item, "refusal", "text");
					if (value !== undefined && value.length > 0) {
						sawPart = true;
						textOnly = false;
					}
					break;
				}
				case "input_audio":
				case "audio":
					break;
				default: {
					const value = stringAt(item, "text");
					if (value !== undefined) {
						appendText(value);
					}
				}
			}
		}
	}
	if (!sawPart) {
		// 空内容也要给一个空文本，和 Anthropic 对 tool_result 内容的非空要求对齐。
		nested.push(textBlock("", undefined));
	}
	const isErrorField = booleanAt(message, "is_error");
	const isError = isErrorField === true ? { is_error: true } : {};
	const cache = messageCache === undefined ? {} : { cache_control: messageCache };
	if (!seenToolIds.has(toolCallId)) {
		return nested;
	}
	emittedToolResults.add(toolCallId);
	return [
		{
			type: "tool_result",
			tool_use_id: sanitizeToolId(toolCallId),
			content: textOnly ? text : nested,
			...isError,
			...cache,
		},
	];
}

/**
 * 把 chat 的 system/developer 消息内容并入顶层 system 块。
 *
 * Messages 的 system 只保留文本和图片；文件、拒答等片段在系统提示里没有对应位置，
 * 直接丢弃。系统提示按原顺序平铺，不像对话消息那样合并相邻文本。
 * @param systemBlocks - 输出系统块
 * @param content - chat 消息 content 字段
 */
function appendSystemBlocks(systemBlocks: Record<string, unknown>[], content: unknown): void {
	if (typeof content === "string") {
		if (content.length > 0) {
			systemBlocks.push(textBlock(content, undefined));
		}
		return;
	}
	if (!Array.isArray(content)) {
		return;
	}
	for (const raw of content) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				systemBlocks.push(textBlock(raw, undefined));
			}
			continue;
		}
		const item = asRecord(raw);
		if (item === undefined) {
			continue;
		}
		switch (stringAt(item, "type")) {
			case "text":
			case "input_text":
			case "output_text": {
				const text = stringAt(item, "text");
				if (text !== undefined && text.length > 0) {
					systemBlocks.push(textBlock(text, readCacheControl(item)));
				}
				break;
			}
			case "image_url":
			case "image": {
				const block = imageBlock(item);
				if (block !== undefined) {
					systemBlocks.push(block);
				}
				break;
			}
			case "file":
			case "refusal":
			case "input_audio":
			case "audio":
				break;
			default: {
				const text = stringAt(item, "text");
				if (text !== undefined && text.length > 0) {
					systemBlocks.push(textBlock(text, undefined));
				}
			}
		}
	}
}

/**
 * 翻译 chat 工具定义。
 * @param value - chat 请求的 tools 字段
 */
function convertTools(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		const type = stringAt(raw, "type");
		if (type !== undefined && type !== "function") {
			continue;
		}
		const fn = recordAt(raw, "function") ?? raw;
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const parameters = recordAt(fn, "parameters", "parametersJsonSchema", "input_schema");
		const description = stringAt(fn, "description");
		const strict = booleanAt(fn, "strict") ?? booleanAt(raw, "strict");
		const cacheControl = readCacheControl(raw) ?? readCacheControl(fn);
		tools.push({
			name: name,
			...(description === undefined ? {} : { description: description }),
			input_schema: parameters === undefined ? { type: "object", properties: {} } : parameters,
			...(strict === undefined ? {} : { strict: strict }),
			...(cacheControl === undefined ? {} : { cache_control: cacheControl }),
		});
	}
	return tools;
}

/**
 * 翻译 chat 工具选择。
 *
 * Messages 只有 auto/none/any/tool 四种形状，chat 的 allowed_tools 只能退化成对应的
 * 模式，工具白名单本身没有地方安放；函数名缺失的指定调用同样退化成不设置。
 * @param value - chat 请求的 tool_choice 字段
 */
function convertToolChoice(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "string") {
		switch (value) {
			case "auto":
				return { type: "auto" };
			case "none":
				return { type: "none" };
			case "required":
				return { type: "any" };
			default:
				return undefined;
		}
	}
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	switch (stringAt(record, "type")) {
		case "auto":
			return { type: "auto" };
		case "none":
			return { type: "none" };
		case "required":
		case "any":
			return { type: "any" };
		case "function":
		case "tool": {
			const name = stringAt(recordAt(record, "function"), "name") ?? stringAt(record, "name");
			return name === undefined ? undefined : { type: "tool", name: name };
		}
		case "allowed_tools": {
			const allowed = recordAt(record, "allowed_tools") ?? record;
			const mode = stringAt(allowed, "mode");
			return mode === "required" || mode === "any" ? { type: "any" } : { type: "auto" };
		}
		default:
			return undefined;
	}
}

/**
 * 归一化停止序列；空字符串不构成有效停止条件。
 * @param value - chat 请求的 stop 字段
 */
function stopSequences(value: unknown): string[] {
	if (typeof value === "string") {
		return value.length > 0 ? [value] : [];
	}
	if (!Array.isArray(value)) {
		return [];
	}
	const stops: string[] = [];
	for (const item of value) {
		if (typeof item === "string" && item.length > 0) {
			stops.push(item);
		}
	}
	return stops;
}

/**
 * 把 reasoning_effort 档位换算成 Anthropic 的思考预算。
 * @param effort - 归一化后的档位
 */
function budgetForEffort(effort: string): number | undefined {
	switch (effort) {
		case "minimal":
			return 1024;
		case "low":
			return 2048;
		case "medium":
			return 8192;
		case "high":
			return 16384;
		case "xhigh":
			return 24576;
		default:
			return undefined;
	}
}

/**
 * 从 chat 的 response_format 生成 Messages 的结构化输出系统提示。
 *
 * Messages 没有 response_format 字段，只能把「只输出 JSON」的要求写进系统提示；
 * 具体 schema 由调用方原样带过来，这里不校验也不改写。
 * @param value - chat 请求的 response_format 字段
 */
function responseFormatInstruction(value: unknown): string | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	switch (stringAt(record, "type")) {
		case "json_object":
			return "Respond only with a single valid JSON object.";
		case "json_schema": {
			const nested = recordAt(record, "json_schema") ?? record;
			const schema = nested["schema"];
			return `Respond only with valid JSON that conforms to this JSON schema:\n${schema === undefined ? "{}" : JSON.stringify(schema)}`;
		}
		default:
			return undefined;
	}
}

/**
 * 把翻译好的消息按相邻同角色合并，然后追加到 messages。
 *
 * Anthropic 对连续的同角色消息容忍度很低，合并同时保留最先出现的那条消息的
 * cache_control，避免缓存标记在合并时被覆盖掉。
 * @param messages - 输出消息列表
 * @param role - 合并后的角色
 * @param blocks - 内容块
 * @param cacheControl - 消息级 cache_control
 */
function appendMessage(
	messages: Record<string, unknown>[],
	role: "user" | "assistant",
	blocks: Record<string, unknown>[],
	cacheControl: Record<string, unknown> | undefined,
): void {
	const previous = messages.at(-1);
	const previousContent = previous?.["content"];
	if (previous !== undefined && previous["role"] === role && Array.isArray(previousContent)) {
		const merged: unknown[] = [...previousContent, ...blocks];
		previous["content"] = merged;
		return;
	}
	messages.push({
		role: role,
		content: blocks,
		...(cacheControl === undefined ? {} : { cache_control: cacheControl }),
	});
}

/**
 * 把 chat 请求体翻译成 messages 请求体。
 * @param body - chat 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const systemBlocks: Record<string, unknown>[] = [];
	const instructions = stringAt(body, "instructions");
	if (instructions !== undefined && instructions.length > 0) {
		systemBlocks.push(textBlock(instructions, undefined));
	}
	const chatMessages = asRecordArray(body["messages"]);
	const seenToolIds = collectToolCallIds(chatMessages);
	const messages: Record<string, unknown>[] = [];
	const emittedToolResults = new Set<string>();
	for (const message of chatMessages) {
		const role = stringAt(message, "role") ?? "user";
		const cacheControl = readCacheControl(message);
		if (role === "system" || role === "developer") {
			appendSystemBlocks(systemBlocks, message["content"]);
			continue;
		}
		if (role === "tool") {
			const blocks = toolResultBlocks(message, seenToolIds, emittedToolResults, cacheControl);
			if (blocks.length > 0) {
				appendMessage(messages, "user", blocks, cacheControl);
			}
			continue;
		}
		if (role !== "user" && role !== "assistant") {
			continue;
		}
		const blocks: Record<string, unknown>[] = [];
		if (role === "assistant") {
			blocks.push(...thinkingBlocks(message));
		}
		appendContentBlocks(blocks, message["content"], cacheControl);
		if (role === "assistant") {
			appendToolCallBlocks(blocks, message["tool_calls"]);
		}
		if (blocks.length === 0) {
			continue;
		}
		appendMessage(messages, role, blocks, cacheControl);
	}
	if (messages.length === 0) {
		messages.push({ role: "user", content: [textBlock("", undefined)] });
	}
	const instruction = responseFormatInstruction(body["response_format"]);
	if (instruction !== undefined) {
		systemBlocks.push(textBlock(instruction, undefined));
	}
	const maxTokens = numberAt(body, "max_tokens", "max_completion_tokens");
	const encoded: Record<string, unknown> = {
		model: context.upstreamModel,
		max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
		messages: messages,
	};
	if (systemBlocks.length > 0) {
		const first = systemBlocks[0];
		encoded["system"] =
			systemBlocks.length === 1 && first !== undefined && first["type"] === "text" && first["cache_control"] === undefined
				? first["text"]
				: systemBlocks;
	}
	const tools = convertTools(body["tools"]);
	if (tools.length > 0) {
		encoded["tools"] = tools;
	}
	const toolChoice = convertToolChoice(body["tool_choice"]);
	if (toolChoice !== undefined) {
		encoded["tool_choice"] = toolChoice;
	} else if (booleanAt(body, "parallel_tool_calls") === false && tools.length > 0) {
		// Messages 只能通过 tool_choice 关闭并行调用；没有工具时这个字段没有意义。
		encoded["tool_choice"] = { type: "auto", disable_parallel_tool_use: true };
	}
	const stops = stopSequences(body["stop"]);
	if (stops.length > 0) {
		encoded["stop_sequences"] = stops;
	}
	encoded["stream"] = booleanAt(body, "stream") === true;
	const metadata = recordAt(body, "metadata");
	const userId = stringAt(metadata, "user_id") ?? stringAt(body, "user");
	if (userId !== undefined) {
		encoded["metadata"] = { user_id: userId };
	}
	const reasoningEffort = stringAt(body, "reasoning_effort") ?? stringAt(recordAt(body, "reasoning"), "effort");
	const thinking = recordAt(body, "thinking");
	const thinkingType = stringAt(thinking, "type");
	const budgetTokens = numberAt(thinking, "budget_tokens");
	const effort = reasoningEffort === undefined ? undefined : reasoningEffort.toLowerCase();
	const hasReasoning = reasoningEffort !== undefined || thinkingType !== undefined || budgetTokens !== undefined;
	// 显式关闭优先于「打开了思考」的其它信号；两者同时出现时后写的 true 覆盖 false。
	let enabled: boolean | undefined;
	if (thinkingType === "disabled") {
		enabled = false;
	}
	if (thinkingType === "enabled" || budgetTokens !== undefined) {
		enabled = true;
	}
	const thinkingEnabled = hasReasoning && enabled !== false && (enabled === true || budgetTokens !== undefined || effort !== undefined);
	if (hasReasoning && enabled === false) {
		encoded["thinking"] = { type: "disabled" };
		if (numberAt(body, "temperature") !== undefined) {
			encoded["temperature"] = numberAt(body, "temperature");
		}
		if (numberAt(body, "top_p") !== undefined) {
			encoded["top_p"] = numberAt(body, "top_p");
		}
	} else if (thinkingEnabled) {
		const budget = budgetTokens ?? (effort === undefined ? undefined : budgetForEffort(effort)) ?? 8192;
		const effectiveMax = maxTokens ?? DEFAULT_MAX_TOKENS;
		const safeBudget = Math.min(
			Math.max(budget, MIN_THINKING_BUDGET),
			Math.max(MIN_THINKING_BUDGET, effectiveMax - MIN_THINKING_BUDGET),
		);
		encoded["thinking"] = { type: "enabled", budget_tokens: safeBudget };
		if (safeBudget + MIN_THINKING_BUDGET > effectiveMax) {
			encoded["max_tokens"] = safeBudget + MIN_THINKING_BUDGET;
		}
	} else {
		if (numberAt(body, "temperature") !== undefined) {
			encoded["temperature"] = numberAt(body, "temperature");
		}
		if (numberAt(body, "top_p") !== undefined) {
			encoded["top_p"] = numberAt(body, "top_p");
		}
	}
	if (numberAt(body, "top_k") !== undefined) {
		encoded["top_k"] = numberAt(body, "top_k");
	}
	return encoded;
};
