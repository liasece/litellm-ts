/**
 * Gemini → OpenAI Chat 的请求翻译。
 *
 * 两条协议的差距集中在四件事上，下面的写法都由它们决定：
 *
 * 1. 轮次结构。Gemini 用 `contents[].role` 的 model/user 表示说话方，同一角色连续出现多个
 *    content 与合并成一个 content 等价，所以这里先把连续同角色的 content 合成一轮，再落成
 *    chat 消息。反过来，chat 要求工具结果单独成一条 tool 消息，并且必须紧跟发起调用的 assistant
 *    消息，因此一轮 user 里的 functionResponse 要先拆出去、排在正文之前。chat 的 system 只有
 *    一条消息，Gemini 的 systemInstruction 只能压成这一条。
 *
 * 2. 工具调用。Gemini 的 functionCall 不保证有 ID，而 chat 的 tool_calls 必须有 ID、参数还得是
 *    JSON 字符串。这里给缺 ID 的调用生成 `call_` 前缀 ID，并记录「工具名 → ID」，好让后面的
 *    functionResponse 反查到自己对应的调用。thoughtSignature 在 chat 里没有落脚点，只能附在
 *    调用 ID 末尾（`__thought__` 分隔），客户端原样回传时才能还给上游。反过来，functionResponse
 *    的 response 在 chat 只有文本或媒体内容能表达，结构化字段会退化成 JSON 文本；找不到对应调用
 *    的结果无法用 tool 角色表达，降级成 user 文本。
 *
 * 3. 思考与采样。Gemini 的 thought 分片在 chat 里只有 reasoning_content 一个字段，多段用换行
 *    拼接；thinkingLevel 折成 reasoning_effort，thinkingBudget 只能近似折算成档位，预算的精确值
 *    会丢失，thinkingBudget 为 0 时按档位表落到 minimal。topK、candidateCount、safetySettings、
 *    cachedContent、responseModalities 在 chat 请求里没有对应字段，只能丢弃。
 *
 * 4. 流式标志。Gemini 是否流式由 endpoint 决定而不是请求体，chat 却读 `stream`。旧管线对这对
 *    协议固定写 `stream: false`，由传输层根据入口 endpoint 决定响应方式，这里保持一致。
 *
 * 用量与结束原因只出现在响应方向，本文件不涉及。
 */

import type { RequestTranslator, TranslationContext } from "../../types";
import { arrayAt, asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";
import { embedThoughtSignature } from "../../shared/thoughtSignature";

/** chat 内容块：text、image_url 或 file；与 chat 线上字段同形。 */
type ChatContentBlock = Record<string, unknown>;

/** chat 请求消息；本方向只会产生 system、user、assistant、tool 四种角色。 */
interface ChatMessage {
	/** 角色。 */
	role: string;
	/** 消息内容；assistant 在没有正文时为 null，其余角色为字符串或内容块数组。 */
	content: string | ChatContentBlock[] | null;
	/** 助手思考文本；只有 assistant 使用。 */
	reasoning_content?: string;
	/** 助手发起的工具调用。 */
	tool_calls?: Record<string, unknown>[];
	/** tool 消息对应的调用 ID。 */
	tool_call_id?: string;
}

/** Gemini 函数调用在 chat tool_calls 里需要的素材；ID 与签名分开存，签名只在出口拼接。 */
interface ToolCallPiece {
	/** 调用 ID，不含 thoughtSignature。 */
	id: string;
	/** Gemini thoughtSignature，附在 ID 末尾回传。 */
	signature?: string;
	/** 工具名。 */
	name: string;
	/** 参数 JSON 字符串。 */
	arguments: string;
}

/** Gemini functionResponse 在 chat 里落成的工具结果。 */
interface ToolResultPiece {
	/** 对应的调用 ID。 */
	toolCallId: string;
	/** 已整理成 chat 形状的结果内容。 */
	content: string | ChatContentBlock[];
}

/** 一轮已按角色合并的 Gemini content，只保留 chat 能表达的素材。 */
interface Turn {
	/** 说话方。 */
	role: "user" | "assistant";
	/** 正文内容块，保持原始顺序。 */
	content: ChatContentBlock[];
	/** 思考文本，只对 assistant 有意义。 */
	thinking: string[];
	/** 工具调用。 */
	toolCalls: ToolCallPiece[];
	/** 工具结果。 */
	toolResults: ToolResultPiece[];
}

/**
 * 把 Gemini 的 inlineData/fileData 片段翻成 chat 的图片或文件内容块。
 * @param part - Gemini part
 */
function mediaBlockOf(part: Record<string, unknown>): ChatContentBlock | undefined {
	const inline = recordAt(part, "inlineData");
	if (inline !== undefined) {
		const mimeType = stringAt(inline, "mimeType") ?? "image/png";
		const data = stringAt(inline, "data") ?? "";
		return mediaBlockOfUrl(`data:${mimeType};base64,${data}`, mimeType);
	}
	const fileData = recordAt(part, "fileData");
	if (fileData !== undefined) {
		const mimeType = stringAt(fileData, "mimeType") ?? "application/octet-stream";
		const fileUri = stringAt(fileData, "fileUri");
		if (fileUri !== undefined) {
			return mediaBlockOfUrl(fileUri, mimeType);
		}
	}
	return undefined;
}

/**
 * 按 MIME 类型把地址落成 chat 的图片块或文件块。
 * @param url - data URL 或远程地址
 * @param mimeType - 媒体类型
 */
function mediaBlockOfUrl(url: string, mimeType: string): ChatContentBlock {
	if (mimeType.startsWith("image/")) {
		return { type: "image_url", image_url: { url: url } };
	}
	return { type: "file", file: { file_data: url } };
}

/**
 * 解析一段 Gemini content 的 parts。
 *
 * 返回 undefined 表示这条 content 解不出 chat 能表达的内容：Gemini 里只有 executableCode 一类
 * 内建能力的 content 属于这种情况，它既不能参与合并，也不能落成消息。
 * @param parts - content.parts
 * @param role - 已归一化的说话方
 * @param callIdByName - 「工具名 → 调用 ID」，随解析顺序增量写入，供 functionResponse 反查
 */
function turnFromParts(parts: unknown, role: "user" | "assistant", callIdByName: Map<string, string>): Turn | undefined {
	const turn: Turn = {
		role: role,
		content: [],
		thinking: [],
		toolCalls: [],
		toolResults: [],
	};
	let decoded = 0;
	for (const part of asRecordArray(parts)) {
		const text = stringAt(part, "text");
		if (text !== undefined) {
			if (booleanAt(part, "thought") === true) {
				const signature = stringAt(part, "thoughtSignature");
				// 只有签名、没有文本的 thought 分片也要保留，它是上游恢复思考状态的凭据。
				if (text.length > 0 || signature !== undefined) {
					decoded += 1;
					turn.thinking.push(text);
				}
			} else if (text.length > 0) {
				decoded += 1;
				turn.content.push({ type: "text", text: text });
			}
			continue;
		}
		const media = mediaBlockOf(part);
		if (media !== undefined) {
			decoded += 1;
			turn.content.push(media);
			continue;
		}
		const functionCall = recordAt(part, "functionCall");
		if (functionCall !== undefined) {
			const name = stringAt(functionCall, "name") ?? "";
			const id = stringAt(functionCall, "id") ?? generateId("call");
			if (name.length > 0) {
				callIdByName.set(name, id);
				decoded += 1;
				const signature = stringAt(part, "thoughtSignature");
				turn.toolCalls.push({
					id: id,
					...(signature === undefined ? {} : { signature: signature }),
					name: name,
					arguments: stringifyArguments(functionCall["args"]),
				});
			}
			continue;
		}
		const functionResponse = recordAt(part, "functionResponse");
		if (functionResponse !== undefined) {
			const name = stringAt(functionResponse, "name") ?? "";
			const id = stringAt(functionResponse, "id") ?? callIdByName.get(name) ?? generateId("call");
			const response = functionResponse["response"];
			const responseRecord = asRecord(response);
			const textContent =
				typeof response === "string"
					? response
					: responseRecord === undefined
						? stringifyArguments(response)
						: (stringAt(responseRecord, "result", "output", "content", "error") ?? stringifyArguments(response));
			const media: ChatContentBlock[] = [];
			for (const nested of asRecordArray(functionResponse["parts"])) {
				const block = mediaBlockOf(nested);
				if (block !== undefined) {
					media.push(block);
				}
			}
			decoded += 1;
			turn.toolResults.push({
				toolCallId: id,
				// 结果正文在 chat 里就是普通内容；有媒体时保留文本占位，避免丢掉文本片段。
				content: media.length === 0 ? textContent : [{ type: "text", text: textContent }, ...media],
			});
			continue;
		}
		// executableCode、codeExecutionResult 等内建能力跨协议无法表达，安全忽略。
	}
	return decoded === 0 ? undefined : turn;
}

/**
 * 把一条 Gemini content 的素材并入同角色的上一轮。
 * @param target - 已存在的轮次
 * @param source - 新解析出的轮次
 */
function mergeTurn(target: Turn, source: Turn): void {
	target.content.push(...source.content);
	target.thinking.push(...source.thinking);
	target.toolCalls.push(...source.toolCalls);
	target.toolResults.push(...source.toolResults);
}

/**
 * 把 systemInstruction 收成 chat system 消息的内容块。
 * @param value - systemInstruction 或 system_instruction 字段
 */
function systemBlocksOf(value: unknown): ChatContentBlock[] {
	const record = asRecord(value);
	if (record === undefined) {
		return typeof value === "string" && value.length > 0 ? [{ type: "text", text: value }] : [];
	}
	const blocks: ChatContentBlock[] = [];
	for (const part of asRecordArray(record["parts"])) {
		const text = stringAt(part, "text");
		if (text !== undefined) {
			// thought 分片在 chat 的 system 消息里没有字段可放，丢弃。
			if (booleanAt(part, "thought") !== true && text.length > 0) {
				blocks.push({ type: "text", text: text });
			}
			continue;
		}
		const media = mediaBlockOf(part);
		if (media !== undefined) {
			blocks.push(media);
		}
	}
	return blocks;
}

/**
 * 把内容块整理成 chat 的 content 字段。
 *
 * 没有媒体时 chat 允许用纯字符串；assistant 的空正文必须是 null 而不是空串，否则部分上游会把它
 * 当成「有正文但为空」并拒绝。带媒体时只能退回内容块数组。
 * @param blocks - 内容块
 * @param role - 消息角色
 */
function chatContentOf(blocks: ChatContentBlock[], role: "assistant" | "user" | "system"): string | ChatContentBlock[] | null {
	const hasMedia = blocks.some((block) => block["type"] !== "text");
	if (!hasMedia) {
		const text = blocks.map((block) => (typeof block["text"] === "string" ? block["text"] : "")).join("");
		return text.length === 0 && role === "assistant" ? null : text;
	}
	return blocks;
}

/**
 * 把内容字段拆回内容块，用于合并相邻同角色消息。
 * @param content - chat 消息内容
 */
function contentBlocksOf(content: ChatMessage["content"]): ChatContentBlock[] {
	if (typeof content === "string") {
		return content.length > 0 ? [{ type: "text", text: content }] : [];
	}
	return Array.isArray(content) ? content : [];
}

/**
 * 追加一条 chat 消息，并把相邻同角色的普通消息合并。
 *
 * chat 对连续多条 user/assistant 消息的容忍度因上游而异，Gemini 的相邻 content 本来也等价于
 * 一轮，所以这里沿用合并语义；带 tool_calls 的 assistant 消息不能合并，否则工具结果会错位。
 * @param messages - 已生成的消息
 * @param message - 待追加消息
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
		previous.content = [...contentBlocksOf(previous.content), ...contentBlocksOf(message.content)];
		if (message.reasoning_content !== undefined) {
			previous.reasoning_content = `${previous.reasoning_content ?? ""}${message.reasoning_content}`;
		}
		return;
	}
	messages.push(message);
}

/**
 * 把一轮 assistant content 落成 chat 消息。
 * @param turn - 已合并的轮次
 */
function assistantMessageOf(turn: Turn): ChatMessage {
	const reasoning = turn.thinking.filter((text) => text.length > 0).join("\n");
	const toolCalls = turn.toolCalls.map((call) => ({
		id: embedThoughtSignature(call.id, call.signature),
		type: "function",
		function: { name: call.name, arguments: call.arguments },
	}));
	return {
		role: "assistant",
		content: chatContentOf(turn.content, "assistant"),
		...(reasoning.length === 0 ? {} : { reasoning_content: reasoning }),
		...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
	};
}

/**
 * 把 system 内容与各轮 content 落成完整的 chat 消息列表。
 * @param systemBlocks - system 内容块
 * @param turns - 已合并的对话轮次
 */
function toChatMessages(systemBlocks: ChatContentBlock[], turns: Turn[]): ChatMessage[] {
	const messages: ChatMessage[] = [];
	const seenToolIds = new Set<string>();
	for (const turn of turns) {
		if (turn.role !== "assistant") {
			continue;
		}
		for (const call of turn.toolCalls) {
			seenToolIds.add(call.id);
		}
	}
	if (systemBlocks.length > 0) {
		messages.push({ role: "system", content: chatContentOf(systemBlocks, "system") });
	}
	for (const turn of turns) {
		if (turn.role === "assistant") {
			appendChatMessage(messages, assistantMessageOf(turn));
			continue;
		}
		for (const result of turn.toolResults) {
			if (seenToolIds.has(result.toolCallId)) {
				// 找到对应调用才能用 tool 角色；否则上游会因为孤立的 tool_call_id 直接报错。
				messages.push({ role: "tool", tool_call_id: result.toolCallId, content: result.content });
			} else {
				appendChatMessage(messages, { role: "user", content: result.content });
			}
		}
		if (turn.content.length > 0 || turn.toolCalls.length > 0) {
			appendChatMessage(messages, { role: "user", content: chatContentOf(turn.content, "user") });
		}
	}
	if (messages.length === 0) {
		messages.push({ role: "user", content: "" });
	}
	return messages;
}

/**
 * 把 Gemini functionDeclarations 落成 chat 的 tools。
 * @param value - tools 字段
 */
function chatToolsOf(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		for (const declaration of asRecordArray(raw["functionDeclarations"] ?? raw["function_declarations"])) {
			const name = stringAt(declaration, "name");
			if (name === undefined || name.length === 0) {
				continue;
			}
			// Gemini 允许把 parameters 写成 JSON 字符串，chat 只接受对象，所以这里解析一次。
			const rawParameters = declaration["parameters"] ?? declaration["parametersJsonSchema"];
			let parameters = recordAt(declaration, "parameters", "parametersJsonSchema");
			if (typeof rawParameters === "string") {
				const parsed = parseJsonValue(rawParameters);
				parameters = asRecord(parsed) ?? parameters;
			}
			const description = stringAt(declaration, "description");
			tools.push({
				type: "function",
				function: {
					name: name,
					...(description === undefined ? {} : { description: description }),
					...(parameters === undefined ? {} : { parameters: parameters }),
				},
			});
		}
	}
	return tools;
}

/**
 * 安全解析 JSON 字符串。
 * @param text - JSON 文本
 */
function parseJsonValue(text: string): unknown {
	try {
		const parsed: unknown = JSON.parse(text);
		return parsed;
	} catch {
		return undefined;
	}
}

/**
 * 把 Gemini 的 toolConfig 落成 chat 的 tool_choice。
 * @param value - toolConfig 字段
 */
function chatToolChoiceOf(value: unknown): unknown {
	const config = recordAt(asRecord(value), "functionCallingConfig") ?? asRecord(value);
	if (config === undefined) {
		return undefined;
	}
	const mode = stringAt(config, "mode")?.toUpperCase();
	const allowed: string[] = [];
	for (const name of arrayAt(config, "allowedFunctionNames") ?? []) {
		if (typeof name === "string") {
			allowed.push(name);
		}
	}
	if (mode === "NONE") {
		return "none";
	}
	if (mode === "ANY") {
		return allowed.length === 0 ? "required" : chatAllowedToolsChoice("required", allowed);
	}
	if (mode === "AUTO") {
		// chat 用 allowed_tools 表达「只允许这几个工具」，AUTO 的限制必须显式带出去。
		return allowed.length === 0 ? "auto" : chatAllowedToolsChoice("auto", allowed);
	}
	return undefined;
}

/**
 * 构造 chat 的 allowed_tools 选择。
 * @param mode - auto 或 required
 * @param names - 允许的工具名
 */
function chatAllowedToolsChoice(mode: string, names: string[]): Record<string, unknown> {
	return {
		type: "allowed_tools",
		allowed_tools: {
			mode: mode,
			tools: names.map((name) => ({ type: "function", function: { name: name } })),
		},
	};
}

/**
 * 把 Gemini 的结构化输出配置落成 chat 的 response_format。
 * @param config - generationConfig
 */
function chatResponseFormatOf(config: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const mimeType = stringAt(config, "responseMimeType");
	const schema = config?.["responseSchema"] ?? config?.["responseJsonSchema"];
	if (mimeType !== "application/json" && schema === undefined) {
		return undefined;
	}
	if (schema === undefined) {
		return { type: "json_object" };
	}
	return { type: "json_schema", json_schema: { schema: schema } };
}

/**
 * 按 token 预算折算 chat 的 reasoning_effort 档位。
 *
 * chat 只有档位没有预算，Gemini 给出的精确预算只能近似映射；这个分档沿用旧管线的口径，
 * 避免同一请求在两种实现下选出不同的思考强度。
 * @param budget - thinkingBudget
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
 * 把 Gemini 的 thinkingConfig 折成 chat 的 reasoning_effort。
 * @param config - generationConfig
 */
function reasoningEffortOf(config: Record<string, unknown> | undefined): string | undefined {
	const thinking = recordAt(config, "thinkingConfig") ?? recordAt(config, "thinking_config");
	const budget = numberAt(thinking, "thinkingBudget", "thinking_budget");
	const level = stringAt(thinking, "thinkingLevel", "thinking_level");
	if (budget === undefined && level === undefined) {
		return undefined;
	}
	if (level !== undefined) {
		return level.toLowerCase();
	}
	// 只剩预算时按档位折算；thinkingBudget 为 0 会落到 minimal，这是旧管线的既有行为。
	return budget === undefined ? undefined : budgetToEffort(budget);
}

/**
 * 把 Gemini 请求体翻译成 chat 请求体。
 * @param request - Gemini 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (request, context: TranslationContext): Record<string, unknown> => {
	const config = recordAt(request, "generationConfig") ?? recordAt(request, "generation_config");
	const systemBlocks = systemBlocksOf(request["systemInstruction"] ?? request["system_instruction"]);
	const turns: Turn[] = [];
	const callIdByName = new Map<string, string>();
	for (const raw of asRecordArray(request["contents"])) {
		const role = stringAt(raw, "role");
		const turn = turnFromParts(raw["parts"], role === "model" ? "assistant" : "user", callIdByName);
		if (turn === undefined) {
			continue;
		}
		const previous = turns.at(-1);
		if (previous !== undefined && previous.role === turn.role) {
			mergeTurn(previous, turn);
			continue;
		}
		turns.push(turn);
	}
	const messages = toChatMessages(systemBlocks, turns);
	const translated: Record<string, unknown> = {
		model: context.upstreamModel,
		messages: messages,
	};
	const tools = chatToolsOf(request["tools"]);
	if (tools.length > 0) {
		translated["tools"] = tools;
	}
	const toolChoice = chatToolChoiceOf(request["toolConfig"]);
	if (toolChoice !== undefined) {
		translated["tool_choice"] = toolChoice;
	}
	const maxTokens = numberAt(config, "maxOutputTokens", "max_output_tokens");
	if (maxTokens !== undefined) {
		translated["max_tokens"] = maxTokens;
	}
	const temperature = numberAt(config, "temperature");
	if (temperature !== undefined) {
		translated["temperature"] = temperature;
	}
	const topP = numberAt(config, "topP", "top_p");
	if (topP !== undefined) {
		translated["top_p"] = topP;
	}
	const stop: string[] = [];
	for (const item of arrayAt(config, "stopSequences") ?? []) {
		if (typeof item === "string") {
			stop.push(item);
		}
	}
	if (stop.length > 0) {
		translated["stop"] = stop;
	}
	// Gemini 的流式由 endpoint 决定，请求体里没有对应语义；chat 需要显式 false。
	translated["stream"] = false;
	const responseFormat = chatResponseFormatOf(config);
	if (responseFormat !== undefined) {
		translated["response_format"] = responseFormat;
	}
	const seed = numberAt(config, "seed");
	if (seed !== undefined) {
		translated["seed"] = seed;
	}
	const presencePenalty = numberAt(config, "presencePenalty", "presence_penalty");
	if (presencePenalty !== undefined) {
		translated["presence_penalty"] = presencePenalty;
	}
	const frequencyPenalty = numberAt(config, "frequencyPenalty", "frequency_penalty");
	if (frequencyPenalty !== undefined) {
		translated["frequency_penalty"] = frequencyPenalty;
	}
	const reasoningEffort = reasoningEffortOf(config);
	if (reasoningEffort !== undefined) {
		translated["reasoning_effort"] = reasoningEffort;
	}
	return translated;
};
