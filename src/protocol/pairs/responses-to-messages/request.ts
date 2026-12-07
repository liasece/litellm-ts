/**
 * Responses 入口 → Messages 上游的请求直转。
 *
 * 两侧最大的结构差异在于「一轮对话怎么摆」。Responses 用扁平的输入项列表，消息、推理项、
 * 函数调用与函数结果各自是独立条目，函数调用虽然逻辑上属于助手回合，却不放在消息正文里；
 * Messages 用 messages[].content 的内容块，工具调用必须是助手消息里的 tool_use 块，工具结果
 * 必须是用户消息里的 tool_result 块，而且要指回一个在同一请求里真实出现过的 tool_use。
 * 所以这里一边读输入项一边归并出「助手回合 / 用户回合」：函数调用先攒在待定的助手回合里，
 * 遇到用户消息或函数结果才落地，函数结果则按调用 ID 与前面攒下的调用配对。
 *
 * 配不上调用的函数结果只能降级成普通用户内容，因为 Anthropic 会直接拒绝孤立的 tool_result；
 * 同一个调用 ID 的重复结果也只保留第一次，否则上游同样报错。这两条都是目标协议的硬约束，
 * 不是网关的额外过滤。空内容同样要补：Messages 不接受空正文，函数结果为空时补一个空文本块。
 *
 * 工具方面，Responses 的 function_call 项自带 call_id，工具定义用 parameters；Messages 要求
 * input_schema，而调用 ID 只接受 Anthropic 的字符集，所以这里换字段名并把调用 ID 归一化。
 * Responses 的 tool_choice 比 Messages 多一档 allowed_tools（只允许调用某几个工具），但
 * Messages 的 tool_choice 表达不了白名单，只能退成 auto 或 any；这是请求方向唯一会丢语义的
 * 字段，沿用旧管线的取舍，不另外发明表达方式。
 *
 * 思考内容方面，Responses 的 reasoning 项把摘要放进 summary、把不透明签名放进
 * encrypted_content；Messages 的 thinking 块要求 signature 是 Anthropic 自己的签名。这里不问
 * 签名归属，原样搬运文本与签名，因为只有上游 Provider 知道目标是不是 Anthropic 自家模型，
 * 无签名或外来签名的裁剪由它在边界上完成。没有文本的推理项会被丢掉：Messages 的 thinking
 * 块不能空着，而 Responses 的 summary 为空时本来也没有可回放的内容。
 *
 * 用量与结束原因只出现在响应方向。请求方向有三处不能直译：Messages 的 max_tokens 必填而
 * Responses 的 max_output_tokens 可缺省，缺省时补 32000；Responses 的结构化输出格式在
 * Messages 没有对应字段，只能降级成一条追加的系统提示，由模型自行遵守，网关不再校验 schema；
 * thinking 开启时 Anthropic 不接受自定义 temperature/top_p，因此只在关闭思考或未请求思考时
 * 才透传这两个采样参数。这些都是旧管线的既定行为，这里只改变实现形态。
 */

import type { RequestTranslator } from "../../types";
import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, sanitizeToolId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";

/** 从 Responses 输入解出的片段；落成目标侧内容块之前先保留语义。 */
type Piece =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "image"; readonly url: string }
	| { readonly kind: "document"; readonly fileId?: string; readonly url?: string; readonly title?: string }
	| { readonly kind: "refusal"; readonly text: string }
	| { readonly kind: "thinking"; readonly text: string; readonly signature?: string }
	| { readonly kind: "tool_call"; readonly id: string; readonly name: string; readonly arguments: string }
	| { readonly kind: "tool_result"; readonly toolCallId: string; readonly pieces: readonly Piece[] };

/** 已归并到目标角色的消息。 */
interface DirectMessage {
	/** Messages 角色；函数结果在这里也记为 user。 */
	readonly role: "user" | "assistant";
	/** 内容片段。 */
	readonly pieces: readonly Piece[];
}

/** 解码中间态：系统片段与消息列表分开保存，因为 system 走独立字段。 */
interface DecodedRequest {
	/** 系统片段，对应 Messages 的 system 字段。 */
	readonly system: readonly Piece[];
	/** 对话消息。 */
	readonly messages: readonly DirectMessage[];
}

/** 默认 max_tokens；Anthropic 要求该字段必填、且必须大于 thinking 预算。 */
const DEFAULT_MAX_TOKENS = 32000;

/**
 * 把思考档位换算成 token 预算。
 * @param effort - Responses 的 reasoning.effort，已转小写
 */
function effortToBudget(effort: string): number | undefined {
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
 * 解码 Responses 的内容数组。
 *
 * 只有非空文本才算片段，因为空的 input_text 在 Messages 里没有意义；未知类型按文本兜底，
 * 这样第三方客户端附加的自定义片段不会整段丢失。图片的 detail 在 Messages 没有对应字段，
 * 解码时就丢掉，避免后面误导读者以为它会被带上游。
 * @param content - content 或 output 字段
 */
function decodeContent(content: unknown): Piece[] {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [{ kind: "text", text: content }];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	const pieces: Piece[] = [];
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
				const url = typeof imageUrl === "string" ? imageUrl : stringAt(asRecord(imageUrl), "url");
				if (url !== undefined && url.length > 0) {
					pieces.push({ kind: "image", url: url });
				}
				break;
			}
			case "input_file": {
				const fileId = stringAt(part, "file_id");
				const fileData = stringAt(part, "file_data");
				const filename = stringAt(part, "filename");
				if (fileId !== undefined) {
					pieces.push({
						kind: "document",
						fileId: fileId,
						...(filename === undefined ? {} : { title: filename }),
					});
				} else if (fileData !== undefined) {
					pieces.push({
						kind: "document",
						url: fileData,
						...(filename === undefined ? {} : { title: filename }),
					});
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
 * 汇总推理项里的思考文本。
 *
 * 优先用摘要，摘要为空时退回 content；两者都可能是多个片段，按顺序拼接。空字符串被过滤，
 * 因为下游要判断「有没有可回放的思考」。
 * @param item - reasoning 输入项
 */
function reasoningText(item: Record<string, unknown>): string {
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

/**
 * 把 Responses 输入项解码成目标侧的系统片段与消息。
 *
 * 归并规则来自目标协议对回合的要求：system/developer 角色并入 system 字段且只保留文本与
 * 图片（Messages 的 system 不接受文件与拒答块），assistant 的正文与推理、函数调用攒成同一
 * 回合，任何用户侧内容都先关闭待定回合。函数结果单独成一条 user 消息，因为它的 tool_result
 * 块必须和调用配对，混进普通用户文本会让配对关系变得不可预测。
 * @param body - Responses 请求体
 */
function decodeRequest(body: Record<string, unknown>): DecodedRequest {
	const system: Piece[] = [];
	const instructions = body["instructions"];
	if (typeof instructions === "string") {
		if (instructions.length > 0) {
			system.push({ kind: "text", text: instructions });
		}
	} else {
		system.push(...decodeContent(instructions));
	}
	const messages: DirectMessage[] = [];
	let pendingAssistant: Piece[] = [];
	const flushPending = (): void => {
		if (pendingAssistant.length === 0) {
			return;
		}
		messages.push({ role: "assistant", pieces: pendingAssistant });
		pendingAssistant = [];
	};
	const input = body["input"];
	const items: unknown[] =
		typeof input === "string" ? [input] : Array.isArray(input) ? input : asRecord(input) === undefined ? [] : [input];
	for (const raw of items) {
		if (typeof raw === "string") {
			flushPending();
			messages.push({ role: "user", pieces: [{ kind: "text", text: raw }] });
			continue;
		}
		const item = asRecord(raw);
		if (item === undefined) {
			continue;
		}
		switch (stringAt(item, "type") ?? "message") {
			case "message": {
				const role = stringAt(item, "role") ?? "user";
				const pieces = decodeContent(item["content"]);
				if (role === "system" || role === "developer") {
					for (const piece of pieces) {
						if (piece.kind === "text" || piece.kind === "image") {
							system.push(piece);
						}
					}
					break;
				}
				if (role === "assistant") {
					const combined = [...pendingAssistant, ...pieces];
					pendingAssistant = [];
					if (combined.length > 0) {
						messages.push({ role: "assistant", pieces: combined });
					}
					break;
				}
				flushPending();
				if (pieces.length > 0) {
					messages.push({ role: "user", pieces: pieces });
				}
				break;
			}
			case "function_call": {
				const name = stringAt(item, "name");
				if (name === undefined || name.length === 0) {
					break;
				}
				pendingAssistant.push({
					kind: "tool_call",
					id: stringAt(item, "call_id", "id") ?? generateId("call"),
					name: name,
					arguments: stringifyArguments(item["arguments"]),
				});
				break;
			}
			case "function_call_output": {
				flushPending();
				const decoded = decodeContent(item["output"]);
				const text = stringAt(item, "output");
				const pieces: readonly Piece[] = decoded.length > 0 ? decoded : [{ kind: "text", text: text ?? "" }];
				messages.push({
					role: "user",
					pieces: [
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
				const text = reasoningText(item);
				const encrypted = stringAt(item, "encrypted_content");
				pendingAssistant.push({
					kind: "thinking",
					text: text,
					...(encrypted === undefined ? {} : { signature: encrypted }),
				});
				break;
			}
			default:
				// item_reference、内建工具调用等无法跨协议表达，安全忽略。
				break;
		}
	}
	flushPending();
	return { system: system, messages: messages };
}

/**
 * 把 Responses 的工具定义落成 Messages 的工具定义。
 *
 * 只有 type 为 function 的条目才有对应形状，内建工具（web_search 等）在 Messages 没有回落，
 * 直接丢弃。缺失 parameters 时补一个空对象 schema，因为 input_schema 必填。
 * @param value - tools 字段
 */
function encodeTools(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		if (stringAt(raw, "type") !== "function") {
			continue;
		}
		const fn = recordAt(raw, "function") ?? raw;
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const description = stringAt(fn, "description");
		const parameters = recordAt(fn, "parameters", "input_schema");
		const strict = booleanAt(fn, "strict") ?? booleanAt(raw, "strict");
		tools.push({
			name: name,
			...(description === undefined ? {} : { description: description }),
			input_schema: parameters === undefined ? { type: "object", properties: {} } : parameters,
			...(strict === undefined ? {} : { strict: strict }),
		});
	}
	return tools;
}

/**
 * 把 Responses 的工具选择落成 Messages 的工具选择。
 *
 * allowed_tools 的白名单在 Messages 没有承载字段，只能按它的 mode 退成 auto 或 any；
 * 这是旧管线既有的语义损失，不在这里发明别的表达方式。
 * @param value - tool_choice 字段
 */
function encodeToolChoice(value: unknown): Record<string, unknown> | undefined {
	if (typeof value === "string") {
		switch (value) {
			case "none":
				return { type: "none" };
			case "required":
				return { type: "any" };
			case "auto":
				return { type: "auto" };
			default:
				return undefined;
		}
	}
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	switch (stringAt(record, "type")) {
		case "none":
			return { type: "none" };
		case "required":
		case "any":
			return { type: "any" };
		case "auto":
			return { type: "auto" };
		case "function":
		case "tool": {
			const name = stringAt(record, "name") ?? stringAt(recordAt(record, "function"), "name");
			return name === undefined ? { type: "any" } : { type: "tool", name: name };
		}
		case "allowed_tools": {
			const allowed = recordAt(record, "allowed_tools") ?? record;
			return stringAt(allowed, "mode") === "required" ? { type: "any" } : { type: "auto" };
		}
		default:
			return undefined;
	}
}

/**
 * 把结构化输出格式降级成系统提示。
 *
 * Messages 没有等价的输出格式字段，旧管线用一句英文提示要求模型自行输出 JSON。提示词逐字
 * 沿用，否则同样的请求会得到不同结果。type 为 text 或缺失时不需要提示。
 * @param value - text.format 字段
 */
function structuredOutputInstruction(value: unknown): string | undefined {
	const format = asRecord(value);
	if (format === undefined) {
		return undefined;
	}
	switch (stringAt(format, "type")) {
		case "json_object":
			return "Respond only with a single valid JSON object.";
		case "json_schema": {
			const schema = format["schema"];
			return `Respond only with valid JSON that conforms to this JSON schema:\n${schema === undefined ? "{}" : JSON.stringify(schema)}`;
		}
		default:
			return undefined;
	}
}

/**
 * 合并相邻文本片段并丢弃空文本。
 *
 * Messages 的文本块数量会影响计费与缓存断点，上游连续发来的多个文本片断应当并成一个块。
 * @param pieces - 待合并片段
 */
function mergeAdjacentText(pieces: readonly Piece[]): Piece[] {
	const merged: Piece[] = [];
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
 * 把图片片段落成 Messages 图片块。
 *
 * data URL 要拆成 base64 + media_type，普通地址走 url 来源。参数段（如 charset）在 media_type
 * 之前被截掉，因为 Anthropic 只接受裸 MIME 类型。
 * @param url - 图片地址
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
 * 把文件片段落成 Messages 文档块。
 *
 * file_id 走 Anthropic 的 file 来源；内联数据按其是否为 data URL 分成 base64 与 url 两种来源。
 * 两者都没有时返回 undefined，因为空文档块会被上游拒绝。
 * @param piece - 文件片段
 */
function documentBlock(piece: Extract<Piece, { kind: "document" }>): Record<string, unknown> | undefined {
	const title = piece.title === undefined ? {} : { title: piece.title };
	if (piece.fileId !== undefined) {
		return { type: "document", source: { type: "file", file_id: piece.fileId }, ...title };
	}
	if (piece.url === undefined) {
		return undefined;
	}
	if (piece.url.startsWith("data:")) {
		const comma = piece.url.indexOf(",");
		const header = piece.url.slice(5, comma);
		const mediaType = header.endsWith(";base64") ? header.slice(0, -7) : (header.split(";")[0] ?? "application/pdf");
		return { type: "document", source: { type: "base64", media_type: mediaType, data: piece.url.slice(comma + 1) }, ...title };
	}
	return { type: "document", source: { type: "url", url: piece.url }, ...title };
}

/**
 * 把文本片段落成 Messages 文本块。
 * @param text - 文本
 */
function textBlock(text: string): Record<string, unknown> {
	return { type: "text", text: text };
}

/**
 * 把一对多片段落成 Messages 内容块。
 *
 * 只有文本、图片、文件能在两侧直接对应；拒答在 Messages 没有专门块，落成普通文本以保留
 * 信息。思考与函数调用不在这里处理，它们的位置和配对规则与正文完全不同。
 * @param pieces - 内容片段
 */
function contentBlocks(pieces: readonly Piece[]): Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [];
	for (const piece of pieces) {
		switch (piece.kind) {
			case "text":
				blocks.push(textBlock(piece.text));
				break;
			case "image":
				blocks.push(imageBlock(piece.url));
				break;
			case "document": {
				const block = documentBlock(piece);
				if (block !== undefined) {
					blocks.push(block);
				}
				break;
			}
			case "refusal":
				blocks.push(textBlock(piece.text));
				break;
			default:
				break;
		}
	}
	return blocks;
}

/**
 * 把一条消息落成 Messages 内容块。
 *
 * 函数结果的处理是这里最绕的部分：同一调用 ID 只能出现一次，且必须存在对应的 tool_use，
 * 否则整条请求会被上游拒绝。内容全为文本时压成字符串，因为 Anthropic 允许 tool_result
 * 的 content 直接是字符串，压平后日志更短、客户端也更好读。
 * @param message - 已归一化的消息
 * @param seenToolIds - 请求里出现过的调用 ID
 * @param emittedToolResults - 已经输出过的调用 ID
 */
function messageBlocks(
	message: DirectMessage,
	seenToolIds: ReadonlySet<string>,
	emittedToolResults: Set<string>,
): Record<string, unknown>[] {
	const blocks: Record<string, unknown>[] = [];
	for (const piece of mergeAdjacentText(message.pieces)) {
		switch (piece.kind) {
			case "text":
				blocks.push(textBlock(piece.text));
				break;
			case "image":
				blocks.push(imageBlock(piece.url));
				break;
			case "document": {
				const block = documentBlock(piece);
				if (block !== undefined) {
					blocks.push(block);
				}
				break;
			}
			case "refusal":
				blocks.push(textBlock(piece.text));
				break;
			case "thinking": {
				if (message.role !== "assistant") {
					break;
				}
				if (piece.text.length === 0) {
					break;
				}
				// 签名原样带上：只有上游 Provider 知道自己是否接受这个签名，边界上会做裁剪。
				blocks.push({
					type: "thinking",
					thinking: piece.text,
					...(piece.signature === undefined || piece.signature.length === 0 ? {} : { signature: piece.signature }),
				});
				break;
			}
			case "tool_call": {
				if (message.role !== "assistant") {
					break;
				}
				blocks.push({
					type: "tool_use",
					id: sanitizeToolId(piece.id),
					name: piece.name,
					input: parseArgumentsObject(piece.arguments),
				});
				break;
			}
			case "tool_result": {
				if (emittedToolResults.has(piece.toolCallId)) {
					break;
				}
				const content: readonly Piece[] = piece.pieces.length > 0 ? piece.pieces : [{ kind: "text", text: "" }];
				if (!seenToolIds.has(piece.toolCallId)) {
					// 找不到对应 tool_use 时 Anthropic 会拒绝孤立结果，降级为普通用户内容。
					blocks.push(...contentBlocks(content));
					break;
				}
				emittedToolResults.add(piece.toolCallId);
				const textOnly = content.every((item) => item.kind === "text");
				const text = content.map((item) => (item.kind === "text" ? item.text : "")).join("");
				blocks.push({
					type: "tool_result",
					tool_use_id: sanitizeToolId(piece.toolCallId),
					content: textOnly ? text : contentBlocks(content),
				});
				break;
			}
			default:
				break;
		}
	}
	return blocks;
}

/**
 * 把 Requests 请求体翻译成 Messages 请求体。
 * @param body - Responses 请求体
 * @param context - 模型映射上下文
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const decoded = decodeRequest(body);
	const systemBlocks: Record<string, unknown>[] = [];
	for (const piece of decoded.system) {
		if (piece.kind === "text") {
			if (piece.text.length > 0) {
				systemBlocks.push(textBlock(piece.text));
			}
			continue;
		}
		if (piece.kind === "image") {
			systemBlocks.push(imageBlock(piece.url));
			continue;
		}
		if (piece.kind === "document") {
			const block = documentBlock(piece);
			if (block !== undefined) {
				systemBlocks.push(block);
			}
		}
	}
	const instruction = structuredOutputInstruction(recordAt(body, "text")?.["format"]);
	if (instruction !== undefined) {
		systemBlocks.push(textBlock(instruction));
	}

	const seenToolIds = new Set<string>();
	for (const message of decoded.messages) {
		if (message.role !== "assistant") {
			continue;
		}
		for (const piece of message.pieces) {
			if (piece.kind === "tool_call") {
				seenToolIds.add(piece.id);
			}
		}
	}
	const messages: Record<string, unknown>[] = [];
	const emittedToolResults = new Set<string>();
	for (const message of decoded.messages) {
		const role = message.role === "assistant" ? "assistant" : "user";
		const blocks = messageBlocks(message, seenToolIds, emittedToolResults);
		if (blocks.length === 0) {
			continue;
		}
		const previous = messages.at(-1);
		if (previous !== undefined && previous["role"] === role && Array.isArray(previous["content"])) {
			previous["content"] = [...(previous["content"] as unknown[]), ...blocks];
			continue;
		}
		messages.push({ role: role, content: blocks });
	}
	if (messages.length === 0) {
		messages.push({ role: "user", content: [textBlock("")] });
	}

	const maxTokens = numberAt(body, "max_output_tokens");
	const messagesBody: Record<string, unknown> = {
		model: context.upstreamModel,
		max_tokens: maxTokens ?? DEFAULT_MAX_TOKENS,
		messages: messages,
	};
	// 单个纯文本系统块优先压成字符串：Anthropic 两种形态都接受，字符串更省 token 统计噪音。
	const onlySystem = systemBlocks.length === 1 ? systemBlocks[0] : undefined;
	if (onlySystem !== undefined && stringAt(onlySystem, "type") === "text") {
		messagesBody["system"] = stringAt(onlySystem, "text");
	} else if (systemBlocks.length > 0) {
		messagesBody["system"] = systemBlocks;
	}

	const tools = encodeTools(body["tools"]);
	if (tools.length > 0) {
		messagesBody["tools"] = tools;
	}
	const toolChoice = encodeToolChoice(body["tool_choice"]);
	if (toolChoice !== undefined) {
		messagesBody["tool_choice"] = toolChoice;
	} else if (booleanAt(body, "parallel_tool_calls") === false && tools.length > 0) {
		// Messages 没有独立字段，只能借 tool_choice 表达「不要并行调用」。
		messagesBody["tool_choice"] = { type: "auto", disable_parallel_tool_use: true };
	}
	messagesBody["stream"] = booleanAt(body, "stream") === true;

	const userId = stringAt(recordAt(body, "metadata"), "user_id") ?? stringAt(body, "user");
	if (userId !== undefined) {
		messagesBody["metadata"] = { user_id: userId };
	}

	const reasoning = recordAt(body, "reasoning");
	const effort = stringAt(reasoning, "effort");
	const normalizedEffort = effort === undefined ? undefined : effort.toLowerCase();
	// 只有 effort 能开关思考：summary 只决定是否回放摘要，单独出现时并不启用思考预算。
	const thinkingDisabled = normalizedEffort === "none";
	if (thinkingDisabled) {
		messagesBody["thinking"] = { type: "disabled" };
	} else if (normalizedEffort !== undefined) {
		const budget = effortToBudget(normalizedEffort) ?? 8192;
		const effectiveMax = maxTokens ?? DEFAULT_MAX_TOKENS;
		const safeBudget = Math.min(Math.max(budget, 1024), Math.max(1024, effectiveMax - 1024));
		messagesBody["thinking"] = { type: "enabled", budget_tokens: safeBudget };
		if (safeBudget + 1024 > effectiveMax) {
			// 预算必须小于 max_tokens，否则上游直接 400；抬 max_tokens 而不是砍预算。
			messagesBody["max_tokens"] = safeBudget + 1024;
		}
	}
	// 思考真正开启时 Anthropic 不接受自定义采样参数，所以只有关闭或未请求思考才透传。
	if (thinkingDisabled || normalizedEffort === undefined) {
		const temperature = numberAt(body, "temperature");
		const topP = numberAt(body, "top_p");
		if (temperature !== undefined) {
			messagesBody["temperature"] = temperature;
		}
		if (topP !== undefined) {
			messagesBody["top_p"] = topP;
		}
	}
	return messagesBody;
};
