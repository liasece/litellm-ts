/**
 * Gemini generateContent 请求体 → OpenAI Responses 请求体。
 *
 * Gemini 用 `contents[].parts` 表达一轮对话：文本、`inlineData`/`fileData` 媒体、
 * `functionCall`、`functionResponse` 都平铺在同一层；Responses 则要求把助手文本与
 * 函数调用写成独立的 input 项，把函数结果写成 `function_call_output`。因此这里先按
 * Gemini 的角色把相邻同角色内容归成一块（Gemini 客户端会拆成多条 contents），再把每一块
 * 直接展开成 Responses 的 input 项，不构造任何跨协议的中间请求。
 *
 * 取舍说明：
 * - Gemini 的 `functionCall` 没有稳定 ID，而 `functionResponse` 通常只带工具名，所以按名字
 *   记录调用 ID 供结果配对；配对不上的历史结果降级成普通用户消息，因为 Responses 会拒绝
 *   没有对应 function_call 的 function_call_output。
 * - Gemini 的思考片段可以写成 Responses 的 reasoning 项，但工具调用上的 `thoughtSignature`
 *   在 function_call 里没有字段可放，只能丢弃；这是本方向唯一的签名损失。
 * - `thinkingConfig.thinkingBudget` 只能映射成 Responses 的 `reasoning.effort` 档位，
 *   `includeThoughts`、`safetySettings`、`stopSequences`、`topK`、候选数量等字段在 Responses
 *   请求里没有对应写法，只能丢弃，这与旧管线一致。
 * - 结构化输出统一写成 `text.format`：Gemini 的 `responseSchema` 没有名字，补缺省名
 *   `structured_output`；`strict` 按 schema 是否满足严格模式形态决定，否则上游会 400。
 * - Gemini 请求体没有顶层流式开关（流式由 URL 区分），所以 Responses 的 `stream` 始终为
 *   false；这是旧管线的既有行为，重构不改写。
 */

import type { RequestTranslator } from "../../types";
import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { isStrictJsonSchemaCompatible, stringifyArguments } from "../../shared/json";

/** Gemini 的 inlineData/fileData 归一成 Responses 能写的地址与类别。 */
interface GeminiMediaPiece {
	/** 片段类型。 */
	readonly kind: "media";
	/** data URL 或远程地址，写进 image_url 或 file_data。 */
	readonly url: string;
	/** 是否为图片，决定写 input_image 还是 input_file。 */
	readonly isImage: boolean;
}

/** 一次 functionCall。 */
interface GeminiFunctionCallPiece {
	/** 片段类型。 */
	readonly kind: "functionCall";
	/** 调用 ID。 */
	readonly id: string;
	/** 工具名。 */
	readonly name: string;
	/** 参数 JSON 字符串。 */
	readonly argumentsJson: string;
}

/** 一次 functionResponse。 */
interface GeminiFunctionResponsePiece {
	/** 片段类型。 */
	readonly kind: "functionResponse";
	/** 配对的调用 ID。 */
	readonly id: string;
	/** 结果文本。 */
	readonly text: string;
	/** 结果里附带的媒体。 */
	readonly media: readonly GeminiMediaPiece[];
}

/** 一个 Gemini part 里能翻译到 Responses 的内容。 */
type GeminiPiece =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "thought"; readonly text: string; readonly thoughtSignature?: string }
	| GeminiMediaPiece
	| GeminiFunctionCallPiece
	| GeminiFunctionResponsePiece;

/** 一组同角色内容，对应一条 Responses 输入消息的来源。 */
interface GeminiBlock {
	/** 角色。 */
	readonly role: "user" | "assistant";
	/** 片段，保持原始顺序。 */
	readonly pieces: GeminiPiece[];
}

/**
 * 读取 Gemini part 里的 inlineData/fileData。
 * @param part - Gemini part
 */
function mediaOf(part: Record<string, unknown>): GeminiMediaPiece | undefined {
	const inline = recordAt(part, "inlineData");
	if (inline !== undefined) {
		const mimeType = stringAt(inline, "mimeType") ?? "image/png";
		const data = stringAt(inline, "data") ?? "";
		return { kind: "media", url: `data:${mimeType};base64,${data}`, isImage: mimeType.startsWith("image/") };
	}
	const fileData = recordAt(part, "fileData");
	if (fileData !== undefined) {
		const mimeType = stringAt(fileData, "mimeType") ?? "application/octet-stream";
		const fileUri = stringAt(fileData, "fileUri");
		if (fileUri !== undefined) {
			return { kind: "media", url: fileUri, isImage: mimeType.startsWith("image/") };
		}
	}
	return undefined;
}

/**
 * 解码一个 Gemini part。
 * @param part - Gemini part
 * @param callIds - 工具名到调用 ID 的映射，用于 functionResponse 配对
 */
function convertPart(part: Record<string, unknown>, callIds: Map<string, string>): GeminiPiece | undefined {
	const text = stringAt(part, "text");
	if (text !== undefined) {
		if (booleanAt(part, "thought") === true) {
			const signature = stringAt(part, "thoughtSignature");
			return text.length > 0 || signature !== undefined
				? { kind: "thought", text: text, ...(signature === undefined ? {} : { thoughtSignature: signature }) }
				: undefined;
		}
		return text.length > 0 ? { kind: "text", text: text } : undefined;
	}
	const media = mediaOf(part);
	if (media !== undefined) {
		return media;
	}
	const functionCall = recordAt(part, "functionCall");
	if (functionCall !== undefined) {
		const name = stringAt(functionCall, "name") ?? "";
		if (name.length === 0) {
			return undefined;
		}
		const id = stringAt(functionCall, "id") ?? generateId("call");
		// Gemini 的结果回传只认工具名，按名字记住调用 ID 才能在下面还原配对关系。
		callIds.set(name, id);
		// 工具调用上的 thoughtSignature 在 Responses 的 function_call 里没有字段可放，只能丢弃。
		return {
			kind: "functionCall",
			id: id,
			name: name,
			argumentsJson: stringifyArguments(functionCall["args"]),
		};
	}
	const functionResponse = recordAt(part, "functionResponse");
	if (functionResponse !== undefined) {
		return convertFunctionResponse(functionResponse, callIds);
	}
	// executableCode、codeExecutionResult 等内建能力在 Responses 里没有对应项，安全丢弃。
	return undefined;
}

/**
 * 解码一个 Gemini functionResponse。
 * @param functionResponse - functionResponse 字段
 * @param callIds - 工具名到调用 ID 的映射
 */
function convertFunctionResponse(functionResponse: Record<string, unknown>, callIds: Map<string, string>): GeminiFunctionResponsePiece {
	const name = stringAt(functionResponse, "name") ?? "";
	const id = stringAt(functionResponse, "id") ?? callIds.get(name) ?? generateId("call");
	const response = functionResponse["response"];
	const responseRecord = asRecord(response);
	let text: string;
	if (typeof response === "string") {
		text = response;
	} else if (responseRecord === undefined) {
		text = stringifyArguments(response);
	} else {
		// Responses 没有结构化的工具结果字段，取结果对象里最像输出的那个键；都没有时退回整个 JSON。
		text = stringAt(responseRecord, "result", "output", "content", "error") ?? stringifyArguments(response);
	}
	const media: GeminiMediaPiece[] = [];
	for (const nested of asRecordArray(functionResponse["parts"])) {
		const nestedMedia = mediaOf(nested);
		if (nestedMedia !== undefined) {
			media.push(nestedMedia);
		}
	}
	return { kind: "functionResponse", id: id, text: text, media: media };
}

/**
 * 合并相邻文本片段；空的文本片段直接丢弃。
 * @param pieces - 内容片段
 */
function mergeAdjacentText(pieces: readonly GeminiPiece[]): GeminiPiece[] {
	const merged: GeminiPiece[] = [];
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
 * 把媒体片段写成 Responses 的图片或文件项。
 * @param media - 媒体片段
 */
function mediaContent(media: GeminiMediaPiece): Record<string, unknown> {
	return media.isImage ? { type: "input_image", image_url: media.url } : { type: "input_file", file_data: media.url };
}

/**
 * 把一个工具结果写成 function_call_output；配对不上时降级成普通用户消息。
 * @param piece - 工具结果
 * @param seenCallIds - 已经出现过的调用 ID
 */
function toolOutputItem(piece: GeminiFunctionResponsePiece, seenCallIds: Set<string>): Record<string, unknown> {
	const content: Record<string, unknown>[] = [{ type: "input_text", text: piece.text }];
	for (const media of piece.media) {
		content.push(mediaContent(media));
	}
	const output = piece.media.length === 0 ? piece.text : content;
	if (seenCallIds.has(piece.id)) {
		return { type: "function_call_output", call_id: piece.id, output: output };
	}
	return { type: "message", role: "user", content: content };
}

/**
 * 把一组同角色内容展开成 Responses 输入项。
 * @param block - 一组同角色内容
 * @param items - 输出输入项
 * @param seenCallIds - 已经出现过的调用 ID
 */
function appendBlock(block: GeminiBlock | undefined, items: Record<string, unknown>[], seenCallIds: Set<string>): void {
	if (block === undefined) {
		return;
	}
	if (block.role === "assistant") {
		for (const piece of mergeAdjacentText(block.pieces)) {
			switch (piece.kind) {
				case "text": {
					items.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: piece.text }] });
					break;
				}
				case "thought": {
					items.push({
						type: "reasoning",
						summary: piece.text.length === 0 ? [] : [{ type: "summary_text", text: piece.text }],
						...(piece.thoughtSignature === undefined ? {} : { encrypted_content: piece.thoughtSignature }),
					});
					break;
				}
				case "functionCall": {
					seenCallIds.add(piece.id);
					items.push({ type: "function_call", call_id: piece.id, name: piece.name, arguments: piece.argumentsJson });
					break;
				}
				case "media": {
					items.push({ type: "message", role: "assistant", content: [mediaContent(piece)] });
					break;
				}
				default: {
					// functionResponse 出现在 model 角色里时没有可写的项，旧管线同样丢弃。
					break;
				}
			}
		}
		return;
	}
	// Responses 要求一段消息里的函数结果单独成项，而且必须排在普通内容之前。
	const toolOutputs: Record<string, unknown>[] = [];
	const content: Record<string, unknown>[] = [];
	for (const piece of block.pieces) {
		if (piece.kind === "functionResponse") {
			toolOutputs.push(toolOutputItem(piece, seenCallIds));
		} else if (piece.kind === "text") {
			content.push({ type: "input_text", text: piece.text });
		} else if (piece.kind === "media") {
			content.push(mediaContent(piece));
		}
		// user 角色里的 thought/functionCall 在 Responses 里没有位置，旧管线同样不写。
	}
	items.push(...toolOutputs);
	if (content.length > 0) {
		items.push({ type: "message", role: "user", content: content });
	}
}

/**
 * 把 Gemini contents 展开成 Responses input。
 * @param value - contents 字段
 */
function convertContents(value: unknown): Record<string, unknown>[] {
	const items: Record<string, unknown>[] = [];
	const callIds = new Map<string, string>();
	const seenCallIds = new Set<string>();
	let block: GeminiBlock | undefined;
	for (const content of asRecordArray(value)) {
		const role = stringAt(content, "role") === "model" ? "assistant" : "user";
		const pieces: GeminiPiece[] = [];
		for (const part of asRecordArray(content["parts"])) {
			const piece = convertPart(part, callIds);
			if (piece !== undefined) {
				pieces.push(piece);
			}
		}
		if (pieces.length === 0) {
			continue;
		}
		if (block !== undefined && block.role === role) {
			block.pieces.push(...pieces);
			continue;
		}
		appendBlock(block, items, seenCallIds);
		block = { role: role, pieces: pieces };
	}
	appendBlock(block, items, seenCallIds);
	return items;
}

/**
 * 汇总 systemInstruction 里的文本。
 *
 * Responses 只有一段 `instructions` 字符串，Gemini 的 systemInstruction 又允许放媒体与
 * 思考片段；非文本片段没有对应写法，旧管线同样只取纯文本。
 * @param body - Gemini 请求体
 */
function systemInstructionTexts(body: Record<string, unknown>): string[] {
	const value = body["systemInstruction"] ?? body["system_instruction"];
	if (typeof value === "string") {
		return value.length > 0 ? [value] : [];
	}
	const record = asRecord(value);
	if (record === undefined) {
		return [];
	}
	const texts: string[] = [];
	for (const part of asRecordArray(record["parts"])) {
		const text = stringAt(part, "text");
		if (text === undefined || text.length === 0) {
			continue;
		}
		if (booleanAt(part, "thought") === true) {
			continue;
		}
		texts.push(text);
	}
	return texts;
}

/**
 * 安全解析 JSON 字符串。
 * @param text - JSON 文本
 */
function safeJsonParse(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * 把 Gemini functionDeclarations 写成 Responses tools。
 * @param value - tools 字段
 */
function convertTools(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		for (const declaration of asRecordArray(raw["functionDeclarations"] ?? raw["function_declarations"])) {
			const name = stringAt(declaration, "name");
			if (name === undefined || name.length === 0) {
				continue;
			}
			const rawParameters = declaration["parameters"] ?? declaration["parametersJsonSchema"];
			let parameters = recordAt(declaration, "parameters", "parametersJsonSchema");
			if (typeof rawParameters === "string") {
				parameters = asRecord(safeJsonParse(rawParameters)) ?? parameters;
			}
			const description = stringAt(declaration, "description");
			tools.push({
				type: "function",
				name: name,
				...(description === undefined ? {} : { description: description }),
				parameters: parameters === undefined ? { type: "object", properties: {} } : parameters,
			});
		}
	}
	return tools;
}

/**
 * 把 Gemini toolConfig 写成 Responses tool_choice。
 *
 * Gemini 用 ANY/AUTO/NONE 表示模式，用 allowedFunctionNames 限定范围；Responses 除了三种
 * 字符串模式，限定范围只能写成 allowed_tools 对象。
 * @param value - toolConfig 字段
 */
function convertToolChoice(value: unknown): unknown {
	const toolConfig = asRecord(value);
	const config = recordAt(toolConfig, "functionCallingConfig") ?? toolConfig;
	if (config === undefined) {
		return undefined;
	}
	const mode = stringAt(config, "mode")?.toUpperCase();
	const allowedNames: string[] = [];
	for (const name of Array.isArray(config["allowedFunctionNames"]) ? config["allowedFunctionNames"] : []) {
		if (typeof name === "string") {
			allowedNames.push(name);
		}
	}
	if (mode === "NONE") {
		return "none";
	}
	if (mode === "ANY") {
		return allowedNames.length === 0
			? "required"
			: {
					type: "allowed_tools",
					allowed_tools: {
						mode: "required",
						tools: allowedNames.map((name) => ({ type: "function", name: name })),
					},
				};
	}
	if (mode === "AUTO") {
		return allowedNames.length === 0
			? "auto"
			: {
					type: "allowed_tools",
					allowed_tools: {
						mode: "auto",
						tools: allowedNames.map((name) => ({ type: "function", name: name })),
					},
				};
	}
	return undefined;
}

/**
 * 把 token 预算换算成 Responses 的 effort 档位。
 * @param budget - Gemini thinkingBudget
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
 * 把 Gemini thinkingConfig 写成 Responses reasoning。
 *
 * Gemini 给的是 token 预算，Responses 只收档位，所以只能做一次有损换算；thinkingLevel
 * 本身就是档位，优先使用。
 * @param config - generationConfig
 */
function convertReasoning(config: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const thinking = recordAt(config, "thinkingConfig") ?? recordAt(config, "thinking_config");
	const budget = numberAt(thinking, "thinkingBudget", "thinking_budget");
	const level = stringAt(thinking, "thinkingLevel", "thinking_level");
	if (budget === undefined && level === undefined) {
		return undefined;
	}
	const effort = level === undefined ? (budget === undefined ? undefined : budgetToEffort(budget)) : level.toLowerCase();
	return effort === undefined ? undefined : { effort: effort };
}

/**
 * 把 Gemini 的 responseMimeType/responseSchema 写成 Responses text.format。
 *
 * Gemini 的 schema 没有名字，而 Responses 的 `text.format.name` 必填，缺名上游直接报
 * `Missing required parameter: 'text.format.name'`；`strict` 省略时上游按严格模式校验，
 * schema 只要有一个对象节点没把属性列全就 400，所以按 schema 形态显式给出。
 * @param config - generationConfig
 */
function convertTextFormat(config: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const mimeType = stringAt(config, "responseMimeType");
	const schema = config?.["responseSchema"] ?? config?.["responseJsonSchema"];
	if (mimeType !== "application/json" && schema === undefined) {
		return undefined;
	}
	if (schema === undefined) {
		return { type: "json_object" };
	}
	return {
		type: "json_schema",
		name: "structured_output",
		schema: schema,
		strict: isStrictJsonSchemaCompatible(schema),
	};
}

/**
 * 把 Gemini 请求体翻译成 Responses 请求体。
 * @param body - Gemini 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const config = recordAt(body, "generationConfig") ?? recordAt(body, "generation_config");
	const input = convertContents(body["contents"]);
	const result: Record<string, unknown> = {
		model: context.upstreamModel,
	};
	const instructions = systemInstructionTexts(body).join("\n\n");
	if (instructions.length > 0) {
		result["instructions"] = instructions;
	}
	result["input"] = input.length > 0 ? input : [{ type: "message", role: "user", content: [{ type: "input_text", text: "" }] }];
	const tools = convertTools(body["tools"]);
	if (tools.length > 0) {
		result["tools"] = tools;
	}
	const toolChoice = convertToolChoice(body["toolConfig"]);
	if (toolChoice !== undefined) {
		result["tool_choice"] = toolChoice;
	}
	const maxOutputTokens = numberAt(config, "maxOutputTokens", "max_output_tokens");
	if (maxOutputTokens !== undefined) {
		result["max_output_tokens"] = maxOutputTokens;
	}
	const temperature = numberAt(config, "temperature");
	if (temperature !== undefined) {
		result["temperature"] = temperature;
	}
	const topP = numberAt(config, "topP", "top_p");
	if (topP !== undefined) {
		result["top_p"] = topP;
	}
	// Gemini 的流式由 URL 区分，请求体里没有 stream；Responses 需要显式字段，旧管线固定写 false。
	result["stream"] = false;
	const reasoning = convertReasoning(config);
	if (reasoning !== undefined) {
		result["reasoning"] = reasoning;
	}
	const format = convertTextFormat(config);
	if (format !== undefined) {
		result["text"] = { format: format };
	}
	return result;
};
