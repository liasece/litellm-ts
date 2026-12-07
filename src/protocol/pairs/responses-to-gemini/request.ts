/**
 * Responses 入口 → Gemini 上游的请求直转。
 *
 * 两侧的消息结构差异决定了这里的主要工作：Responses 用「输入项列表」表达一轮对话，
 * 文本、图片、文件、推理项、函数调用与函数结果各自是独立条目，且函数调用可以乱序出现；
 * Gemini 用 `contents[].parts` 表达同一轮对话，角色只有 user/model，函数结果必须按
 * `functionResponse` 放回对应调用之后。因此这里先把 Responses 输入项折叠成目标侧的消息，
 * 再在编码时按 Gemini 的规则合并相邻同角色消息、把相邻文本并成一个 part。
 *
 * 工具调用方面，Responses 的 function_call 自带 call_id，Gemini 的 functionCall 没有稳定 ID，
 * 所以调用 ID 继续原样写进 `functionCall.id`，同时用「调用 ID → 工具名」的映射把后面的
 * 函数结果还原成 Gemini 需要的 name；找不到对应调用时，函数结果降级为普通文本，这是
 * Gemini 侧唯一能表达孤立结果的形状。
 *
 * 思考内容方面，Responses 把思考放在 reasoning 项的 summary 与 encrypted_content 里，
 * Gemini 只接受带 thoughtSignature 的思考回放，而 Responses 不透传 Gemini 签名，所以历史
 * reasoning 项即使带 encrypted_content 也会被当作 Gemini 签名写回 thoughtSignature，
 * 没有签名的思考则直接丢弃，避免上游因缺签名拒绝请求。
 *
 * 用量与结束原因只在响应方向出现，请求方向只承接采样参数、思考预算与结构化输出：
 * Responses 的 reasoning.effort 在这里换算成 thinkingBudget，text.format 映射成
 * responseMimeType/responseSchema。Gemini 请求没有 stream 字段，旧管线也不改写它，
 * 因此流式与否不影响请求体形状。
 */

import type { RequestTranslator } from "../../types";
import { asRecord, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import { inlineDataOf } from "../../shared/media";

/** Responses 内容解码后直接落成的片段；text 参与相邻合并，其余是已完成的 Gemini part。 */
type ContentPiece =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "refusal"; readonly text: string }
	| { readonly kind: "media"; readonly part: Record<string, unknown> }
	| { readonly kind: "file"; readonly part: Record<string, unknown> };

/** 一条待编码消息中的片段；只有 Gemini 目标需要的形状。 */
type MessagePart =
	| ContentPiece
	| { readonly kind: "thinking"; readonly text: string; readonly signature?: string }
	| { readonly kind: "tool_call"; readonly id: string; readonly name: string; readonly arguments: string }
	| { readonly kind: "tool_result"; readonly toolCallId: string; readonly pieces: readonly ContentPiece[] };

/** 已按目标角色归类的消息。 */
interface DirectMessage {
	/** Gemini 角色。 */
	readonly role: "user" | "model";
	/** 目标片段。 */
	readonly parts: MessagePart[];
}

/** 解码后的工具定义；strict 在 Gemini 没有对应字段，直接不保留。 */
interface DirectTool {
	/** 工具名。 */
	readonly name: string;
	/** 描述。 */
	readonly description?: string;
	/** 参数 schema。 */
	readonly parameters?: Record<string, unknown>;
}

/** 解码后的工具选择。 */
interface DirectToolChoice {
	/** 模式。 */
	readonly mode: "auto" | "none" | "required" | "tool";
	/** tool 模式下的工具名。 */
	readonly name?: string;
	/** auto 模式下允许的工具名，同时决定请求里只发送哪些声明。 */
	readonly allowedNames?: readonly string[];
}

/**
 * 把 data URL 或远程地址转成 Gemini 的 inlineData/fileData。
 * @param url - 图片或文件地址
 */
function geminiFilePart(url: string): Record<string, unknown> | undefined {
	const inline = inlineDataOf(url);
	if (inline !== undefined) {
		return { inlineData: { mimeType: inline.mimeType, data: inline.data } };
	}
	if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("gs://") || url.startsWith("files/")) {
		return { fileData: { fileUri: url } };
	}
	return undefined;
}

/**
 * 解码 Responses 的 content 字段，直接产出 Gemini 目标片段。
 *
 * 与旧管线一致：文本按原顺序保留，图片/文件转成 Gemini 媒体 part，拒答保持独立文本，
 * 未知类型只要带 text 就按文本处理；无法表达的附件直接丢弃。
 * @param content - 消息 content 或函数结果 output
 */
function decodeContentPieces(content: unknown): ContentPiece[] {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [{ kind: "text", text: content }];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	const pieces: ContentPiece[] = [];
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
					pieces.push({ kind: "text", text: text });
				}
				break;
			}
			case "input_image":
			case "image_url": {
				const imageUrl = part["image_url"];
				const imageRecord = asRecord(imageUrl);
				const url = typeof imageUrl === "string" ? imageUrl : stringAt(imageRecord, "url");
				if (url !== undefined && url.length > 0) {
					const file = geminiFilePart(url);
					if (file !== undefined) {
						pieces.push({ kind: "media", part: file });
					}
				}
				break;
			}
			case "input_file": {
				const fileId = stringAt(part, "file_id");
				const fileData = stringAt(part, "file_data");
				if (fileId !== undefined) {
					pieces.push({ kind: "file", part: { fileData: { fileUri: fileId } } });
				} else if (fileData !== undefined) {
					const file = geminiFilePart(fileData);
					if (file !== undefined) {
						pieces.push({ kind: "media", part: file });
					}
				}
				break;
			}
			case "refusal": {
				const text = stringAt(part, "refusal", "text");
				if (text !== undefined && text.length > 0) {
					pieces.push({ kind: "refusal", text: text });
				}
				break;
			}
			default: {
				const text = stringAt(part, "text");
				if (text !== undefined && text.length > 0) {
					pieces.push({ kind: "text", text: text });
				}
			}
		}
	}
	return pieces;
}

/**
 * 汇总 reasoning 项的思考文本：优先 summary，缺失时退回 content。
 * @param item - responses reasoning 输入项
 */
function reasoningText(item: Record<string, unknown>): string {
	const summary = Array.isArray(item["summary"]) ? item["summary"] : [];
	const texts: string[] = [];
	for (const raw of summary) {
		const part = asRecord(raw);
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	if (texts.length === 0) {
		const content = Array.isArray(item["content"]) ? item["content"] : [];
		for (const raw of content) {
			const part = asRecord(raw);
			const text = stringAt(part, "text");
			if (text !== undefined && text.length > 0) {
				texts.push(text);
			}
		}
	}
	return texts.join("");
}

/**
 * 解码 Responses 的 tools 字段；只有 type=function 的条目会进入 Gemini 声明。
 * @param value - tools 字段
 */
function decodeTools(value: unknown): DirectTool[] {
	const tools: DirectTool[] = [];
	if (!Array.isArray(value)) {
		return tools;
	}
	for (const raw of value) {
		const record = asRecord(raw);
		if (record === undefined || stringAt(record, "type") !== "function") {
			continue;
		}
		const fn = recordAt(record, "function") ?? record;
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const description = stringAt(fn, "description");
		const parameters = recordAt(fn, "parameters", "input_schema");
		tools.push({
			name: name,
			...(description === undefined ? {} : { description: description }),
			...(parameters === undefined ? {} : { parameters: parameters }),
		});
	}
	return tools;
}

/**
 * 解码 Responses 的 tool_choice。
 *
 * allowed_tools 同时携带工具白名单与 mode，白名单在 Gemini 侧既用于 toolConfig，
 * 也用于裁剪 tools 声明；这两种用法在编码阶段分开处理。
 * @param value - tool_choice 字段
 */
function decodeToolChoice(value: unknown): DirectToolChoice | undefined {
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
			const name = stringAt(record, "name") ?? stringAt(recordAt(record, "function"), "name");
			return name === undefined ? { mode: "required" } : { mode: "tool", name: name };
		}
		case "allowed_tools": {
			const allowed = recordAt(record, "allowed_tools") ?? record;
			const names: string[] = [];
			const rawTools = allowed["tools"];
			if (Array.isArray(rawTools)) {
				for (const raw of rawTools) {
					const tool = asRecord(raw);
					const name = stringAt(tool, "name") ?? stringAt(recordAt(tool, "function"), "name");
					if (name !== undefined) {
						names.push(name);
					}
				}
			}
			return {
				mode: stringAt(allowed, "mode") === "required" ? "required" : "auto",
				allowedNames: names,
			};
		}
		default:
			return undefined;
	}
}

/**
 * 把 Responses 的思考档位换算成 Gemini 的 token 预算。
 * @param effort - 已小写的档位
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
 * 把工具选择编码成 Gemini 的 toolConfig。
 * @param choice - 解码后的工具选择
 */
function encodeToolConfig(choice: DirectToolChoice | undefined): Record<string, unknown> | undefined {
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
		return { functionCallingConfig: { mode: "NONE" } };
	}
	return { functionCallingConfig: { mode: "AUTO" } };
}

/**
 * 安全解析 JSON。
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
 * 把函数结果编码成 Gemini 的 functionResponse。
 *
 * Gemini 要求按 name 回填，而 Responses 只给 call_id，所以名字从同一份请求里先前出现的
 * functionCall 反查；查不到时只能作为普通文本继续往下传，否则用户会整轮拿到 400。
 * @param toolCallId - 调用 ID
 * @param pieces - 函数结果内容
 * @param toolNames - 调用 ID 到工具名的映射
 */
function encodeToolResult(
	toolCallId: string,
	pieces: readonly ContentPiece[],
	toolNames: Map<string, string>,
): Record<string, unknown> | undefined {
	const texts: string[] = [];
	for (const piece of pieces) {
		if (piece.kind === "text" && piece.text.length > 0) {
			texts.push(piece.text);
		}
	}
	const joined = texts.join("");
	const name = toolNames.get(toolCallId);
	if (name === undefined) {
		return joined.length > 0 ? { text: joined } : undefined;
	}
	const parsed = asRecord(safeJsonParse(joined));
	const response = parsed ?? { result: joined.length > 0 ? joined : "" };
	const mediaParts: Record<string, unknown>[] = [];
	for (const piece of pieces) {
		if (piece.kind === "media") {
			mediaParts.push(piece.part);
		}
	}
	return {
		functionResponse: {
			id: toolCallId,
			name: name,
			response: response,
			...(mediaParts.length === 0 ? {} : { parts: mediaParts }),
		},
	};
}

/**
 * 把一条消息的片段编码成 Gemini parts。
 *
 * 相邻文本在旧管线里会先合并、空文本会被丢弃，这里用缓冲区保持同样的结果；其余片段
 * （思考、媒体、函数调用、函数结果）各自成为独立 part，不参与文本合并。
 * @param parts - 消息片段
 * @param toolNames - 调用 ID 到工具名的映射，函数调用出现时写入
 */
function encodeMessageParts(parts: readonly MessagePart[], toolNames: Map<string, string>): Record<string, unknown>[] {
	const result: Record<string, unknown>[] = [];
	let textBuffer: string | undefined;
	const flushText = (): void => {
		if (textBuffer !== undefined && textBuffer.length > 0) {
			result.push({ text: textBuffer });
		}
		textBuffer = undefined;
	};
	for (const part of parts) {
		switch (part.kind) {
			case "text":
				textBuffer = `${textBuffer ?? ""}${part.text}`;
				break;
			case "refusal":
				flushText();
				if (part.text.length > 0) {
					result.push({ text: part.text });
				}
				break;
			case "media":
			case "file":
				flushText();
				result.push(part.part);
				break;
			case "thinking":
				flushText();
				// Gemini 只接受带签名的思考回放，无签名时直接丢弃，避免上游拒绝整轮请求。
				if (part.signature !== undefined && part.signature.length > 0) {
					result.push({ text: part.text, thought: true, thoughtSignature: part.signature });
				}
				break;
			case "tool_call":
				flushText();
				toolNames.set(part.id, part.name);
				result.push({
					functionCall: {
						id: part.id,
						name: part.name,
						args: parseArgumentsObject(part.arguments),
					},
				});
				break;
			case "tool_result": {
				flushText();
				const encoded = encodeToolResult(part.toolCallId, part.pieces, toolNames);
				if (encoded !== undefined) {
					result.push(encoded);
				}
				break;
			}
			default:
				break;
		}
	}
	flushText();
	return result;
}

/**
 * 把 Responses 请求体翻译成 Gemini 请求体。
 * @param body - Responses 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const systemTexts: string[] = [];
	for (const piece of decodeContentPieces(body["instructions"])) {
		if (piece.kind === "text") {
			systemTexts.push(piece.text);
		}
	}

	const messages: DirectMessage[] = [];
	let pending: MessagePart[] = [];
	const flushPending = (): void => {
		if (pending.length === 0) {
			return;
		}
		messages.push({ role: "model", parts: pending });
		pending = [];
	};
	const input = body["input"];
	const items: unknown[] =
		typeof input === "string" ? [input] : Array.isArray(input) ? input : asRecord(input) === undefined ? [] : [input];
	for (const raw of items) {
		if (typeof raw === "string") {
			flushPending();
			messages.push({ role: "user", parts: [{ kind: "text", text: raw }] });
			continue;
		}
		const item = asRecord(raw);
		if (item === undefined) {
			continue;
		}
		const type = stringAt(item, "type") ?? "message";
		switch (type) {
			case "message": {
				const role = stringAt(item, "role") ?? "user";
				const parts = decodeContentPieces(item["content"]);
				if (role === "system" || role === "developer") {
					for (const part of parts) {
						if (part.kind === "text") {
							systemTexts.push(part.text);
						}
					}
					break;
				}
				if (role === "assistant") {
					const combined = [...pending, ...parts];
					pending = [];
					if (combined.length > 0) {
						messages.push({ role: "model", parts: combined });
					}
					break;
				}
				flushPending();
				if (parts.length > 0) {
					messages.push({ role: "user", parts: parts });
				}
				break;
			}
			case "function_call": {
				const name = stringAt(item, "name");
				if (name === undefined || name.length === 0) {
					break;
				}
				pending.push({
					kind: "tool_call",
					id: stringAt(item, "call_id", "id") ?? generateId("call"),
					name: name,
					arguments: stringifyArguments(item["arguments"]),
				});
				break;
			}
			case "function_call_output": {
				flushPending();
				const decoded = decodeContentPieces(item["output"]);
				const pieces: ContentPiece[] = decoded.length > 0 ? decoded : [{ kind: "text", text: "" }];
				messages.push({
					role: "user",
					parts: [
						{
							kind: "tool_result",
							toolCallId: stringAt(item, "call_id", "id") ?? "",
							pieces: pieces,
						},
					],
				});
				break;
			}
			case "reasoning": {
				const signature = stringAt(item, "encrypted_content");
				pending.push({
					kind: "thinking",
					text: reasoningText(item),
					...(signature === undefined ? {} : { signature: signature }),
				});
				break;
			}
			default:
				// item_reference、内建工具调用等无法跨协议表达，安全忽略。
				break;
		}
	}
	flushPending();

	const toolNames = new Map<string, string>();
	const contents: { role: string; parts: Record<string, unknown>[] }[] = [];
	for (const message of messages) {
		const parts = encodeMessageParts(message.parts, toolNames);
		if (parts.length === 0) {
			continue;
		}
		const previous = contents.at(-1);
		if (previous !== undefined && previous.role === message.role) {
			previous.parts = [...previous.parts, ...parts];
			continue;
		}
		contents.push({ role: message.role, parts: parts });
	}
	if (contents.length === 0) {
		contents.push({ role: "user", parts: [{ text: "" }] });
	}

	const result: Record<string, unknown> = {
		model: context.upstreamModel.replace(/^models\//, ""),
	};
	if (systemTexts.length > 0) {
		result["systemInstruction"] = { parts: systemTexts.map((text) => ({ text: text })) };
	}
	result["contents"] = contents;

	const toolChoice = decodeToolChoice(body["tool_choice"]);
	const allowedNames = toolChoice?.mode === "auto" ? toolChoice.allowedNames : undefined;
	const tools = decodeTools(body["tools"]);
	const selectedTools = allowedNames === undefined ? tools : tools.filter((tool) => allowedNames.includes(tool.name));
	if (selectedTools.length > 0) {
		result["tools"] = [
			{
				functionDeclarations: selectedTools.map((tool) => ({
					name: tool.name,
					...(tool.description === undefined ? {} : { description: tool.description }),
					parameters: tool.parameters ?? { type: "object", properties: {} },
				})),
			},
		];
	}
	const toolConfig = encodeToolConfig(toolChoice);
	if (toolConfig !== undefined) {
		result["toolConfig"] = toolConfig;
	}

	const generationConfig: Record<string, unknown> = {};
	const maxTokens = numberAt(body, "max_output_tokens");
	if (maxTokens !== undefined) {
		generationConfig["maxOutputTokens"] = maxTokens;
	}
	const temperature = numberAt(body, "temperature");
	if (temperature !== undefined) {
		generationConfig["temperature"] = temperature;
	}
	const topP = numberAt(body, "top_p");
	if (topP !== undefined) {
		generationConfig["topP"] = topP;
	}
	const format = recordAt(recordAt(body, "text"), "format");
	const formatType = stringAt(format, "type");
	if (formatType === "json_object") {
		generationConfig["responseMimeType"] = "application/json";
	} else if (formatType === "json_schema") {
		generationConfig["responseMimeType"] = "application/json";
		const schema = format?.["schema"];
		if (schema !== undefined) {
			generationConfig["responseSchema"] = schema;
		}
	}
	const reasoning = recordAt(body, "reasoning");
	const effort = stringAt(reasoning, "effort");
	const summary = stringAt(reasoning, "summary");
	if (effort !== undefined || summary !== undefined) {
		const effortLevel = effort === undefined ? undefined : effort.toLowerCase();
		const disabled = effortLevel === "none";
		const budget = effortLevel === undefined ? undefined : budgetForEffort(effortLevel);
		generationConfig["thinkingConfig"] = disabled
			? { thinkingBudget: 0 }
			: {
					...(budget === undefined ? {} : { thinkingBudget: budget }),
					includeThoughts: true,
				};
	}
	if (Object.keys(generationConfig).length > 0) {
		result["generationConfig"] = generationConfig;
	}
	return result;
};
