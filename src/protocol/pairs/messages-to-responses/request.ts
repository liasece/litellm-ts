/**
 * messages → responses 的请求翻译。
 *
 * 两侧都把「系统提示」与「对话」分开放，但形状差得很远。Messages 每条消息的 content
 * 是块数组，同一轮的工具调用、工具结果、思考、图片都留在各自的块里；Responses 的
 * input 是扁平项数组，一次工具往返被拆成 `function_call` 和 `function_call_output`
 * 两条独立项，思考块变成 `reasoning` 项，正文变成 `message` 项。所以这里做的是
 * 「块 → 项」的直接映射，而不是保留某层镜像：连续的文本块合并成一条 assistant
 * message 项，被非文本块隔开的文本各自成项，因为它们之间原来就有块边界。
 *
 * 工具结果需要先找到对应的函数调用。Messages 用 `tool_use_id` 指回前文的 `tool_use`，
 * 而 Responses 会拒绝没有前置 `function_call` 的 `function_call_output`，所以找不到
 * 对应调用时把结果降级成普通用户消息；同一条用户消息里既有工具结果又有正文时，工具
 * 结果先落成项，正文再单独成一条消息，顺序与旧管线一致。
 *
 * 三处字段只能单向表达：Messages 的 `thinking.budget_tokens` 没有 Responses 对应项，
 * 只能按档位折算成 `reasoning.effort`；`output_config.format` 没有 schema 名称，而
 * Responses 的 `text.format.name` 必填，缺省补一个稳定名称，`strict` 缺省时按 schema
 * 形态决定（否则上游会按严格模式校验并 400）；`metadata.user_id` 往往是上百字符的
 * JSON，Responses 的 `user` 上限 64 字符，只能按码位截断。这些取舍都照抄旧管线，
 * 本次重构只改实现形态。
 *
 * 请求里没有用量和结束原因，这两项在响应与流式翻译里处理。
 */

import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import {
	OPENAI_MAX_PROMPT_CACHE_KEY_LENGTH,
	isStrictJsonSchemaCompatible,
	stringifyArguments,
	truncateOpenAIUser,
} from "../../shared/json";
import type { RequestTranslator } from "../../types";
import { stripAnthropicBillingHeaderFromMessagesBody } from "../../shared/anthropicBillingHeader";
import { budgetToEffort } from "../../shared/effort";

/** Responses 的 `text.format.name` 必填，Anthropic 没有对应字段，缺省补一个稳定名称。 */
const DEFAULT_FORMAT_NAME = "structured_output";

/**
 * 判断内容块是否带解码阶段认得的 cache_control。
 *
 * 只带缓存标记的空文本块在 Messages 侧仍是一个内容块，落到 Responses 里会变成空
 * 正文项，所以这里要和「完全空的块」区分开。
 * @param block - 内容块
 */
function hasCacheControl(block: Record<string, unknown>): boolean {
	const cacheControl = asRecord(block["cache_control"]);
	return cacheControl !== undefined && stringAt(cacheControl, "type") !== undefined;
}

/**
 * 把 Messages 内容块读成文本。
 *
 * 返回 undefined 表示这个块不是文本块；返回空字符串表示它是带 cache_control 的空
 * 文本块（解码阶段会保留）。非文本块留给 {@link mediaEntryOf} 处理。
 * @param value - 内容块或裸字符串
 */
function textOfBlock(value: unknown): string | undefined {
	if (typeof value === "string") {
		return value.length > 0 ? value : undefined;
	}
	const block = asRecord(value);
	if (block === undefined) {
		return undefined;
	}
	const type = stringAt(block, "type") ?? "text";
	switch (type) {
		case "text": {
			const text = stringAt(block, "text") ?? "";
			if (text.length > 0) {
				return text;
			}
			return hasCacheControl(block) ? "" : undefined;
		}
		case "image":
		case "document":
		case "tool_use":
		case "tool_result":
		case "thinking":
		case "redacted_thinking":
			return undefined;
		default: {
			const fallback = stringAt(block, "text");
			return fallback !== undefined && fallback.length > 0 ? fallback : undefined;
		}
	}
}

/**
 * 把 Messages 的图片/文档块直接落成 Responses 的内容项。
 *
 * 文档在这里分三种去向：带 file_id 的转 `input_file`，纯文本的转 `input_text` 或
 * `output_text`，有 URL 的塞进 `file_data`；Messages 的文档标题对应 Responses 的
 * filename。图片块里的 detail 在 Messages 侧不存在，所以不写。
 * @param block - 内容块
 * @param role - 所在消息的角色，决定正文项的 output_text / input_text
 */
function mediaEntryOf(block: Record<string, unknown>, role: "user" | "assistant"): Record<string, unknown> | undefined {
	const type = stringAt(block, "type");
	const textType = role === "assistant" ? "output_text" : "input_text";
	if (type === "image") {
		const source = recordAt(block, "source") ?? {};
		const sourceType = stringAt(source, "type");
		if (sourceType === "base64") {
			const mediaType = stringAt(source, "media_type") ?? "image/png";
			const data = stringAt(source, "data") ?? "";
			return { type: "input_image", image_url: `data:${mediaType};base64,${data}` };
		}
		if (sourceType === "url") {
			const url = stringAt(source, "url");
			return url === undefined ? undefined : { type: "input_image", image_url: url };
		}
		if (sourceType === "file") {
			const fileId = stringAt(source, "file_id");
			return fileId === undefined ? undefined : { type: "input_file", file_id: fileId };
		}
		return undefined;
	}
	if (type === "document") {
		const source = recordAt(block, "source") ?? {};
		const sourceType = stringAt(source, "type");
		const title = stringAt(block, "title");
		const filename = title === undefined ? {} : { filename: title };
		if (sourceType === "base64") {
			const mediaType = stringAt(source, "media_type") ?? "application/pdf";
			const data = stringAt(source, "data") ?? "";
			return { type: "input_file", file_data: `data:${mediaType};base64,${data}`, ...filename };
		}
		if (sourceType === "text") {
			return { type: textType, text: stringAt(source, "data") ?? "" };
		}
		if (sourceType === "url") {
			const url = stringAt(source, "url");
			return url === undefined ? undefined : { type: "input_file", file_data: url, ...filename };
		}
		return undefined;
	}
	return undefined;
}

/**
 * 把一段 Messages 内容读成 Responses 内容项数组。
 *
 * 只保留能跨协议表达的正文与图片/文档；思考块、工具调用在调用方单独成项。
 * @param value - content 字段
 * @param role - 所在消息的角色
 */
function contentEntriesOf(value: unknown, role: "user" | "assistant"): Record<string, unknown>[] {
	const entries: Record<string, unknown>[] = [];
	const textType = role === "assistant" ? "output_text" : "input_text";
	if (typeof value === "string") {
		if (value.length > 0) {
			entries.push({ type: textType, text: value });
		}
		return entries;
	}
	if (!Array.isArray(value)) {
		return entries;
	}
	for (const raw of value) {
		const block = asRecord(raw);
		if (block === undefined) {
			const text = textOfBlock(raw);
			if (text !== undefined) {
				entries.push({ type: textType, text: text });
			}
			continue;
		}
		const text = textOfBlock(block);
		if (text !== undefined) {
			entries.push({ type: textType, text: text });
			continue;
		}
		const media = mediaEntryOf(block, role);
		if (media !== undefined) {
			entries.push(media);
		}
	}
	return entries;
}

/**
 * 把一段 Messages 内容里的文本块拼起来。
 *
 * 用于工具结果的纯文本塌缩：Responses 的 `function_call_output.output` 在只有一段
 * 正文时可以只写字符串。
 * @param value - content 字段
 */
function textOfContent(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (!Array.isArray(value)) {
		return "";
	}
	let text = "";
	for (const raw of value) {
		const block = asRecord(raw);
		if (block === undefined) {
			if (typeof raw === "string") {
				text += raw;
			}
			continue;
		}
		const piece = textOfBlock(block);
		if (piece !== undefined) {
			text += piece;
		}
	}
	return text;
}

/**
 * 判断一个 Messages 内容块解码后是否还留下块。
 *
 * 工具结果的 content 在解码阶段解不出任何块时会补一条空文本块占位，所以「完全解不出
 * 块」和「解出了块但都转不成 Responses 项」必须分开处理。
 * @param block - 内容块
 */
function blockDecodesToPart(block: Record<string, unknown>): boolean {
	const type = stringAt(block, "type") ?? "text";
	switch (type) {
		case "text":
			return (stringAt(block, "text") ?? "").length > 0 || hasCacheControl(block);
		case "image": {
			const source = recordAt(block, "source") ?? {};
			const sourceType = stringAt(source, "type");
			if (sourceType === "base64") {
				return true;
			}
			if (sourceType === "url") {
				return stringAt(source, "url") !== undefined;
			}
			if (sourceType === "file") {
				return stringAt(source, "file_id") !== undefined;
			}
			return false;
		}
		case "document": {
			const source = recordAt(block, "source") ?? {};
			const sourceType = stringAt(source, "type");
			if (sourceType === "base64" || sourceType === "text") {
				return true;
			}
			if (sourceType === "url") {
				return stringAt(source, "url") !== undefined;
			}
			return false;
		}
		case "tool_use":
		case "tool_result":
		case "thinking":
		case "redacted_thinking":
			return true;
		default: {
			const text = stringAt(block, "text");
			return text !== undefined && text.length > 0;
		}
	}
}

/**
 * 判断一段 Messages 内容解码后是否一块都不剩。
 * @param value - content 字段
 */
function decodesNothing(value: unknown): boolean {
	if (typeof value === "string") {
		return value.length === 0;
	}
	if (!Array.isArray(value)) {
		return true;
	}
	for (const raw of value) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				return false;
			}
			continue;
		}
		const block = asRecord(raw);
		if (block !== undefined && blockDecodesToPart(block)) {
			return false;
		}
	}
	return true;
}

/**
 * 追加一条工具结果。
 *
 * 找到前置调用时写成 `function_call_output`；纯正文结果塌缩成字符串。找不到前置
 * 调用时降级成用户消息，因为 Responses 会拒绝落单的 `function_call_output`。
 * @param block - tool_result 块
 * @param input - 输出项数组
 * @param seenCallIds - 已出现过的工具调用 ID
 */
function appendToolOutput(block: Record<string, unknown>, input: Record<string, unknown>[], seenCallIds: ReadonlySet<string>): void {
	const toolCallId = stringAt(block, "tool_use_id") ?? "";
	const rawContent = block["content"];
	const entries = decodesNothing(rawContent) ? [{ type: "input_text", text: "" }] : contentEntriesOf(rawContent, "user");
	const text = textOfContent(rawContent);
	const output = entries.length === 0 || (entries.length === 1 && entries[0]?.["type"] === "input_text") ? text : entries;
	if (seenCallIds.has(toolCallId)) {
		input.push({ type: "function_call_output", call_id: toolCallId, output: output });
		return;
	}
	input.push({ type: "message", role: "user", content: entries });
}

/**
 * 追加一条 assistant 消息的内容项。
 *
 * 相邻文本块按 Messages 的块边界合并：中间夹着任何真实块（含被丢弃的思考块）都会
 * 切断合并，因为那本来就是两条独立的内容项。redacted thinking 在 Responses 里没有
 * 对应项，直接丢弃；思考块的对称项是带 summary 的 `reasoning`。
 * @param content - content 字段
 * @param input - 输出项数组
 * @param seenCallIds - 已出现过的工具调用 ID
 */
function appendAssistantContent(content: unknown, input: Record<string, unknown>[], seenCallIds: Set<string>): void {
	let pendingText: string | undefined;
	const flushText = (): void => {
		if (pendingText === undefined || pendingText.length === 0) {
			pendingText = undefined;
			return;
		}
		input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: pendingText }] });
		pendingText = undefined;
	};
	const items: unknown[] = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
	for (const raw of items) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				pendingText = (pendingText ?? "") + raw;
			}
			continue;
		}
		const block = asRecord(raw);
		if (block === undefined) {
			continue;
		}
		const type = stringAt(block, "type") ?? "text";
		switch (type) {
			case "thinking": {
				flushText();
				const text = stringAt(block, "thinking") ?? "";
				const signature = stringAt(block, "signature");
				input.push({
					type: "reasoning",
					summary: text.length === 0 ? [] : [{ type: "summary_text", text: text }],
					...(signature === undefined ? {} : { encrypted_content: signature }),
				});
				break;
			}
			case "redacted_thinking": {
				flushText();
				break;
			}
			case "tool_use": {
				flushText();
				const id = stringAt(block, "id") ?? generateId("toolu");
				seenCallIds.add(id);
				input.push({
					type: "function_call",
					call_id: id,
					name: stringAt(block, "name") ?? "",
					arguments: stringifyArguments(block["input"]),
				});
				break;
			}
			case "tool_result": {
				// assistant 消息里的工具结果不会被任何一侧接受，旧管线也是丢弃并切断文本合并。
				flushText();
				break;
			}
			case "image":
			case "document": {
				const media = mediaEntryOf(block, "assistant");
				if (media === undefined) {
					break;
				}
				flushText();
				input.push({ type: "message", role: "assistant", content: [media] });
				break;
			}
			case "text": {
				const text = textOfBlock(block);
				if (text !== undefined) {
					pendingText = (pendingText ?? "") + text;
				}
				break;
			}
			default: {
				const text = textOfBlock(block);
				if (text !== undefined) {
					pendingText = (pendingText ?? "") + text;
				}
				break;
			}
		}
	}
	flushText();
}

/**
 * 追加一条 user 消息的内容项。
 *
 * 同一条消息里的工具结果先落成独立项，剩下的正文再合并成一条用户消息；这是
 * Responses 要求的顺序，正文不能把工具结果包在中间。
 * @param content - content 字段
 * @param input - 输出项数组
 * @param seenCallIds - 已出现过的工具调用 ID
 */
function appendUserContent(content: unknown, input: Record<string, unknown>[], seenCallIds: ReadonlySet<string>): void {
	const items: unknown[] = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
	for (const raw of items) {
		const block = asRecord(raw);
		if (block === undefined) {
			continue;
		}
		if (stringAt(block, "type") === "tool_result") {
			appendToolOutput(block, input, seenCallIds);
		}
	}
	const entries: Record<string, unknown>[] = [];
	if (typeof content === "string") {
		if (content.length > 0) {
			entries.push({ type: "input_text", text: content });
		}
	} else {
		for (const raw of items) {
			const block = asRecord(raw);
			if (block === undefined) {
				const text = textOfBlock(raw);
				if (text !== undefined) {
					entries.push({ type: "input_text", text: text });
				}
				continue;
			}
			if (stringAt(block, "type") === "tool_result") {
				continue;
			}
			const text = textOfBlock(block);
			if (text !== undefined) {
				entries.push({ type: "input_text", text: text });
				continue;
			}
			const media = mediaEntryOf(block, "user");
			if (media !== undefined) {
				entries.push(media);
			}
		}
	}
	if (entries.length > 0) {
		input.push({ type: "message", role: "user", content: entries });
	}
}

/**
 * 把 Messages 消息数组转成 Responses 的 input 项数组。
 * @param messages - messages 字段
 */
function responsesInputOf(messages: unknown): Record<string, unknown>[] {
	const input: Record<string, unknown>[] = [];
	const seenCallIds = new Set<string>();
	for (const message of asRecordArray(messages)) {
		const role = stringAt(message, "role");
		if (role === "assistant") {
			appendAssistantContent(message["content"], input, seenCallIds);
			continue;
		}
		if (role === "tool") {
			for (const raw of Array.isArray(message["content"]) ? message["content"] : []) {
				const block = asRecord(raw);
				if (block !== undefined && stringAt(block, "type") === "tool_result") {
					appendToolOutput(block, input, seenCallIds);
				}
			}
			continue;
		}
		appendUserContent(message["content"], input, seenCallIds);
	}
	return input;
}

/**
 * 读取系统提示里的正文。
 *
 * Messages 的 system 可以是字符串或块数组；只有文本能进 Responses 的 instructions，
 * 图片与文档没有对应的顶层位置，旧管线同样只取文本。
 * @param value - system 字段
 */
function systemTextsOf(value: unknown): string[] {
	const texts: string[] = [];
	if (typeof value === "string") {
		if (value.length > 0) {
			texts.push(value);
		}
		return texts;
	}
	if (!Array.isArray(value)) {
		return texts;
	}
	for (const raw of value) {
		const text = textOfBlock(raw);
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	return texts;
}

/**
 * 把 Messages 工具定义转成 Responses 工具定义。
 * @param value - tools 字段
 */
function responsesToolsOf(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		const name = stringAt(raw, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const description = stringAt(raw, "description");
		const parameters = recordAt(raw, "input_schema", "parameters");
		const strict = booleanAt(raw, "strict");
		tools.push({
			type: "function",
			name: name,
			...(description === undefined ? {} : { description: description }),
			parameters: parameters ?? { type: "object", properties: {} },
			...(strict === undefined ? {} : { strict: strict }),
		});
	}
	return tools;
}

/**
 * 把 Messages 工具选择转成 Responses 工具选择。
 *
 * Anthropic 的 `any` 与 `required` 都表示「必须调用工具」，落到 Responses 的
 * `required`；`allowed_tools` 是 Anthropic 的扩展，Responses 有同名结构可用，但只有
 * 名单非空才写，否则退化成模式字符串。
 * @param value - tool_choice 字段
 */
function responsesToolChoiceOf(value: unknown): unknown {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	// Anthropic 的 disable_parallel_tool_use 在 Responses 侧没有对应开关，旧管线直接丢弃。
	switch (stringAt(record, "type")) {
		case "auto":
			return "auto";
		case "none":
			return "none";
		case "any":
		case "required":
			return "required";
		case "tool": {
			const name = stringAt(record, "name");
			return name === undefined ? "required" : { type: "function", name: name };
		}
		case "allowed_tools": {
			const names: string[] = [];
			for (const tool of asRecordArray(record["tools"])) {
				const name = stringAt(tool, "name");
				if (name !== undefined) {
					names.push(name);
				}
			}
			const mode = stringAt(record, "mode");
			const resolved = mode === "required" || mode === "any" ? "required" : "auto";
			if (names.length === 0) {
				return resolved;
			}
			return {
				type: "allowed_tools",
				allowed_tools: { mode: resolved, tools: names.map((name) => ({ type: "function", name: name })) },
			};
		}
		default:
			return undefined;
	}
}

/**
 * 把 Messages 的思考配置转成 Responses 的 reasoning 配置。
 *
 * Anthropic 的 thinking.type 只有开和关，没有档位；预算或 output_config.effort 才
 * 能带出可调档位，所以 type 单独出现时不写 reasoning。type=disabled 在 Responses
 * 侧没有对称字段，旧管线同样忽略。
 * @param body - Messages 请求体
 */
function responsesReasoningOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
	const thinking = recordAt(body, "thinking");
	const budget = numberAt(thinking, "budget_tokens");
	const rawEffort = stringAt(recordAt(body, "output_config"), "effort");
	const effort = rawEffort === undefined ? undefined : rawEffort.toLowerCase();
	const resolved = effort ?? (budget === undefined ? undefined : budgetToEffort(budget));
	return resolved === undefined ? undefined : { effort: resolved };
}

/**
 * 把 Messages 的结构化输出配置转成 Responses 的 text.format。
 *
 * Responses 要求 name 必填而 Anthropic 没有这个字段，所以缺省补一个稳定名称；strict
 * 缺省时按 schema 形态判定，避免上游按严格模式校验一个不满足形态的 schema 而 400。
 * @param value - output_config.format 字段
 */
function responsesFormatOf(value: unknown): Record<string, unknown> | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	const type = stringAt(record, "type");
	if (type === "json_object") {
		return { type: "json_object" };
	}
	if (type !== "json_schema") {
		return undefined;
	}
	const schema = record["schema"];
	const explicitStrict = booleanAt(record, "strict");
	const strict = explicitStrict ?? (schema === undefined ? undefined : isStrictJsonSchemaCompatible(schema));
	return {
		type: "json_schema",
		name: DEFAULT_FORMAT_NAME,
		...(schema === undefined ? {} : { schema: schema }),
		...(strict === undefined ? {} : { strict: strict }),
	};
}

/**
 * 从 metadata.user_id 里取 Claude Code 的会话标识。
 *
 * Claude Code 把 device_id / account_uuid / session_id 打包成 JSON 放进 user_id；
 * 只有 session_id 标识一次会话，拿它做上游缓存键才能让同一用户的并行会话各用各的
 * 缓存槽。
 * @param userId - metadata.user_id 原文
 */
function claudeSessionIdOf(userId: string | undefined): string | undefined {
	if (userId === undefined) {
		return undefined;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(userId);
	} catch {
		return undefined;
	}
	const sessionId = stringAt(asRecord(parsed), "session_id");
	if (sessionId === undefined || sessionId.length === 0) {
		return undefined;
	}
	return sessionId.slice(0, OPENAI_MAX_PROMPT_CACHE_KEY_LENGTH);
}

/**
 * 把 Messages 请求体翻译成 Responses 请求体。
 * @param inputBody - Messages 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (inputBody, context) => {
	// Responses 出口必然不是 Anthropic 官方；计费头会在下面被拼进 instructions，提前整块删掉。
	const body = stripAnthropicBillingHeaderFromMessagesBody(inputBody);
	const metadata = recordAt(body, "metadata");
	const output: Record<string, unknown> = { model: context.upstreamModel };
	const systemTexts = systemTextsOf(body["system"]);
	if (systemTexts.length > 0) {
		output["instructions"] = systemTexts.join("\n\n");
	}
	const input = responsesInputOf(body["messages"]);
	output["input"] = input.length > 0 ? input : [{ type: "message", role: "user", content: [{ type: "input_text", text: "" }] }];
	const tools = responsesToolsOf(body["tools"]);
	if (tools.length > 0) {
		output["tools"] = tools;
	}
	const toolChoice = responsesToolChoiceOf(body["tool_choice"]);
	if (toolChoice !== undefined) {
		output["tool_choice"] = toolChoice;
	}
	const maxTokens = numberAt(body, "max_tokens");
	if (maxTokens !== undefined) {
		output["max_output_tokens"] = maxTokens;
	}
	const temperature = numberAt(body, "temperature");
	if (temperature !== undefined) {
		output["temperature"] = temperature;
	}
	const topP = numberAt(body, "top_p");
	if (topP !== undefined) {
		output["top_p"] = topP;
	}
	output["stream"] = booleanAt(body, "stream") === true;
	if (metadata !== undefined) {
		output["metadata"] = metadata;
	}
	const reasoning = responsesReasoningOf(body);
	if (reasoning !== undefined) {
		output["reasoning"] = reasoning;
	}
	const format = responsesFormatOf(recordAt(body, "output_config")?.["format"]);
	if (format !== undefined) {
		output["text"] = { format: format };
	}
	const userId = stringAt(metadata, "user_id");
	const sessionId = stringAt(body, "prompt_cache_key") ?? claudeSessionIdOf(userId);
	if (sessionId !== undefined) {
		output["prompt_cache_key"] = sessionId;
	}
	const serviceTier = stringAt(body, "service_tier");
	if (serviceTier !== undefined) {
		output["service_tier"] = serviceTier;
	}
	if (userId !== undefined) {
		output["user"] = truncateOpenAIUser(userId);
	}
	return output;
};
