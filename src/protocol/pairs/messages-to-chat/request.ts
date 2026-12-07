/**
 * messages → chat 请求直转。
 *
 * 系统提示的落点不同：messages 用顶层 `system`，chat 用首条 system 消息，所以内容块要先摊平
 * 成一条消息；只有当这些块里出现媒体或提示缓存标记时才写数组，否则写成拼接后的纯字符串。
 * 纯字符串和数组在 chat 上游眼里是两种模板，能写成字符串的对话尽量保持字符串，可以少一层
 * 上游解析差异。
 *
 * 工具调用两侧的存储位置不同：messages 把调用放在 assistant 内容块 `tool_use`、结果放在
 * user 消息的 `tool_result` 块；chat 把调用拆到 assistant 的 `tool_calls`、把结果拆成独立
 * role=tool 消息。因此必须先把全部 `tool_use` 的 ID 收集出来，才能判断某个结果块有没有配对
 * 的调用；配不上的结果在 chat 里没法用 tool 角色表达，只能降级成普通用户文本，否则上游会
 * 拒绝一条没有对应调用的 tool 消息。工具选择与并行开关同理：messages 的
 * `disable_parallel_tool_use` 落到 chat 的 `parallel_tool_calls=false`，`allowed_tools` 这种
 * Anthropic 扩展在 chat 里保留成同名形状。
 *
 * 思考请求在 messages 侧由 `thinking.budget_tokens` 与 `output_config.effort` 描述，chat 只有
 * `reasoning_effort` 一个档位字段，所以预算要按档位折算；显式 effort 优先于预算，只有显式
 * `thinking.type=disabled` 才写 none。`top_k` 在 chat 侧没有对应字段，按既有约定丢弃，不另找
 * 近似字段，否则会把调用方没要求的采样行为带上上游。
 */

import type { RequestTranslator } from "../../types";
import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";

/** Anthropic 的 cache_control；chat 主要靠消息形态表达缓存点，这里只在文本块上原样搬运。 */
interface CacheControl {
	/** 缓存类型，Anthropic 目前只接受 ephemeral。 */
	readonly type: string;
	/** 可选存活时间。 */
	readonly ttl?: string;
}

/** 已经翻译好的 chat 消息，字段与 chat 请求体一一对应。 */
interface ChatMessage {
	/** 角色。 */
	role: string;
	/** content，字符串或内容片段数组。 */
	content: unknown;
	/** assistant 发起的工具调用。 */
	tool_calls?: Record<string, unknown>[];
	/** role=tool 消息回指的调用 ID。 */
	tool_call_id?: string;
	/** 思考文本；chat 上游用它回放推理历史。 */
	reasoning_content?: string;
	/** 消息级 cache_control。 */
	cache_control?: Record<string, unknown>;
}

/** 扫描一条 messages 内容后可直接落到 chat 字段的结果。 */
interface ScannedContent {
	/** 文本块拼接结果，chat content 为纯字符串时使用。 */
	readonly text: string;
	/** 是否含图片/文档块，决定 chat content 必须用数组形态。 */
	readonly hasMedia: boolean;
	/** 是否有文本块带 cache_control，同样要求数组形态。 */
	readonly hasCachedText: boolean;
	/** 数组形态下要写入的 chat 内容片段。 */
	readonly items: Record<string, unknown>[];
	/** 解出的内容片段总数；零片段的整条消息不需要发给上游。 */
	readonly parts: number;
	/** 其中会留在正文里的片段数（不含工具结果与思考）；user 消息靠它判断是否还要写正文。 */
	readonly contentParts: number;
}

/**
 * 读取 cache_control；chat 侧没有等价字段，只用于决定消息形态。
 * @param record - 源对象
 */
function cacheControlOf(record: Record<string, unknown> | undefined): CacheControl | undefined {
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
 * 把 cache_control 序列化为上游字段。
 * @param cacheControl - 缓存标记
 */
function cacheControlJson(cacheControl: CacheControl | undefined): Record<string, unknown> | undefined {
	if (cacheControl === undefined) {
		return undefined;
	}
	return cacheControl.ttl === undefined ? { type: cacheControl.type } : { type: cacheControl.type, ttl: cacheControl.ttl };
}

/**
 * 把 content 归一为待遍历的元素序列；字符串内容等价于单个文本元素。
 * @param content - messages 内容
 */
function contentElements(content: unknown): readonly unknown[] {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [content];
	}
	return Array.isArray(content) ? content : [];
}

/**
 * 扫描 messages 内容块，一次性得到写 chat 所需的全部字段。
 * @param content - messages 内容
 */
function scanContent(content: unknown): ScannedContent {
	const texts: string[] = [];
	const items: Record<string, unknown>[] = [];
	let hasMedia = false;
	let hasCachedText = false;
	let parts = 0;
	let contentParts = 0;
	for (const element of contentElements(content)) {
		if (typeof element === "string") {
			if (element.length === 0) {
				continue;
			}
			texts.push(element);
			items.push({ type: "text", text: element });
			parts += 1;
			contentParts += 1;
			continue;
		}
		const block = asRecord(element);
		if (block === undefined) {
			continue;
		}
		const type = stringAt(block, "type") ?? "text";
		if (type === "text") {
			const cacheControl = cacheControlOf(block);
			const text = stringAt(block, "text") ?? "";
			// 空文本块只有在带缓存标记时才成立；否则它在 messages 侧本来就会被丢掉。
			if (text.length === 0 && cacheControl === undefined) {
				continue;
			}
			if (cacheControl !== undefined) {
				hasCachedText = true;
			}
			texts.push(text);
			items.push({
				type: "text",
				text: text,
				...(cacheControl === undefined ? {} : { cache_control: cacheControlJson(cacheControl) }),
			});
			parts += 1;
			contentParts += 1;
			continue;
		}
		if (type === "image") {
			const source = recordAt(block, "source") ?? {};
			const sourceType = stringAt(source, "type");
			if (sourceType === "base64") {
				const mediaType = stringAt(source, "media_type") ?? "image/png";
				hasMedia = true;
				items.push({ type: "image_url", image_url: { url: `data:${mediaType};base64,${stringAt(source, "data") ?? ""}` } });
				parts += 1;
				contentParts += 1;
			} else if (sourceType === "url") {
				const url = stringAt(source, "url");
				if (url !== undefined) {
					hasMedia = true;
					items.push({ type: "image_url", image_url: { url: url } });
					parts += 1;
					contentParts += 1;
				}
			} else if (sourceType === "file") {
				const fileId = stringAt(source, "file_id");
				if (fileId !== undefined) {
					hasMedia = true;
					items.push({ type: "file", file: { file_id: fileId } });
					parts += 1;
					contentParts += 1;
				}
			}
			continue;
		}
		if (type === "document") {
			const source = recordAt(block, "source") ?? {};
			const sourceType = stringAt(source, "type");
			const title = stringAt(block, "title");
			if (sourceType === "base64") {
				const mediaType = stringAt(source, "media_type") ?? "application/pdf";
				hasMedia = true;
				items.push({
					type: "file",
					file: {
						file_data: `data:${mediaType};base64,${stringAt(source, "data") ?? ""}`,
						...(title === undefined ? {} : { filename: title }),
					},
				});
				parts += 1;
				contentParts += 1;
			} else if (sourceType === "text") {
				// chat 没有「文本文件」概念，纯文本文档只能退化成一段正文。
				hasMedia = true;
				items.push({ type: "text", text: stringAt(source, "data") ?? "" });
				parts += 1;
				contentParts += 1;
			} else if (sourceType === "url") {
				const url = stringAt(source, "url");
				if (url !== undefined) {
					hasMedia = true;
					items.push({
						type: "file",
						file: { file_data: url, ...(title === undefined ? {} : { filename: title }) },
					});
					parts += 1;
					contentParts += 1;
				}
			}
			continue;
		}
		if (type === "tool_use") {
			parts += 1;
			contentParts += 1;
			continue;
		}
		if (type === "tool_result") {
			parts += 1;
			continue;
		}
		if (type === "thinking" || type === "redacted_thinking") {
			parts += 1;
			continue;
		}
		const text = stringAt(block, "text");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
			items.push({ type: "text", text: text });
			parts += 1;
			contentParts += 1;
		}
	}
	return {
		text: texts.join(""),
		hasMedia: hasMedia,
		hasCachedText: hasCachedText,
		items: items,
		parts: parts,
		contentParts: contentParts,
	};
}

/**
 * 把扫描结果写成 chat 的 content。
 * @param scan - 扫描结果
 * @param role - 消息角色
 */
function chatContent(scan: ScannedContent, role: "system" | "user" | "assistant"): unknown {
	if (!scan.hasMedia && !scan.hasCachedText) {
		// assistant 的空正文是合法的（只剩工具调用），user 的空正文则是调用方真的发了个空消息。
		return scan.text.length === 0 && role === "assistant" ? null : scan.text;
	}
	return scan.items;
}

/**
 * 收集 messages 内容里的工具结果块，顺序保持不变。
 * @param content - messages 内容
 */
function toolResultBlocks(content: unknown): Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [];
	for (const element of contentElements(content)) {
		const block = asRecord(element);
		if (block !== undefined && stringAt(block, "type") === "tool_result") {
			blocks.push(block);
		}
	}
	return blocks;
}

/**
 * 读取工具调用 ID；缺失时生成一次并缓存，保证同一块在多轮扫描里拿到同一个 ID。
 * @param block - messages 内容块
 * @param cache - 工具调用 ID 缓存
 */
function toolUseId(block: Record<string, unknown>, cache: WeakMap<Record<string, unknown>, string>): string {
	const id = stringAt(block, "id");
	if (id !== undefined) {
		return id;
	}
	const cached = cache.get(block);
	if (cached !== undefined) {
		return cached;
	}
	const generated = generateId("toolu");
	cache.set(block, generated);
	return generated;
}

/**
 * 把 messages 的 tool_use 块写成 chat 的 tool_calls。
 * @param content - messages 内容
 * @param cache - 工具调用 ID 缓存
 */
function chatToolCalls(content: unknown, cache: WeakMap<Record<string, unknown>, string>): Record<string, unknown>[] {
	const calls: Record<string, unknown>[] = [];
	for (const element of contentElements(content)) {
		const block = asRecord(element);
		if (block === undefined || stringAt(block, "type") !== "tool_use") {
			continue;
		}
		calls.push({
			id: toolUseId(block, cache),
			type: "function",
			function: { name: stringAt(block, "name") ?? "", arguments: stringifyArguments(block["input"]) },
		});
	}
	return calls;
}

/**
 * 把 messages 的 thinking 块拼成 chat 的 reasoning_content。
 * @param content - messages 内容
 */
function reasoningText(content: unknown): string {
	const texts: string[] = [];
	for (const element of contentElements(content)) {
		const block = asRecord(element);
		if (block === undefined || stringAt(block, "type") !== "thinking") {
			continue;
		}
		const text = stringAt(block, "thinking") ?? "";
		if (text.length > 0) {
			texts.push(text);
		}
	}
	return texts.join("\n");
}

/**
 * 工具结果内容：没有媒体时压成字符串，有媒体时保留 chat 内容数组。
 * @param block - messages 内容块
 */
function chatToolResultContent(block: Record<string, unknown>): unknown {
	const scan = scanContent(block["content"]);
	if (!scan.hasMedia) {
		return scan.text;
	}
	return scan.items;
}

/**
 * 追加 chat 消息；同一角色且都没有工具调用时合并，chat 上游不接受连续同角色消息。
 * @param messages - 待写入的消息数组
 * @param message - 待写入的 chat 消息
 */
function appendChatMessage(messages: ChatMessage[], message: ChatMessage): void {
	const previous = messages.at(-1);
	if (
		previous !== undefined &&
		previous.role === message.role &&
		(previous.role === "user" || previous.role === "assistant") &&
		previous.tool_calls === undefined &&
		message.tool_calls === undefined
	) {
		const previousContent: readonly unknown[] =
			typeof previous.content === "string"
				? previous.content.length > 0
					? [{ type: "text", text: previous.content }]
					: []
				: Array.isArray(previous.content)
					? previous.content
					: [];
		const nextContent: readonly unknown[] =
			typeof message.content === "string"
				? message.content.length > 0
					? [{ type: "text", text: message.content }]
					: []
				: Array.isArray(message.content)
					? message.content
					: [];
		previous.content = [...previousContent, ...nextContent];
		if (message.reasoning_content !== undefined) {
			previous.reasoning_content = `${previous.reasoning_content ?? ""}${message.reasoning_content}`;
		}
		return;
	}
	messages.push(message);
}

/**
 * 归一化停止序列。
 * @param value - 源字段值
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
 * 按预算档位折算 chat 的 reasoning_effort。
 * @param budget - 思考预算 token 数
 */
function budgetToEffort(budget: number): string {
	if (budget <= 1024) {
		return "minimal";
	}
	if (budget <= 2048) {
		return "low";
	}
	if (budget <= 8192) {
		return "medium";
	}
	return "high";
}

/**
 * messages 工具定义 → chat 工具定义。
 * @param value - 源字段值
 */
function chatTools(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		const name = stringAt(raw, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const description = stringAt(raw, "description");
		const parameters = recordAt(raw, "input_schema", "parameters");
		const strict = booleanAt(raw, "strict");
		const cacheControl = cacheControlOf(raw);
		tools.push({
			type: "function",
			function: {
				name: name,
				...(description === undefined ? {} : { description: description }),
				...(parameters === undefined ? {} : { parameters: parameters }),
				...(strict === undefined ? {} : { strict: strict }),
			},
			...(cacheControl === undefined ? {} : { cache_control: cacheControlJson(cacheControl) }),
		});
	}
	return tools;
}

/** 翻译后的工具选择：值本身，以及是否要显式关闭并行调用。 */
interface TranslatedToolChoice {
	/** 写进 chat 的 tool_choice。 */
	readonly value: unknown;
	/** messages 的 disable_parallel_tool_use，对应 chat 的 parallel_tool_calls=false。 */
	readonly disableParallel: boolean;
}

/**
 * messages 工具选择 → chat 工具选择。
 * @param value - 源字段值
 */
function chatToolChoice(value: unknown): TranslatedToolChoice | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	const type = stringAt(record, "type");
	const disableParallel = booleanAt(record, "disable_parallel_tool_use") === true;
	switch (type) {
		case "auto":
		case "none":
			return { value: type, disableParallel: disableParallel };
		case "any":
		case "required":
			return { value: "required", disableParallel: disableParallel };
		case "tool": {
			const name = stringAt(record, "name");
			return {
				value: name === undefined ? "required" : { type: "function", function: { name: name } },
				disableParallel: disableParallel,
			};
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
			const modeName = mode === "required" || mode === "any" ? "required" : "auto";
			// 空允许列表在 messages 侧等价于没写这个扩展，退回普通模式；
			// chat 的 allowed_tools 形状要求至少有一个工具名。
			if (names.length === 0) {
				return { value: modeName, disableParallel: disableParallel };
			}
			return {
				value: {
					type: "allowed_tools",
					allowed_tools: {
						mode: modeName,
						tools: names.map((name) => ({ type: "function", function: { name: name } })),
					},
				},
				disableParallel: disableParallel,
			};
		}
		default:
			return undefined;
	}
}

/**
 * messages 结构化输出 → chat response_format。
 * @param value - 源字段值
 */
function chatResponseFormat(value: unknown): Record<string, unknown> | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	const type = stringAt(record, "type");
	if (type === "json_object") {
		return { type: "json_object" };
	}
	if (type === "json_schema") {
		const schema = record["schema"];
		const strict = booleanAt(record, "strict");
		return {
			type: "json_schema",
			json_schema: {
				...(schema === undefined ? {} : { schema: schema }),
				...(strict === undefined ? {} : { strict: strict }),
			},
		};
	}
	return undefined;
}

/**
 * 翻译入口请求。
 * @param body - 入口请求体
 * @param context - 模型映射上下文
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const rawMessages = asRecordArray(body["messages"]);
	const toolIdCache = new WeakMap<Record<string, unknown>, string>();
	// 先把所有 assistant 发起的调用 ID 收齐，随后才能判断结果块有没有配对调用。
	const seenToolIds = new Set<string>();
	for (const raw of rawMessages) {
		if (stringAt(raw, "role") !== "assistant") {
			continue;
		}
		for (const element of contentElements(raw["content"])) {
			const block = asRecord(element);
			if (block !== undefined && stringAt(block, "type") === "tool_use") {
				seenToolIds.add(toolUseId(block, toolIdCache));
			}
		}
	}
	const messages: ChatMessage[] = [];
	const appendToolResult = (block: Record<string, unknown>): void => {
		const toolCallId = stringAt(block, "tool_use_id") ?? "";
		const content = chatToolResultContent(block);
		if (seenToolIds.has(toolCallId)) {
			messages.push({ role: "tool", tool_call_id: toolCallId, content: content });
			return;
		}
		// 找不到配对调用的结果没有 tool 角色可落脚，只能当普通用户文本送上去。
		appendChatMessage(messages, { role: "user", content: content });
	};
	for (const raw of rawMessages) {
		const role = stringAt(raw, "role");
		const scan = scanContent(raw["content"]);
		if (scan.parts === 0) {
			continue;
		}
		const cacheControl = cacheControlJson(cacheControlOf(raw));
		if (role === "tool") {
			for (const block of toolResultBlocks(raw["content"])) {
				appendToolResult(block);
			}
			continue;
		}
		if (role === "assistant") {
			const toolCalls = chatToolCalls(raw["content"], toolIdCache);
			const reasoning = reasoningText(raw["content"]);
			appendChatMessage(messages, {
				role: "assistant",
				content: chatContent(scan, "assistant"),
				...(reasoning.length === 0 ? {} : { reasoning_content: reasoning }),
				...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
				...(cacheControl === undefined ? {} : { cache_control: cacheControl }),
			});
			continue;
		}
		for (const block of toolResultBlocks(raw["content"])) {
			appendToolResult(block);
		}
		if (scan.contentParts === 0) {
			continue;
		}
		appendChatMessage(messages, {
			role: "user",
			content: chatContent(scan, "user"),
			...(cacheControl === undefined ? {} : { cache_control: cacheControl }),
		});
	}
	const system = chatContent(scanContent(body["system"]), "system");
	const chatMessages: ChatMessage[] = [];
	if (system !== "") {
		chatMessages.push({ role: "system", content: system });
	}
	chatMessages.push(...messages);
	if (chatMessages.length === 0) {
		chatMessages.push({ role: "user", content: "" });
	}
	const result: Record<string, unknown> = {
		model: context.upstreamModel,
		messages: chatMessages,
	};
	const tools = chatTools(body["tools"]);
	if (tools.length > 0) {
		result["tools"] = tools;
	}
	const toolChoice = chatToolChoice(body["tool_choice"]);
	if (toolChoice !== undefined) {
		result["tool_choice"] = toolChoice.value;
		if (toolChoice.disableParallel) {
			result["parallel_tool_calls"] = false;
		}
	}
	const maxTokens = numberAt(body, "max_tokens");
	if (maxTokens !== undefined) {
		result["max_tokens"] = maxTokens;
	}
	const temperature = numberAt(body, "temperature");
	if (temperature !== undefined) {
		result["temperature"] = temperature;
	}
	const topP = numberAt(body, "top_p");
	if (topP !== undefined) {
		result["top_p"] = topP;
	}
	const stop = stopSequences(body["stop_sequences"]);
	if (stop.length > 0) {
		result["stop"] = stop;
	}
	result["stream"] = booleanAt(body, "stream") === true;
	const outputConfig = recordAt(body, "output_config");
	const responseFormat = chatResponseFormat(outputConfig?.["format"]);
	if (responseFormat !== undefined) {
		result["response_format"] = responseFormat;
	}
	const metadata = recordAt(body, "metadata");
	const userId = stringAt(metadata, "user_id");
	if (userId !== undefined) {
		result["user"] = userId;
	}
	const serviceTier = stringAt(body, "service_tier");
	if (serviceTier !== undefined) {
		result["service_tier"] = serviceTier;
	}
	if (metadata !== undefined) {
		result["metadata"] = metadata;
	}
	// 思考请求只有档位这一种表达：显式 effort 优先，其次是预算折算，最后才考虑显式关闭。
	const thinking = recordAt(body, "thinking");
	const budgetTokens = numberAt(thinking, "budget_tokens");
	const effort = stringAt(outputConfig, "effort");
	let reasoningEffort: string | undefined;
	if (effort !== undefined) {
		reasoningEffort = effort.toLowerCase();
	} else if (budgetTokens !== undefined) {
		reasoningEffort = budgetToEffort(budgetTokens);
	} else if (stringAt(thinking, "type") === "disabled") {
		reasoningEffort = "none";
	}
	if (reasoningEffort !== undefined) {
		result["reasoning_effort"] = reasoningEffort;
	}
	return result;
};
