/**
 * 入口 chat（OpenAI Chat Completions）→ 上游 gemini（generateContent）的请求翻译。
 *
 * 两侧的结构差异与这里的取舍：
 *
 * 消息结构。chat 用扁平 messages 表达整段对话，system 既可能是一条 role=system 的消息，
 * 也可能走顶层 instructions；Gemini 只有 user 与 model 两种角色，系统提示要提到顶层
 * systemInstruction。因此相邻同角色消息在 Gemini 侧合并成一段，system 内容只保留文本
 * （Gemini 的系统提示不接受图片），assistant 统一改写成 model。
 *
 * 工具调用。chat 用 tools[].function 声明、assistant.tool_calls 发起、独立 role=tool 消息
 * 返回结果；Gemini 用 functionDeclarations 声明、functionCall 发起、functionResponse 返回，
 * 而 functionResponse 必须带函数名，所以结果消息只能靠 tool_call_id 反查同一请求里先前出现过的
 * functionCall。查不到对应调用时把结果降级成普通文本，否则上游会因为缺 name 直接拒绝。
 * Gemini 的 functionCall 参数是 JSON 对象，chat 是 JSON 字符串，中间必然经过一次解析。
 *
 * 思考。chat 用 reasoning_content 回放历史思考、用 reasoning_effort 或 thinking.budget_tokens
 * 提要求；Gemini 只接受带 thoughtSignature 的思考回放，chat 请求里的思考文本没有签名，
 * 回放上去会被拒，所以整段丢弃，只把档位或预算折算成 thinkingConfig。
 *
 * 用量与结束原因。请求侧没有用量，只有采样参数：Gemini 把它们收进 generationConfig，
 * stop 变成 stopSequences，response_format 变成 responseMimeType/responseSchema。
 * chat 里没有对应概念或 Gemini 不支持的字段（logprobs、metadata、user、parallel_tool_calls、
 * service_tier、strict schema）直接丢弃，不硬塞到别处。
 *
 * 模型名。请求体写 context.upstreamModel；Gemini 的 REST 模型名不带 models/ 前缀，
 * 因此沿用旧管线的去前缀处理，避免上游把 "models/x" 当成非法模型 ID。
 */

import { arrayAt, asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";
import { inlineDataOf } from "../../shared/media";
import { splitThoughtSignature } from "../../shared/thoughtSignature";
import type { RequestTranslator } from "../../types";

/** chat 采样档位到 Gemini thinkingBudget 的换算；未知档位不设预算，只要求回传思考。 */
const EFFORT_TO_BUDGET: Readonly<Record<string, number>> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
	xhigh: 24576,
};

/** 工具选择模式；与 chat 的 auto/none/required/指定函数四种形态一一对应。 */
type ToolChoiceMode = "auto" | "none" | "required" | "tool";

/** chat 内容片段的接收方；未提供的方法表示该调用点不关心这类片段。 */
type ChatContentVisitor = Partial<{
	/** 文本片段 */
	text: (text: string) => void;
	/** 图片或文件片段；undefined 表示该地址 Gemini 无法引用 */
	attachment: (part: Record<string, unknown> | undefined) => void;
	/** 拒答文本 */
	refusal: (text: string) => void;
	/** 助手发起的工具调用 */
	toolCall: (part: Record<string, unknown>) => void;
}>;

/**
 * 把 chat 的图片或文件地址写成 Gemini 的 media part。
 * @param url - data URL 或远程地址
 */
function mediaPartOf(url: string): Record<string, unknown> | undefined {
	const inline = inlineDataOf(url);
	if (inline !== undefined) {
		return { inlineData: { mimeType: inline.mimeType, data: inline.data } };
	}
	if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("gs://") || url.startsWith("files/")) {
		return { fileData: { fileUri: url } };
	}
	// blob:、相对路径等 Gemini 无法引用的地址只能丢弃，否则上游会 400。
	return undefined;
}

/**
 * 遍历 chat 消息的 content 字段。
 * @param content - 字符串、片段数组或任意非法值
 * @param visitor - 片段接收方
 */
function visitChatContent(content: unknown, visitor: ChatContentVisitor): void {
	if (typeof content === "string") {
		if (content.length > 0) {
			visitor.text?.(content);
		}
		return;
	}
	if (!Array.isArray(content)) {
		return;
	}
	for (const item of content) {
		if (typeof item === "string") {
			if (item.length > 0) {
				visitor.text?.(item);
			}
			continue;
		}
		const part = asRecord(item);
		if (part === undefined) {
			continue;
		}
		switch (stringAt(part, "type")) {
			case "text":
			case "input_text":
			case "output_text": {
				const text = stringAt(part, "text");
				if (text !== undefined && text.length > 0) {
					visitor.text?.(text);
				}
				break;
			}
			case "image_url":
			case "image": {
				const imageUrl = part["image_url"];
				const imageRecord = asRecord(imageUrl);
				const url = typeof imageUrl === "string" ? imageUrl : (stringAt(imageRecord, "url") ?? stringAt(part, "url"));
				if (url !== undefined && url.length > 0) {
					visitor.attachment?.(mediaPartOf(url));
				}
				break;
			}
			case "file": {
				const file = recordAt(part, "file") ?? part;
				const data = stringAt(file, "file_data", "data");
				const fileId = stringAt(file, "file_id");
				if (data !== undefined) {
					visitor.attachment?.(mediaPartOf(data));
				} else if (fileId !== undefined) {
					visitor.attachment?.({ fileData: { fileUri: fileId } });
				}
				break;
			}
			case "refusal": {
				const text = stringAt(part, "refusal", "text");
				if (text !== undefined && text.length > 0) {
					visitor.refusal?.(text);
				}
				break;
			}
			case "input_audio":
			case "audio":
				break;
			default: {
				const text = stringAt(part, "text");
				if (text !== undefined && text.length > 0) {
					visitor.text?.(text);
				}
			}
		}
	}
}

/**
 * 把 chat 的 tool_calls 写成 Gemini 的 functionCall。
 *
 * 调用 ID 末尾可能带着上一轮由本网关附上的 thoughtSignature；这里把它还原成 Gemini 的
 * thoughtSignature 字段，同时按调用 ID 记住函数名，供后面的 functionResponse 使用。
 * @param value - message.tool_calls
 * @param visitor - 片段接收方
 * @param toolNames - 调用 ID 到函数名的映射
 */
function visitToolCalls(value: unknown, visitor: ChatContentVisitor, toolNames: Map<string, string>): void {
	for (const raw of asRecordArray(value)) {
		const fn = recordAt(raw, "function");
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const rawId = stringAt(raw, "id");
		const split = splitThoughtSignature(rawId === undefined ? generateId("call") : rawId);
		const signature =
			split.signature ??
			stringAt(recordAt(raw, "provider_specific_fields"), "thought_signature") ??
			stringAt(recordAt(fn, "provider_specific_fields"), "thought_signature");
		toolNames.set(split.id, name);
		visitor.toolCall?.({
			...(signature === undefined ? {} : { thoughtSignature: signature }),
			functionCall: {
				id: split.id,
				name: name,
				// Gemini 要对象，chat 给字符串；非法 JSON 或非对象统一退化成空对象。
				args: parseArguments(stringifyArguments(fn?.["arguments"])),
			},
		});
	}
}

/**
 * 把工具参数 JSON 文本解析为对象；非法 JSON 或非对象返回空对象。
 * @param text - 参数文本
 */
function parseArguments(text: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(text);
		return asRecord(parsed) ?? {};
	} catch {
		return {};
	}
}

/**
 * 把工具结果 JSON 文本解析为对象；解析不出对象时返回 undefined，交给调用方决定兜底形状。
 * @param text - 工具结果文本
 */
function parsedResultOf(text: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		return asRecord(parsed) ?? undefined;
	} catch {
		return undefined;
	}
}

/**
 * 生成一条消息的 Gemini parts。
 *
 * 相邻文本会先拼成一段再落成单个 part（Gemini 不区分文本片段边界），其它片段则打断拼接。
 * @param message - chat 消息
 * @param role - 已经归一化的角色
 * @param toolNames - 调用 ID 到函数名的映射
 */
function messagePartsOf(message: Record<string, unknown>, role: string, toolNames: Map<string, string>): Record<string, unknown>[] {
	const parts: Record<string, unknown>[] = [];
	let pendingText = "";
	const flushText = (): void => {
		if (pendingText.length > 0) {
			parts.push({ text: pendingText });
		}
		pendingText = "";
	};
	visitChatContent(message["content"], {
		text: (text) => {
			pendingText += text;
		},
		attachment: (part) => {
			flushText();
			if (part !== undefined) {
				parts.push(part);
			}
		},
		refusal: (text) => {
			flushText();
			parts.push({ text: text });
		},
		toolCall: (part) => {
			flushText();
			parts.push(part);
		},
	});
	if (role === "assistant") {
		// 历史思考没有签名，Gemini 不接受回放（见文件头说明），这里直接丢弃。
		visitToolCalls(
			message["tool_calls"],
			{
				toolCall: (part) => {
					flushText();
					parts.push(part);
				},
			},
			toolNames,
		);
	}
	flushText();
	return parts;
}

/**
 * 把一条 role=tool 消息写成 Gemini 的 functionResponse。
 * @param message - chat 工具消息
 * @param toolNames - 调用 ID 到函数名的映射
 */
function toolResultPartsOf(message: Record<string, unknown>, toolNames: Map<string, string>): Record<string, unknown>[] {
	const texts: string[] = [];
	const attachments: Record<string, unknown>[] = [];
	visitChatContent(message["content"], {
		text: (text) => {
			texts.push(text);
		},
		attachment: (part) => {
			if (part !== undefined) {
				attachments.push(part);
			}
		},
	});
	const joined = texts.join("");
	const rawId = stringAt(message, "tool_call_id");
	const toolCallId = splitThoughtSignature(rawId === undefined ? "" : rawId).id;
	const name = toolNames.get(toolCallId);
	if (name === undefined) {
		// 找不到对应调用时无法构造 functionResponse，退回普通文本，免得上游因缺 name 报错。
		return joined.length > 0 ? [{ text: joined }] : [];
	}
	const parsed = parsedResultOf(joined);
	const response = parsed ?? { [booleanAt(message, "is_error") === true ? "error" : "result"]: joined };
	return [
		{
			functionResponse: {
				id: toolCallId,
				name: name,
				response: response,
				...(attachments.length === 0 ? {} : { parts: attachments }),
			},
		},
	];
}

/**
 * 收集顶层系统提示的文本片段。
 *
 * chat 的 system/developer 消息与 instructions 在 Gemini 侧合成一段 systemInstruction；
 * 图片等非文本片段没有对应位置，直接丢弃。
 * @param body - chat 请求体
 */
function systemTextsOf(body: Record<string, unknown>): string[] {
	const texts: string[] = [];
	const visitor: ChatContentVisitor = {
		text: (text) => {
			if (text.length > 0) {
				texts.push(text);
			}
		},
	};
	const instructions = stringAt(body, "instructions");
	if (instructions !== undefined && instructions.length > 0) {
		visitor.text?.(instructions);
	}
	for (const message of asRecordArray(body["messages"])) {
		const role = stringAt(message, "role") ?? "user";
		if (role !== "system" && role !== "developer") {
			continue;
		}
		visitChatContent(message["content"], visitor);
	}
	return texts;
}

/**
 * 把一条 chat 消息追加到 Gemini contents，相邻同角色消息合并成一段。
 * @param message - chat 消息
 * @param contents - 已累积的 Gemini contents
 * @param toolNames - 调用 ID 到函数名的映射
 */
function appendChatMessage(message: Record<string, unknown>, contents: Record<string, unknown>[], toolNames: Map<string, string>): void {
	const role = stringAt(message, "role") ?? "user";
	if (role !== "tool" && role !== "user" && role !== "assistant") {
		return;
	}
	const parts = role === "tool" ? toolResultPartsOf(message, toolNames) : messagePartsOf(message, role, toolNames);
	if (parts.length === 0) {
		return;
	}
	const geminiRole = role === "assistant" ? "model" : "user";
	const previous = contents.at(-1);
	const previousParts = arrayAt(previous, "parts");
	if (previous !== undefined && previous["role"] === geminiRole && previousParts !== undefined) {
		previous["parts"] = [...previousParts, ...parts];
		return;
	}
	contents.push({ role: geminiRole, parts: parts });
}

/**
 * 解码 chat 的 tool_choice。
 * @param value - tool_choice 字段
 */
function decodeToolChoice(value: unknown): { mode: ToolChoiceMode; name?: string; allowedNames?: string[] } | undefined {
	if (typeof value === "string") {
		switch (value) {
			case "auto":
			case "none":
			case "required":
				return { mode: value };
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
			return { mode: "auto" };
		case "none":
			return { mode: "none" };
		case "required":
		case "any":
			return { mode: "required" };
		case "function":
		case "tool": {
			const name = stringAt(recordAt(record, "function"), "name") ?? stringAt(record, "name");
			return name === undefined ? undefined : { mode: "tool", name: name };
		}
		case "allowed_tools": {
			const allowed = recordAt(record, "allowed_tools") ?? record;
			const names: string[] = [];
			for (const tool of asRecordArray(arrayAt(allowed, "tools"))) {
				const name = stringAt(recordAt(tool, "function"), "name") ?? stringAt(tool, "name");
				if (name !== undefined) {
					names.push(name);
				}
			}
			const mode = stringAt(allowed, "mode");
			return {
				mode: mode === "required" || mode === "any" ? "required" : "auto",
				allowedNames: names,
			};
		}
		default:
			return undefined;
	}
}

/**
 * 把 chat 的 tool_choice 写成 Gemini 的 toolConfig。
 * @param choice - 已解码的工具选择
 */
function toolConfigOf(
	choice: { mode: ToolChoiceMode; name?: string; allowedNames?: string[] } | undefined,
): Record<string, unknown> | undefined {
	if (choice === undefined) {
		return undefined;
	}
	if (choice.mode === "none") {
		return { functionCallingConfig: { mode: "NONE" } };
	}
	if (choice.mode === "required" || choice.mode === "tool") {
		const allowed =
			choice.mode === "tool" && choice.name !== undefined
				? [choice.name]
				: choice.allowedNames === undefined
					? undefined
					: [...choice.allowedNames];
		return {
			functionCallingConfig: {
				mode: "ANY",
				...(allowed === undefined || allowed.length === 0 ? {} : { allowedFunctionNames: allowed }),
			},
		};
	}
	if (choice.allowedNames !== undefined && choice.allowedNames.length === 0) {
		// 允许列表为空等于不允许调用任何函数，Gemini 用 NONE 表达。
		return { functionCallingConfig: { mode: "NONE" } };
	}
	return { functionCallingConfig: { mode: "AUTO" } };
}

/**
 * 把 chat 的 tools 写成 Gemini 的 functionDeclarations。
 * @param value - tools 字段
 * @param allowedNames - 只保留这些函数名；undefined 表示不过滤
 */
function toolDeclarationsOf(value: unknown, allowedNames: string[] | undefined): Record<string, unknown>[] {
	const declarations: Record<string, unknown>[] = [];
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
		if (allowedNames !== undefined && !allowedNames.includes(name)) {
			continue;
		}
		const parameters = recordAt(fn, "parameters", "parametersJsonSchema", "input_schema");
		const description = stringAt(fn, "description");
		declarations.push({
			name: name,
			...(description === undefined ? {} : { description: description }),
			// Gemini 要求函数必须声明参数结构；chat 里省略 parameters 表示无参数。
			parameters: parameters === undefined ? { type: "object", properties: {} } : parameters,
		});
	}
	return declarations.length === 0 ? [] : [{ functionDeclarations: declarations }];
}

/**
 * 归一化 chat 的 stop 字段为结束序列列表。
 * @param value - stop 字段
 */
function stopSequencesOf(value: unknown): string[] {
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
 * 把 chat 的采样参数、结构化输出与思考预算收进 generationConfig。
 * @param body - chat 请求体
 */
function generationConfigOf(body: Record<string, unknown>): Record<string, unknown> {
	const config: Record<string, unknown> = {};
	const maxTokens = numberAt(body, "max_tokens", "max_completion_tokens");
	if (maxTokens !== undefined) {
		config["maxOutputTokens"] = maxTokens;
	}
	const temperature = numberAt(body, "temperature");
	if (temperature !== undefined) {
		config["temperature"] = temperature;
	}
	const topP = numberAt(body, "top_p");
	if (topP !== undefined) {
		config["topP"] = topP;
	}
	const topK = numberAt(body, "top_k");
	if (topK !== undefined) {
		config["topK"] = topK;
	}
	const stop = stopSequencesOf(body["stop"]);
	if (stop.length > 0) {
		config["stopSequences"] = stop;
	}
	const seed = numberAt(body, "seed");
	if (seed !== undefined) {
		config["seed"] = seed;
	}
	const presencePenalty = numberAt(body, "presence_penalty");
	if (presencePenalty !== undefined) {
		config["presencePenalty"] = presencePenalty;
	}
	const frequencyPenalty = numberAt(body, "frequency_penalty");
	if (frequencyPenalty !== undefined) {
		config["frequencyPenalty"] = frequencyPenalty;
	}
	const format = asRecord(body["response_format"]);
	const formatType = stringAt(format, "type");
	if (formatType === "json_object") {
		config["responseMimeType"] = "application/json";
	} else if (formatType === "json_schema") {
		config["responseMimeType"] = "application/json";
		// chat 的 json_schema 可以内嵌一层定义；Gemini 只认 schema 本体，name 与 strict 没有对应字段。
		const nested = recordAt(format, "json_schema") ?? format;
		const schema = nested?.["schema"];
		if (schema !== undefined) {
			config["responseSchema"] = schema;
		}
	}
	const reasoning = reasoningConfigOf(body);
	if (reasoning !== undefined) {
		config["thinkingConfig"] = reasoning;
	}
	return config;
}

/**
 * 把 chat 的 reasoning_effort、reasoning.effort、thinking.type 与 thinking.budget_tokens
 * 折算成 Gemini 的 thinkingConfig。
 * @param body - chat 请求体
 */
function reasoningConfigOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
	const effort = stringAt(body, "reasoning_effort") ?? stringAt(recordAt(body, "reasoning"), "effort");
	const thinking = recordAt(body, "thinking");
	const thinkingType = stringAt(thinking, "type");
	const budgetTokens = numberAt(thinking, "budget_tokens");
	if (effort === undefined && thinkingType === undefined && budgetTokens === undefined) {
		return undefined;
	}
	// disabled 表示明确关闭，enabled 或给出预算表示开启；三者同时出现时以「开启」为准，
	// 因为调用方既然给了预算就是想让模型思考，丢掉预算比丢掉开关更违背意图。
	const enabled = thinkingType === "enabled" || budgetTokens !== undefined ? true : thinkingType === "disabled" ? false : undefined;
	const budget = budgetTokens ?? (effort === undefined ? undefined : EFFORT_TO_BUDGET[effort.toLowerCase()]);
	return {
		...(enabled === false ? { thinkingBudget: 0 } : {}),
		...(budget === undefined || enabled === false ? {} : { thinkingBudget: budget }),
		...(enabled === false ? {} : { includeThoughts: true }),
	};
}

/**
 * 把 chat 请求体翻译成 Gemini 请求体。
 * @param body - chat 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const result: Record<string, unknown> = {
		// Gemini 的 REST 接口不接受 models/ 前缀，这里沿用旧管线的去前缀处理。
		model: context.upstreamModel.replace(/^models\//, ""),
	};
	const systemTexts = systemTextsOf(body);
	if (systemTexts.length > 0) {
		result["systemInstruction"] = { parts: systemTexts.map((text) => ({ text: text })) };
	}
	const contents: Record<string, unknown>[] = [];
	const toolNames = new Map<string, string>();
	for (const message of asRecordArray(body["messages"])) {
		appendChatMessage(message, contents, toolNames);
	}
	if (contents.length === 0) {
		// 上游要求 contents 非空，空对话补一条空用户消息。
		contents.push({ role: "user", parts: [{ text: "" }] });
	}
	result["contents"] = contents;
	const choice = decodeToolChoice(body["tool_choice"]);
	// AUTO 模式带着允许列表时，Gemini 只能用「只声明允许的函数」来收窄范围。
	const declarations = toolDeclarationsOf(body["tools"], choice?.mode === "auto" ? choice.allowedNames : undefined);
	if (declarations.length > 0) {
		result["tools"] = declarations;
	}
	const toolConfig = toolConfigOf(choice);
	if (toolConfig !== undefined) {
		result["toolConfig"] = toolConfig;
	}
	const generationConfig = generationConfigOf(body);
	if (Object.keys(generationConfig).length > 0) {
		result["generationConfig"] = generationConfig;
	}
	return result;
};
