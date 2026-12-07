/**
 * responses → chat 的请求翻译。
 *
 * Responses 把一轮对话拆成平铺的 input 条目（message、function_call、function_call_output、
 * reasoning），系统提示单独放在 instructions；Chat 只有一条 messages 数组，系统提示是数组里
 * 的第一条 system 消息，助手发起的调用和它的结果必须成对出现（assistant.tool_calls 与
 * role=tool 的 tool_call_id）。所以这里做三件事：把 instructions 与 system/developer 消息
 * 合并成一条 system 消息；把被拆开的 reasoning、function_call 与 assistant 正文重新合成
 * 一条助手消息；把 function_call_output 还原成 tool 消息。
 *
 * 工具定义的形状差异只是包装层：Responses 把 name/description/parameters 直接挂在工具上，
 * Chat 要求再嵌一层 function。工具调用参数的 JSON 字符串两边一致，不重新解析。
 *
 * 思考（reasoning）没有跨协议字段：Responses 的 reasoning 条目是 summary 文本加
 * encrypted_content 签名，Chat 只有一个 reasoning_content 字符串。因此签名在这里被丢弃
 * （Chat 没有可放签名的位置，non-Gemini 上游也不需要回放），summary 文本则拼进助手消息的
 * reasoning_content，让上游至少能看到这段历史。
 *
 * 用量与结束原因属于响应侧，这里只处理请求字段。Responses 的 store、truncation、include、
 * text.verbosity 在 Chat 请求里没有对应字段，只能丢弃；temperature、top_p、
 * max_output_tokens、parallel_tool_calls、tool_choice、user、prompt_cache_key、
 * service_tier、metadata 与结构化输出 text.format 有对应字段，按原语义搬运。
 */

import type { RequestTranslator } from "../../types";
import { arrayAt, asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";

/** Responses 文本内容在 chat 里的形态。 */
interface ChatTextPiece {
	/** 片段种类。 */
	readonly kind: "text";
	/** 文本内容。 */
	readonly text: string;
}

/** Responses 图片内容在 chat 里的形态。 */
interface ChatImagePiece {
	/** 片段种类。 */
	readonly kind: "image";
	/** data URL 或远程地址；chat 不做解析，原样透传。 */
	readonly url: string;
	/** 展示细节偏好。 */
	readonly detail?: string;
}

/** Responses 文件内容在 chat 里的形态。 */
interface ChatFilePiece {
	/** 片段种类。 */
	readonly kind: "file";
	/** 已上传文件 ID；与 fileData 二选一。 */
	readonly fileId?: string;
	/** 内联文件数据（data URL）。 */
	readonly fileData?: string;
	/** 文件名。 */
	readonly filename?: string;
}

/** chat 内容片段；responses 的文本、图片与文件各自映射到一种。 */
type ChatContentPiece = ChatTextPiece | ChatImagePiece | ChatFilePiece;

/** Responses 内容字段解码后的 chat 侧素材。 */
interface DecodedContent {
	/** 文本、图片与文件片段，保持原始顺序。 */
	readonly pieces: ChatContentPiece[];
	/** 拒答文本；只有助手消息会把它放进 chat 的顶层 refusal 字段。 */
	readonly refusal: string;
}

/** 助手消息里的工具调用。 */
interface ChatToolCall {
	/** 调用 ID。 */
	readonly id: string;
	/** 工具名。 */
	readonly name: string;
	/** 参数 JSON 字符串。 */
	readonly arguments: string;
}

/** 助手消息累加器；responses 把 reasoning、function_call 与正文拆成独立条目，chat 要求合成一条。 */
interface AssistantDraft {
	/** 正文与媒体片段。 */
	readonly pieces: ChatContentPiece[];
	/** 思考文本，编码时按换行拼接。 */
	readonly thinking: string[];
	/** 工具调用。 */
	readonly toolCalls: ChatToolCall[];
	/** 拒答文本累计。 */
	refusal: string;
}

/** 已编码的 chat 消息；字段形状与 chat 请求体一致。 */
interface ChatMessageRecord {
	/** 角色。 */
	role: string;
	/** 内容；助手没有正文时为 null，与 chat 的约定一致。 */
	content: unknown;
	/** 思考文本。 */
	reasoning_content?: string;
	/** 拒答文本。 */
	refusal?: string;
	/** 工具调用。 */
	tool_calls?: Record<string, unknown>[];
	/** tool 角色对应的调用 ID。 */
	tool_call_id?: string;
}

/**
 * 把 responses 的 content 字段解码为 chat 侧素材。
 *
 * 只接受能跨协议表达的类型：文本、图片与文件。audio 与内联二进制在 chat 里没有稳定写法，
 * 直接忽略，避免把不可解释的字段塞给上游。
 * @param value - instructions 或 message.content 字段
 */
function decodeContent(value: unknown): DecodedContent {
	const pieces: ChatContentPiece[] = [];
	let refusal = "";
	if (typeof value === "string") {
		if (value.length > 0) {
			pieces.push({ kind: "text", text: value });
		}
		return { pieces: pieces, refusal: refusal };
	}
	if (!Array.isArray(value)) {
		return { pieces: pieces, refusal: refusal };
	}
	for (const raw of value) {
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
					const detail = stringAt(imageRecord, "detail") ?? stringAt(part, "detail");
					pieces.push({ kind: "image", url: url, ...(detail === undefined ? {} : { detail: detail }) });
				}
				break;
			}
			case "input_file": {
				const fileId = stringAt(part, "file_id");
				const fileData = stringAt(part, "file_data");
				const filename = stringAt(part, "filename");
				if (fileId !== undefined) {
					pieces.push({ kind: "file", fileId: fileId, ...(filename === undefined ? {} : { filename: filename }) });
				} else if (fileData !== undefined) {
					pieces.push({ kind: "file", fileData: fileData, ...(filename === undefined ? {} : { filename: filename }) });
				}
				break;
			}
			case "refusal": {
				const text = stringAt(part, "refusal", "text");
				if (text !== undefined && text.length > 0) {
					refusal += text;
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
	return { pieces: pieces, refusal: refusal };
}

/**
 * 把单个片段编码为 chat 内容对象。
 * @param piece - chat 侧片段
 */
function encodeChatPiece(piece: ChatContentPiece): Record<string, unknown> {
	if (piece.kind === "text") {
		return { type: "text", text: piece.text };
	}
	if (piece.kind === "image") {
		return {
			type: "image_url",
			image_url: {
				url: piece.url,
				...(piece.detail === undefined ? {} : { detail: piece.detail }),
			},
		};
	}
	return {
		type: "file",
		file: {
			...(piece.fileData === undefined ? {} : { file_data: piece.fileData }),
			...(piece.fileId === undefined ? {} : { file_id: piece.fileId }),
			...(piece.filename === undefined ? {} : { filename: piece.filename }),
		},
	};
}

/**
 * 按 chat 的约定编码内容字段。
 *
 * 纯文本时 chat 用裸字符串；一旦带图片或文件就必须用内容数组。助手没有正文时 chat 要求
 * content 为 null，而不是空字符串，因为空字符串会被上游当成「有内容但为空」。
 * @param pieces - 片段序列
 * @param role - 消息角色
 */
function convertContent(pieces: readonly ChatContentPiece[], role: string): unknown {
	const hasMedia = pieces.some((piece) => piece.kind !== "text");
	if (!hasMedia) {
		const texts: string[] = [];
		for (const piece of pieces) {
			if (piece.kind === "text") {
				texts.push(piece.text);
			}
		}
		const text = texts.join("");
		return text.length === 0 && role === "assistant" ? null : text;
	}
	return pieces.map(encodeChatPiece);
}

/**
 * 把内容字段还原成 chat 的内容片段数组，供合并相邻消息时使用。
 * @param content - 已编码的 chat content
 */
function contentToPieces(content: unknown): unknown[] {
	if (typeof content === "string") {
		return content.length > 0 ? [{ type: "text", text: content }] : [];
	}
	if (Array.isArray(content)) {
		return content;
	}
	return [];
}

/**
 * 追加一条 chat 消息，并合并相邻的同角色自然语言消息。
 *
 * Chat 允许一条消息里混合多段内容，而 responses 的多个 assistant 条目重建后可能落在相邻的
 * 两条消息上；不合并会让上游看到无意义的多轮助手发言。带 tool_calls 的消息不参与合并，
 * 因为合并会打乱调用与结果的对应关系。
 * @param messages - 已编码消息列表
 * @param message - 待追加消息
 */
function appendChatMessage(messages: ChatMessageRecord[], message: ChatMessageRecord): void {
	const previous = messages.at(-1);
	if (
		previous !== undefined &&
		previous.role === message.role &&
		(previous.role === "user" || previous.role === "assistant") &&
		previous.tool_calls === undefined &&
		message.tool_calls === undefined
	) {
		previous.content = [...contentToPieces(previous.content), ...contentToPieces(message.content)];
		if (message.reasoning_content !== undefined) {
			previous.reasoning_content = `${previous.reasoning_content ?? ""}${message.reasoning_content}`;
		}
		if (message.refusal !== undefined) {
			previous.refusal = `${previous.refusal ?? ""}${message.refusal}`;
		}
		return;
	}
	messages.push(message);
}

/**
 * 把助手累加器编码成一条 chat 助手消息。
 * @param draft - 助手累加器
 */
function encodeAssistant(draft: AssistantDraft): ChatMessageRecord {
	const thinking = draft.thinking.filter((text) => text.length > 0).join("\n");
	const toolCalls: Record<string, unknown>[] = draft.toolCalls.map((call) => ({
		id: call.id,
		type: "function",
		function: { name: call.name, arguments: call.arguments },
	}));
	const message: ChatMessageRecord = { role: "assistant", content: convertContent(draft.pieces, "assistant") };
	if (thinking.length > 0) {
		message.reasoning_content = thinking;
	}
	if (draft.refusal.length > 0) {
		message.refusal = draft.refusal;
	}
	if (toolCalls.length > 0) {
		message.tool_calls = toolCalls;
	}
	return message;
}

/**
 * 解码 responses 的工具定义并直接写成 chat 的工具定义。
 * @param value - tools 字段
 */
function convertTools(value: unknown): Record<string, unknown>[] {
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
			type: "function",
			function: {
				name: name,
				...(description === undefined ? {} : { description: description }),
				...(parameters === undefined ? {} : { parameters: parameters }),
				...(strict === undefined ? {} : { strict: strict }),
			},
		});
	}
	return tools;
}

/**
 * 把 responses 的 tool_choice 直接写成 chat 的 tool_choice。
 *
 * 两边都有 auto/none/required 与指定函数；responses 的 allowed_tools 是 chat 没有的扩展，
 * 这里转成 chat 侧同名扩展；指定了不存在的名字时退回 required，避免上游因为缺参拒绝。
 * @param value - tool_choice 字段
 */
function convertToolChoice(value: unknown): unknown {
	if (typeof value === "string") {
		switch (value) {
			case "auto":
			case "none":
			case "required":
				return value;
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
			return "auto";
		case "none":
			return "none";
		case "required":
		case "any":
			return "required";
		case "function":
		case "tool": {
			const name = stringAt(record, "name") ?? stringAt(recordAt(record, "function"), "name");
			return name === undefined ? "required" : { type: "function", function: { name: name } };
		}
		case "allowed_tools": {
			const allowed = recordAt(record, "allowed_tools") ?? record;
			const names: string[] = [];
			for (const tool of asRecordArray(arrayAt(allowed, "tools"))) {
				const name = stringAt(tool, "name") ?? stringAt(recordAt(tool, "function"), "name");
				if (name !== undefined) {
					names.push(name);
				}
			}
			if (names.length === 0) {
				return "none";
			}
			return {
				type: "allowed_tools",
				allowed_tools: {
					mode: stringAt(allowed, "mode") === "required" ? "required" : "auto",
					tools: names.map((name) => ({ type: "function", function: { name: name } })),
				},
			};
		}
		default:
			return undefined;
	}
}

/**
 * 把 responses 的 text.format 直接写成 chat 的 response_format。
 *
 * 纯文本在 chat 里没有对应字段，返回 undefined 表示不写；json_schema 只是换个包装：
 * responses 平铺 name/schema/strict，chat 要求放进 json_schema 对象。
 * @param value - text.format 字段
 */
function convertResponseFormat(value: unknown): Record<string, unknown> | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	switch (stringAt(record, "type")) {
		case "text":
			return undefined;
		case "json_object":
			return { type: "json_object" };
		case "json_schema": {
			const name = stringAt(record, "name");
			const strict = booleanAt(record, "strict");
			const schema = record["schema"];
			return {
				type: "json_schema",
				json_schema: {
					...(name === undefined ? {} : { name: name }),
					...(schema === undefined ? {} : { schema: schema }),
					...(strict === undefined ? {} : { strict: strict }),
				},
			};
		}
		default:
			return undefined;
	}
}

/**
 * 汇总 responses reasoning 条目的思考文本。
 *
 * 上游通常只给 summary；没有 summary 时才退回 content，两者都缺就返回空串，调用方据此
 * 决定是否创建空助手消息（旧管线会保留这条空消息，这里保持一致）。
 * @param item - reasoning 条目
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

/**
 * 把 input 字段归一化为条目数组。
 * @param input - responses 的 input 字段
 */
function readInputItems(input: unknown): unknown[] {
	if (typeof input === "string") {
		return [input];
	}
	if (Array.isArray(input)) {
		return input;
	}
	return asRecord(input) === undefined ? [] : [input];
}

/**
 * 编码工具结果内容：纯文本时用字符串，带图片或文件时用内容数组。
 * @param pieces - 工具结果素材
 */
function toolResultContent(pieces: readonly ChatContentPiece[]): unknown {
	const texts: string[] = [];
	for (const piece of pieces) {
		if (piece.kind === "text") {
			texts.push(piece.text);
		}
	}
	const hasMedia = pieces.some((piece) => piece.kind !== "text");
	return hasMedia ? convertContent(pieces, "user") : texts.join("");
}

/**
 * 把 responses 请求体翻译成 chat 请求体。
 * @param body - responses 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const system: ChatContentPiece[] = [];
	const messages: ChatMessageRecord[] = [];
	let assistant: AssistantDraft | undefined;

	const flushAssistant = (): void => {
		if (assistant === undefined) {
			return;
		}
		appendChatMessage(messages, encodeAssistant(assistant));
		assistant = undefined;
	};
	const ensureAssistant = (): AssistantDraft => {
		if (assistant === undefined) {
			assistant = { pieces: [], thinking: [], toolCalls: [], refusal: "" };
		}
		return assistant;
	};

	// instructions 与 system/developer 消息在 chat 里只有一条 system 消息可放，按出现顺序拼接。
	const instructions = body["instructions"];
	if (typeof instructions === "string") {
		if (instructions.length > 0) {
			system.push({ kind: "text", text: instructions });
		}
	} else {
		system.push(...decodeContent(instructions).pieces);
	}

	const items = readInputItems(body["input"]);
	// chat 只允许对已声明的调用回填 tool 消息，所以先收齐全部调用 ID 再判断结果是否可配对。
	const knownCallIds = new Set<string>();
	for (const raw of items) {
		const item = asRecord(raw);
		if (item === undefined || stringAt(item, "type") !== "function_call") {
			continue;
		}
		const name = stringAt(item, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const callId = stringAt(item, "call_id", "id");
		if (callId !== undefined) {
			knownCallIds.add(callId);
		}
	}

	for (const raw of items) {
		if (typeof raw === "string") {
			flushAssistant();
			appendChatMessage(messages, { role: "user", content: raw });
			continue;
		}
		const item = asRecord(raw);
		if (item === undefined) {
			continue;
		}
		const type = stringAt(item, "type") ?? "message";
		if (type === "message") {
			const role = stringAt(item, "role") ?? "user";
			const decoded = decodeContent(item["content"]);
			if (role === "system" || role === "developer") {
				// chat 的 system 消息只承载文字与图片，文件在系统提示里没有稳定写法。
				for (const piece of decoded.pieces) {
					if (piece.kind === "text" || piece.kind === "image") {
						system.push(piece);
					}
				}
				continue;
			}
			if (role === "assistant") {
				// 正文条目会结束当前助手消息：之前累积的 reasoning 与 function_call 先落地。
				const pending = assistant;
				assistant = undefined;
				if (pending !== undefined || decoded.pieces.length > 0 || decoded.refusal.length > 0) {
					const draft = pending ?? { pieces: [], thinking: [], toolCalls: [], refusal: "" };
					draft.pieces.push(...decoded.pieces);
					draft.refusal += decoded.refusal;
					appendChatMessage(messages, encodeAssistant(draft));
				}
				continue;
			}
			flushAssistant();
			if (decoded.pieces.length > 0 || decoded.refusal.length > 0) {
				appendChatMessage(messages, { role: "user", content: convertContent(decoded.pieces, "user") });
			}
			continue;
		}
		if (type === "function_call") {
			const name = stringAt(item, "name");
			if (name === undefined || name.length === 0) {
				continue;
			}
			ensureAssistant().toolCalls.push({
				id: stringAt(item, "call_id", "id") ?? generateId("call"),
				name: name,
				arguments: stringifyArguments(item["arguments"]),
			});
			continue;
		}
		if (type === "function_call_output") {
			flushAssistant();
			const output = item["output"];
			const decoded = decodeContent(output);
			const hasParts = decoded.pieces.length > 0 || decoded.refusal.length > 0;
			const pieces: ChatContentPiece[] = hasParts
				? decoded.pieces
				: [{ kind: "text", text: typeof output === "string" ? output : "" }];
			const toolCallId = stringAt(item, "call_id", "id") ?? "";
			const content = toolResultContent(pieces);
			// 配不上任何声明的结果无法用 tool 角色表达，降级为普通用户消息。
			if (knownCallIds.has(toolCallId)) {
				messages.push({ role: "tool", tool_call_id: toolCallId, content: content });
			} else {
				appendChatMessage(messages, { role: "user", content: content });
			}
			continue;
		}
		if (type === "reasoning") {
			// 旧管线即使思考文本为空也会创建助手消息，保留这条空消息以免行为漂移。
			const draft = ensureAssistant();
			const text = reasoningItemText(item);
			if (text.length > 0) {
				draft.thinking.push(text);
			}
		}
	}
	flushAssistant();

	// chat 只接受一条 system 消息，而且它必须排在对话之前；纯空文本的 system 不写。
	const systemContent = convertContent(system, "system");
	const encoded: ChatMessageRecord[] = [];
	if (system.length > 0 && !(typeof systemContent === "string" && systemContent.length === 0)) {
		encoded.push({ role: "system", content: systemContent });
	}
	encoded.push(...messages);
	if (encoded.length === 0) {
		encoded.push({ role: "user", content: "" });
	}
	const result: Record<string, unknown> = { model: context.upstreamModel, messages: encoded };
	const tools = convertTools(body["tools"]);
	if (tools.length > 0) {
		result["tools"] = tools;
	}
	const toolChoice = convertToolChoice(body["tool_choice"]);
	if (toolChoice !== undefined) {
		result["tool_choice"] = toolChoice;
	}
	const parallel = booleanAt(body, "parallel_tool_calls");
	if (parallel !== undefined) {
		result["parallel_tool_calls"] = parallel;
	}
	const maxTokens = numberAt(body, "max_output_tokens");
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
	result["stream"] = booleanAt(body, "stream") === true;
	const format = convertResponseFormat(recordAt(body, "text")?.["format"]);
	if (format !== undefined) {
		result["response_format"] = format;
	}
	const user = stringAt(body, "user");
	if (user !== undefined) {
		result["user"] = user;
	}
	const promptCacheKey = stringAt(body, "prompt_cache_key");
	if (promptCacheKey !== undefined) {
		result["prompt_cache_key"] = promptCacheKey;
	}
	const serviceTier = stringAt(body, "service_tier");
	if (serviceTier !== undefined) {
		result["service_tier"] = serviceTier;
	}
	const metadata = recordAt(body, "metadata");
	if (metadata !== undefined) {
		result["metadata"] = metadata;
	}
	// responses 的 reasoning.effort 大小写不敏感，chat 只认小写档位；summary 在 chat 里没有对应字段。
	const effort = stringAt(recordAt(body, "reasoning"), "effort");
	if (effort !== undefined) {
		result["reasoning_effort"] = effort.toLowerCase();
	}
	return result;
};
