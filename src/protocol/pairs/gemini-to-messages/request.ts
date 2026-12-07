/**
 * Gemini → Anthropic Messages 请求转换。
 *
 * 两边对一次对话的组织方式不同：Gemini 把系统提示单独放在 systemInstruction，之后只有
 * user/model 两种角色的 contents；Messages 把系统提示提升到顶层 system，对话放在
 * messages 里，并要求工具调用与工具结果成对出现。下面按旧的协议转换管线逐字段复刻，
 * 取舍如下。
 *
 * 消息结构：Gemini 的 contents 允许相邻同角色分段，Messages 不区分「分段」，所以相邻
 * 同角色内容合并成一条消息；解码后没有任何可翻译内容的分段会被忽略，也不参与合并。
 *
 * 工具调用：Gemini 的 functionCall 只有 name 和 args，回填历史时靠 functionResponse
 * 的 name 关联调用；Messages 的 tool_use 必须带 id，tool_result 用 tool_use_id 指回
 * 该 id，而且上游会直接拒绝孤立 tool_result。因此缺 id 的调用要补 id，并按出现顺序
 * 维护 name→id 映射回填 functionResponse；结果早于对应调用、或根本找不到调用时，只能
 * 退化成普通文本，否则上游返回 400。工具参数为空时补一个空 object schema，因为
 * Messages 的 input_schema 是必填字段。
 *
 * 思考：Gemini 用 thought:true 的 text part 加 thoughtSignature 表达思考，Messages
 * 用 thinking 块加 signature，且只有 assistant 消息能带思考块。Gemini 的
 * thinkingBudget/thinkingLevel 换算成 Messages 的 thinking.budget_tokens 时要夹在
 * [1024, max_tokens-1024] 区间，必要时抬高 max_tokens，否则 Anthropic 拒绝请求；
 * 预算为 0 表示关闭思考，此时把 temperature/top_p 放回请求体，因为 Anthropic 在思考
 * 开启时不接受采样参数。
 *
 * 用量与结束原因：请求方向没有这两类字段；stopSequences 直接映射成 stop_sequences。
 *
 * 有损取舍：candidateCount、seed、presencePenalty、frequencyPenalty、safetySettings、
 * cachedContent 在 Messages 没有对应位置，只能丢弃；responseMimeType/responseSchema
 * 没有结构化输出字段可放，按旧管线改写进一段系统提示；Gemini 的流式走独立端点，请求体
 * 里的 stream 固定为 false，是否流式由上层调用路径决定。
 */

import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, sanitizeToolId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import type { RequestTranslator } from "../../types";

/** Messages 的 max_tokens 必填，Gemini 没给时补旧管线沿用的默认值。 */
const DEFAULT_MAX_TOKENS = 32000;

/** Messages 的图片块要求 media_type；Gemini inlineData 缺 mimeType 时按 PNG 处理。 */
const DEFAULT_IMAGE_MIME_TYPE = "image/png";

/** 一段 contents 在 Messages 里归入哪条消息，以及它的内容来源。 */
interface ContentGroup {
	/** 合并目标消息的角色。 */
	role: "assistant" | "user";
	/** 归到同一角色的 contents 分段，保持原顺序。 */
	contents: Record<string, unknown>[];
}

/**
 * 把思考档位换算成 token 预算；未知档位不猜值。
 * @param effort - 归一化后的思考档位
 */
function effortToBudget(effort: string): number | undefined {
	switch (effort.toLowerCase()) {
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
 * 读取 contents 分段的 parts 数组。
 * @param content - contents 数组里的一段
 */
function partsOf(content: Record<string, unknown>): unknown[] {
	const parts = content["parts"];
	return Array.isArray(parts) ? parts : [];
}

/**
 * 把图片地址翻译成 Messages 的图片块。
 *
 * Gemini 的 inlineData 本身是 mimeType + data 两段，而 Messages 只认 data URL 或远程
 * 地址；这里先按旧管线的规则还原成 data URL 再拆分，保证含分号、逗号等异常 mimeType
 * 的输入也得到同样的结果。
 * @param url - data URL 或远程地址
 */
function imageBlock(url: string): Record<string, unknown> {
	const comma = url.indexOf(",");
	const prefix = url.slice(0, comma);
	if (url.startsWith("data:") && prefix.endsWith(";base64")) {
		return {
			type: "image",
			source: {
				type: "base64",
				media_type: url.slice(5, prefix.length - 7) || DEFAULT_IMAGE_MIME_TYPE,
				data: url.slice(comma + 1),
			},
		};
	}
	if (url.startsWith("data:")) {
		return {
			type: "image",
			source: {
				type: "base64",
				media_type: url.slice(5, comma).split(";")[0] || DEFAULT_IMAGE_MIME_TYPE,
				data: url.slice(comma + 1),
			},
		};
	}
	return { type: "image", source: { type: "url", url: url } };
}

/**
 * 把文档地址翻译成 Messages 的文档块。
 * @param url - data URL 或远程地址
 */
function documentBlock(url: string): Record<string, unknown> {
	if (url.startsWith("data:")) {
		const comma = url.indexOf(",");
		const header = url.slice(5, comma);
		const mediaType = header.endsWith(";base64") ? header.slice(0, -7) : (header.split(";")[0] ?? "application/pdf");
		return { type: "document", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) } };
	}
	return { type: "document", source: { type: "url", url: url } };
}

/**
 * 把 Gemini 的 inlineData/fileData 直接翻译成 Messages 的图片或文档块。
 *
 * 返回 undefined 表示这个 part 不是可翻译的媒体（例如 fileData 缺 fileUri），调用方要
 * 当作「没有内容」继续看后面的字段。
 * @param part - Gemini part
 */
function mediaBlock(part: Record<string, unknown>): Record<string, unknown> | undefined {
	const inline = recordAt(part, "inlineData");
	if (inline !== undefined) {
		const mimeType = stringAt(inline, "mimeType") ?? DEFAULT_IMAGE_MIME_TYPE;
		const data = stringAt(inline, "data") ?? "";
		const url = `data:${mimeType};base64,${data}`;
		return mimeType.startsWith("image/") ? imageBlock(url) : documentBlock(url);
	}
	const fileData = recordAt(part, "fileData");
	if (fileData !== undefined) {
		const mimeType = stringAt(fileData, "mimeType") ?? "application/octet-stream";
		const fileUri = stringAt(fileData, "fileUri");
		if (fileUri !== undefined) {
			return mimeType.startsWith("image/") ? imageBlock(fileUri) : documentBlock(fileUri);
		}
	}
	return undefined;
}

/**
 * 判断一个 Gemini part 能否翻译出内容。
 *
 * 判断顺序必须和解码一致：text 优先于媒体，媒体优先于工具字段；全空的 part 不产生
 * 内容，也就不应打断相邻文本的合并。
 * @param part - Gemini part
 */
function partDecodes(part: Record<string, unknown>): boolean {
	const text = stringAt(part, "text");
	if (text !== undefined) {
		if (booleanAt(part, "thought") === true) {
			return text.length > 0 || stringAt(part, "thoughtSignature") !== undefined;
		}
		return text.length > 0;
	}
	if (recordAt(part, "inlineData") !== undefined) {
		return true;
	}
	const fileData = recordAt(part, "fileData");
	if (fileData !== undefined && stringAt(fileData, "fileUri") !== undefined) {
		return true;
	}
	const functionCall = recordAt(part, "functionCall");
	if (functionCall !== undefined) {
		return (stringAt(functionCall, "name") ?? "").length > 0;
	}
	return recordAt(part, "functionResponse") !== undefined;
}

/**
 * 把 systemInstruction 直接翻译成 Messages 的 system 块。
 *
 * 系统提示只保留文本与附件；Gemini 的思考与工具字段在 system 里没有语义，Messages 的
 * system 也只有文本和文档块可放，因此直接忽略。
 * @param value - systemInstruction 字段
 */
function systemBlocks(value: unknown): Record<string, unknown>[] {
	const instruction = asRecord(value);
	if (instruction === undefined) {
		return typeof value === "string" && value.length > 0 ? [{ type: "text", text: value }] : [];
	}
	const blocks: Record<string, unknown>[] = [];
	for (const raw of partsOf(instruction)) {
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		const text = stringAt(part, "text");
		if (text !== undefined) {
			if (booleanAt(part, "thought") !== true && text.length > 0) {
				blocks.push({ type: "text", text: text });
			}
			continue;
		}
		const media = mediaBlock(part);
		if (media !== undefined) {
			blocks.push(media);
		}
	}
	return blocks;
}

/**
 * 把 Gemini functionResponse 翻译成 Messages 的 tool_result 块。
 *
 * 结果内容优先取 response 里的字符串字段，否则整体序列化；附件跟在文本后面。找不到
 * 对应调用时退化成普通文本与附件，因为 Anthropic 会拒绝没有 tool_use 的 tool_result。
 * @param functionResponse - functionResponse 字段
 * @param callId - 对应工具调用 ID
 * @param seenToolIds - 全部 assistant 工具调用 ID
 * @param emittedToolResults - 已输出的工具结果 ID，避免重复
 */
function functionResponseBlocks(
	functionResponse: Record<string, unknown>,
	callId: string,
	seenToolIds: ReadonlySet<string>,
	emittedToolResults: Set<string>,
): Record<string, unknown>[] | undefined {
	if (emittedToolResults.has(callId)) {
		return undefined;
	}
	const response = functionResponse["response"];
	const responseRecord = asRecord(response);
	const text =
		typeof response === "string"
			? response
			: responseRecord === undefined
				? stringifyArguments(response)
				: (stringAt(responseRecord, "result", "output", "content", "error") ?? stringifyArguments(response));
	const media: Record<string, unknown>[] = [];
	for (const nested of asRecordArray(functionResponse["parts"])) {
		const block = mediaBlock(nested);
		if (block !== undefined) {
			media.push(block);
		}
	}
	if (!seenToolIds.has(callId)) {
		return [{ type: "text", text: text }, ...media];
	}
	emittedToolResults.add(callId);
	const isError = responseRecord !== undefined && (responseRecord["error"] !== undefined || responseRecord["success"] === false);
	const errorFlag = isError ? { is_error: true } : {};
	if (media.length === 0) {
		return [{ type: "tool_result", tool_use_id: sanitizeToolId(callId), content: text, ...errorFlag }];
	}
	return [
		{
			type: "tool_result",
			tool_use_id: sanitizeToolId(callId),
			content: [{ type: "text", text: text }, ...media],
			...errorFlag,
		},
	];
}

/**
 * 把 Gemini functionDeclarations 翻译成 Messages 的 tools。
 * @param value - tools 字段
 */
function toolDefinitions(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		const declarations = raw["functionDeclarations"] ?? raw["function_declarations"];
		for (const declaration of asRecordArray(declarations)) {
			const name = stringAt(declaration, "name");
			if (name === undefined || name.length === 0) {
				continue;
			}
			let parameters = recordAt(declaration, "parameters", "parametersJsonSchema");
			const rawParameters = declaration["parameters"] ?? declaration["parametersJsonSchema"];
			if (typeof rawParameters === "string") {
				parameters = asRecord(safeJsonParse(rawParameters)) ?? parameters;
			}
			const description = stringAt(declaration, "description");
			tools.push({
				name: name,
				...(description === undefined ? {} : { description: description }),
				input_schema: parameters ?? { type: "object", properties: {} },
			});
		}
	}
	return tools;
}

/**
 * 解析 JSON 文本；非法 JSON 返回 undefined。
 * @param text - JSON 文本
 */
function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text) as unknown;
	} catch {
		return undefined;
	}
}

/**
 * 把 Gemini toolConfig 翻译成 Messages 的 tool_choice。
 *
 * Gemini 的 allowedFunctionNames 在 Messages 的 tool_choice 里没有对应位置，ANY 只能
 * 退化成 any；无法识别的 mode 直接不下发 tool_choice。
 * @param value - toolConfig 字段
 */
function toolChoice(value: unknown): Record<string, unknown> | undefined {
	const config = recordAt(asRecord(value), "functionCallingConfig") ?? asRecord(value);
	if (config === undefined) {
		return undefined;
	}
	switch (stringAt(config, "mode")?.toUpperCase()) {
		case "NONE":
			return { type: "none" };
		case "ANY":
			return { type: "any" };
		case "AUTO":
			return { type: "auto" };
		default:
			return undefined;
	}
}

/**
 * 把 Gemini 请求体翻译成 Messages 请求体。
 * @param body - Gemini 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const config = recordAt(body, "generationConfig") ?? recordAt(body, "generation_config");
	const maxTokens = numberAt(config, "maxOutputTokens", "max_output_tokens");
	const temperature = numberAt(config, "temperature");
	const topP = numberAt(config, "topP", "top_p");
	const topK = numberAt(config, "topK", "top_k");
	const stop: string[] = [];
	const rawStop = config?.["stopSequences"];
	if (Array.isArray(rawStop)) {
		for (const item of rawStop) {
			if (typeof item === "string") {
				stop.push(item);
			}
		}
	}
	const thinking = recordAt(config, "thinkingConfig") ?? recordAt(config, "thinking_config");
	const thinkingBudget = numberAt(thinking, "thinkingBudget", "thinking_budget");
	const thinkingLevel = stringAt(thinking, "thinkingLevel", "thinking_level");
	const responseSchema = config?.["responseSchema"] ?? config?.["responseJsonSchema"];
	const formatInstruction =
		responseSchema !== undefined
			? `Respond only with valid JSON that conforms to this JSON schema:\n${JSON.stringify(responseSchema)}`
			: stringAt(config, "responseMimeType") === "application/json"
				? "Respond only with a single valid JSON object."
				: undefined;

	const contents = asRecordArray(body["contents"]);
	const groups: ContentGroup[] = [];
	const resolvedCallIds = new Map<Record<string, unknown>, string>();
	const callIdByName = new Map<string, string>();
	const seenToolIds = new Set<string>();
	for (const content of contents) {
		const role: "assistant" | "user" = stringAt(content, "role") === "model" ? "assistant" : "user";
		let decodable = false;
		for (const raw of partsOf(content)) {
			const part = asRecord(raw);
			if (part === undefined) {
				continue;
			}
			if (partDecodes(part)) {
				decodable = true;
			}
			// 工具 ID 必须按 contents 出现顺序解析：结果只认它之前出现过的同名调用。
			if (stringAt(part, "text") !== undefined) {
				continue;
			}
			if (recordAt(part, "inlineData") !== undefined) {
				continue;
			}
			const fileData = recordAt(part, "fileData");
			if (fileData !== undefined && stringAt(fileData, "fileUri") !== undefined) {
				continue;
			}
			const functionCall = recordAt(part, "functionCall");
			if (functionCall !== undefined) {
				const name = stringAt(functionCall, "name") ?? "";
				if (name.length === 0) {
					continue;
				}
				const id = stringAt(functionCall, "id") ?? generateId("call");
				callIdByName.set(name, id);
				resolvedCallIds.set(part, id);
				if (role === "assistant") {
					seenToolIds.add(id);
				}
				continue;
			}
			const functionResponse = recordAt(part, "functionResponse");
			if (functionResponse !== undefined) {
				const name = stringAt(functionResponse, "name") ?? "";
				resolvedCallIds.set(part, stringAt(functionResponse, "id") ?? callIdByName.get(name) ?? generateId("call"));
			}
		}
		if (!decodable) {
			continue;
		}
		const previous = groups.at(-1);
		if (previous !== undefined && previous.role === role) {
			previous.contents.push(content);
			continue;
		}
		groups.push({ role: role, contents: [content] });
	}

	const messages: { role: "assistant" | "user"; content: Record<string, unknown>[] }[] = [];
	const emittedToolResults = new Set<string>();
	for (const group of groups) {
		const blocks: Record<string, unknown>[] = [];
		// 相邻文本要拼成一个块：Gemini 的同一段回答可能被拆进多个 part 或多个 contents 分段。
		let openText: { block: Record<string, unknown>; text: string } | undefined;
		for (const content of group.contents) {
			for (const raw of partsOf(content)) {
				const part = asRecord(raw);
				if (part === undefined) {
					continue;
				}
				const text = stringAt(part, "text");
				if (text !== undefined) {
					const signature = stringAt(part, "thoughtSignature");
					if (booleanAt(part, "thought") === true) {
						if (text.length === 0 && signature === undefined) {
							continue;
						}
						openText = undefined;
						if (group.role === "assistant" && text.length > 0) {
							blocks.push({
								type: "thinking",
								thinking: text,
								...(signature === undefined ? {} : { signature: signature }),
							});
						}
						continue;
					}
					if (text.length === 0) {
						continue;
					}
					if (openText !== undefined) {
						openText.text += text;
						openText.block["text"] = openText.text;
						continue;
					}
					const block: Record<string, unknown> = { type: "text", text: text };
					blocks.push(block);
					openText = { block: block, text: text };
					continue;
				}
				const media = mediaBlock(part);
				if (media !== undefined) {
					openText = undefined;
					blocks.push(media);
					continue;
				}
				const functionCall = recordAt(part, "functionCall");
				if (functionCall !== undefined) {
					const name = stringAt(functionCall, "name") ?? "";
					if (name.length === 0) {
						continue;
					}
					openText = undefined;
					const callId = resolvedCallIds.get(part) ?? "";
					if (group.role === "assistant") {
						blocks.push({
							type: "tool_use",
							id: sanitizeToolId(callId),
							name: name,
							input: parseArgumentsObject(stringifyArguments(functionCall["args"])),
						});
					}
					continue;
				}
				const functionResponse = recordAt(part, "functionResponse");
				if (functionResponse !== undefined) {
					openText = undefined;
					const callId = resolvedCallIds.get(part) ?? "";
					const resultBlocks = functionResponseBlocks(functionResponse, callId, seenToolIds, emittedToolResults);
					if (resultBlocks !== undefined) {
						blocks.push(...resultBlocks);
					}
				}
			}
		}
		if (blocks.length === 0) {
			continue;
		}
		const previous = messages.at(-1);
		if (previous !== undefined && previous.role === group.role) {
			previous.content.push(...blocks);
			continue;
		}
		messages.push({ role: group.role, content: blocks });
	}
	if (messages.length === 0) {
		messages.push({ role: "user", content: [{ type: "text", text: "" }] });
	}

	const system = systemBlocks(body["systemInstruction"] ?? body["system_instruction"]);
	if (formatInstruction !== undefined) {
		system.push({ type: "text", text: formatInstruction });
	}

	const requestBody: Record<string, unknown> = {
		model: context.upstreamModel,
		max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
		messages: messages,
	};
	if (system.length > 0) {
		const only = system[0];
		requestBody["system"] =
			system.length === 1 && only !== undefined && stringAt(only, "type") === "text" ? stringAt(only, "text") : system;
	}
	const tools = toolDefinitions(body["tools"]);
	if (tools.length > 0) {
		requestBody["tools"] = tools;
	}
	const choice = toolChoice(body["toolConfig"]);
	if (choice !== undefined) {
		requestBody["tool_choice"] = choice;
	}
	if (stop.length > 0) {
		requestBody["stop_sequences"] = stop;
	}
	requestBody["stream"] = false;
	if (thinkingBudget === 0) {
		requestBody["thinking"] = { type: "disabled" };
		if (temperature !== undefined) {
			requestBody["temperature"] = temperature;
		}
		if (topP !== undefined) {
			requestBody["top_p"] = topP;
		}
	} else if (thinkingBudget !== undefined || thinkingLevel !== undefined) {
		const budget = thinkingBudget ?? (thinkingLevel === undefined ? undefined : effortToBudget(thinkingLevel.toLowerCase())) ?? 8192;
		const effectiveMax = maxTokens ?? DEFAULT_MAX_TOKENS;
		const safeBudget = Math.min(Math.max(budget, 1024), Math.max(1024, effectiveMax - 1024));
		requestBody["thinking"] = { type: "enabled", budget_tokens: safeBudget };
		if (safeBudget + 1024 > effectiveMax) {
			requestBody["max_tokens"] = safeBudget + 1024;
		}
	} else {
		if (temperature !== undefined) {
			requestBody["temperature"] = temperature;
		}
		if (topP !== undefined) {
			requestBody["top_p"] = topP;
		}
	}
	if (topK !== undefined) {
		requestBody["top_k"] = topK;
	}
	return requestBody;
};
