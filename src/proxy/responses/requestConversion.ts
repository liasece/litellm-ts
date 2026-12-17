/**
 * 客户端 Responses 请求到上游 chat / 原生请求的转换。
 *
 * 这里只做「客户端输入 → 上游输入」这一个方向：消息序列、可选参数与原生请求体。它依赖响应
 * 方向的片段转换来复用内容片段的映射规则，但反方向不依赖本文件，避免两边互相引用后无法单独
 * 理解任何一侧。
 */

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { projectHistoricalResponseImages } from "../ResponsesImageHistory";
import { ApiError } from "../../core/api/ApiError";
import { customToolArguments } from "../../protocol/shared/responsesCustomTool";
import { chatContentToResponsesContent, chatMessagesToResponsesInput } from "./responseConversion";
import { mergeResponsesToolDeclarations, normalizeResponsesToolChoice } from "./toolRegistry";
import type {
	ChatMessage,
	NativeCapabilityWindow,
	ResponsesCreateRequest,
	ResponsesCustomToolCallItem,
	ResponsesCustomToolCallOutputItem,
	ResponsesFunctionCallItem,
	ResponsesFunctionCallOutputItem,
	ResponsesInputItem,
	ResponsesTool,
	ResponsesToolDeclarations,
	ResponsesToolRegistry,
} from "./types";

/**
 * 收集 Responses 请求声明的有效工具。
 *
 * Responses Lite 把工具声明放进 input 的 additional_tools 条目，顶层 tools 可能缺省。两种位置
 * 合成同一份有效清单：顶层在前，additional_tools 按输入顺序追加。条目本身不是消息，
 * 消息转换与 token 计数都不应把它当成一轮对话。
 * @param body - 客户端 Responses 请求体
 * @returns 顶层声明、有效清单，以及请求是否显式声明过工具
 * @throws {ApiError} additional_tools 条目缺少 tools 数组时
 */
export function collectResponsesToolDeclarations(body: ResponsesCreateRequest): ResponsesToolDeclarations {
	const topLevel: ResponsesTool[] = Array.isArray(body.tools) ? body.tools : [];
	const additionalTools: ResponsesTool[] = [];
	if (Array.isArray(body.input)) {
		for (const [index, item] of body.input.entries()) {
			if (!item || typeof item !== "object" || item.type !== "additional_tools") {
				continue;
			}
			const tools = item["tools"];
			if (!Array.isArray(tools)) {
				throw ApiError.badRequest(`Invalid 'input[${index}].tools': expected an array`);
			}
			for (const tool of tools) {
				if (typeof tool === "object" && tool !== null) {
					additionalTools.push(tool as ResponsesTool);
				}
			}
		}
	}
	return {
		topLevel: topLevel,
		effective: mergeResponsesToolDeclarations(topLevel, additionalTools),
		hasTools: Array.isArray(body.tools) || additionalTools.length > 0,
	};
}

/**
 * chat 消息无法承载的 Responses 原生条目。
 *
 * Codex 一类客户端会把托管搜索、工具检索执行轨迹与上下文胶囊原样放进历史 input。
 * 原生 Responses 请求体仍保留这些条目，chat 转换只能跳过，避免把已知历史当成未知
 * item 直接拒绝。custom 工具调用有等价的 function 参数包装，单独转换而不是跳过。
 */
const CHAT_UNREPRESENTABLE_INPUT_ITEM_TYPES: ReadonlySet<string> = new Set([
	"web_search_call",
	"tool_search_call",
	"tool_search_output",
	"compaction",
]);

/**
 * 把 Responses 输入转换成 chat 消息序列。
 *
 * reasoning item 在这里被丢弃：chat 协议无法安全回放加密或供应商私有的思考内容，保留相邻的
 * assistant 消息与函数调用已经足够表达对话状态。
 * @param input - 请求里的对话输入（字符串或 item 数组）
 * @param instructions - 请求里的系统指令
 * @param toolRegistry - 工具名映射表
 * @param nativeImages - 是否面向原生 Responses 上游，决定历史图片的回放形态
 * @returns chat 形态的消息序列
 * @throws {ApiError} input item 结构不受支持时
 */
export function buildResponsesMessages(
	input: string | ResponsesInputItem[] | undefined,
	instructions: string | undefined,
	toolRegistry: ResponsesToolRegistry,
	nativeImages = false,
): ChatMessage[] {
	const messages: ChatMessage[] = [];
	if (instructions) {
		messages.push({ role: "developer", content: instructions });
	}
	if (typeof input === "string") {
		messages.push({ role: "user", content: input });
		return messages;
	}
	if (!Array.isArray(input)) {
		throw ApiError.badRequest("input 必须是字符串或 item 数组");
	}
	const customCallIds = new Set<string>();
	for (const item of projectHistoricalResponseImages(input as Record<string, unknown>[], false, nativeImages)) {
		if (!item || typeof item !== "object") {
			throw ApiError.badRequest("input item 格式无效");
		}
		if (item.type === "additional_tools") {
			// Responses Lite 用这类条目携带工具声明；它们只进入工具清单，不是对话消息。
			continue;
		}
		if (typeof item.type === "string" && CHAT_UNREPRESENTABLE_INPUT_ITEM_TYPES.has(item.type)) {
			continue;
		}
		if (item.type === "reasoning") {
			// Native Responses requests retain the original item in the separately
			// preserved request body. Chat-compatible protocols cannot safely replay
			// encrypted or provider-specific reasoning, so omit it while retaining the
			// adjacent assistant message or function call that carries conversation state.
			continue;
		}
		if (item.type === "function_call_output" || item.type === "custom_tool_call_output") {
			const output = item as ResponsesFunctionCallOutputItem | ResponsesCustomToolCallOutputItem;
			if (item.type === "custom_tool_call_output" && !customCallIds.has(output.call_id)) {
				// 未声明或未配对的 custom 输出仍无法用 chat 的 tool 角色表达。
				continue;
			}
			messages.push({ role: "tool", tool_call_id: output.call_id, content: responseContentToChatContent(output.output) });
			continue;
		}
		if (item.type === "function_call") {
			const call = item as ResponsesFunctionCallItem;
			appendResponsesChatMessage(messages, {
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: call.call_id ?? call.id ?? `call_${randomUUID()}`,
						type: "function",
						function: { name: toolRegistry.toChatName(call.name, call.namespace), arguments: call.arguments },
					},
				],
			});
			continue;
		}
		if (item.type === "custom_tool_call") {
			const call = item as ResponsesCustomToolCallItem;
			const mapped = toolRegistry.fromChatName(toolRegistry.toChatName(call.name, call.namespace));
			if (mapped.custom !== true) {
				continue;
			}
			customCallIds.add(call.call_id ?? call.id ?? "");
			appendResponsesChatMessage(messages, {
				role: "assistant",
				content: null,
				tool_calls: [
					{
						id: call.call_id ?? call.id ?? `call_${randomUUID()}`,
						type: "function",
						function: {
							name: toolRegistry.toChatName(call.name, call.namespace),
							arguments: customToolArguments(typeof call.input === "string" ? call.input : ""),
						},
					},
				],
			});
			continue;
		}
		if (item.type === "input_text" && typeof item["text"] === "string") {
			messages.push({ role: "user", content: item["text"] });
			continue;
		}
		if ((item.type === undefined || item.type === "message") && typeof item["role"] === "string" && "content" in item) {
			appendResponsesChatMessage(messages, { role: item["role"], content: responseContentToChatContent(item["content"]) });
			continue;
		}
		throw ApiError.badRequest(`不支持的 input item type: ${String(item.type)}`);
	}
	return messages;
}

/**
 * Responses may represent one assistant turn as several text and function-call items.
 * Chat must keep that turn in one message so every tool result belongs to the same batch.
 * @param messages
 * @param message
 */
function appendResponsesChatMessage(messages: ChatMessage[], message: ChatMessage): void {
	const previous = messages.at(-1);
	if (message.role !== "assistant" || previous?.role !== "assistant") {
		messages.push(message);
		return;
	}

	if (message.content !== null && message.content !== undefined) {
		if (previous.content === null || previous.content === undefined) {
			previous.content = message.content;
		} else if (typeof previous.content === "string" && typeof message.content === "string") {
			previous.content += message.content;
		} else {
			previous.content = [
				...(Array.isArray(previous.content) ? previous.content : [{ type: "text", text: previous.content }]),
				...(Array.isArray(message.content) ? message.content : [{ type: "text", text: message.content }]),
			];
		}
	}
	if (message.tool_calls) {
		previous.tool_calls = [...(previous.tool_calls ?? []), ...message.tool_calls];
	}
}

function responseContentToChatContent(content: unknown): unknown {
	if (typeof content === "string" || content === null) {
		return content;
	}
	if (!Array.isArray(content)) {
		return typeof content === "object" && content !== null ? JSON.stringify(content) : String(content ?? "");
	}
	const textParts = content.filter(
		(part): part is { type: string; text: string } =>
			typeof part === "object" && part !== null && typeof part["type"] === "string" && typeof part["text"] === "string",
	);
	if (textParts.length === content.length) {
		return textParts.map((part) => part.text).join("");
	}
	return content.map((part) => {
		if (typeof part !== "object" || part === null) {
			return { type: "text", text: String(part) };
		}
		if ((part["type"] === "input_text" || part["type"] === "output_text") && typeof part["text"] === "string") {
			return { type: "text", text: part["text"] };
		}
		if (part["type"] === "input_image") {
			if (typeof part["image_url"] !== "string" || part["image_url"].length === 0) {
				if (typeof part["file_id"] === "string") {
					throw ApiError.badRequest("当前 Responses-to-Chat 兼容层不支持 input_image.file_id；请使用 image_url");
				}
				throw ApiError.badRequest("input_image.image_url 字段缺失");
			}
			return { type: "image_url", image_url: { url: part["image_url"], detail: part["detail"] } };
		}
		if (part["type"] === "input_file") {
			throw ApiError.badRequest("当前 Responses-to-Chat 兼容层不支持 input_file");
		}
		return part;
	});
}

/**
 * 构造随路由参数下发的原生 Responses 请求体。
 * @param body - 客户端原始请求体
 * @param toolRegistry - 工具名映射表
 * @returns 工具声明换成 Responses 形态的请求体副本
 */
export function buildNativeResponsesRequestBody(
	body: ResponsesCreateRequest,
	toolRegistry: ResponsesToolRegistry,
): Record<string, unknown> {
	const nativeBody = structuredClone(body) as Record<string, unknown>;
	// 只替换真正的顶层声明：tools 缺省或为 null 时保持客户端原样，避免给 Responses Lite
	// 上游凭空插入一个空 tools 数组（它会触发上游对保留工具的重新校验）。
	if (Array.isArray(body.tools)) {
		nativeBody["tools"] = toolRegistry.responsesTools;
	}
	return nativeBody;
}

/**
 * 保留原生 Responses 项、固定前缀与能力续写的顺序。
 * @param requestBody - 客户端原始 Responses 请求体
 * @param messages - 能力循环当前的 chat 消息
 * @param originalMessages - 客户端原始消息
 * @param window - 能力注入相对客户端消息的位置
 * @param toolRegistry - 工具名映射表
 */
export function buildPreservedNativeResponsesInput(
	requestBody: ResponsesCreateRequest,
	messages: Array<Record<string, unknown>>,
	originalMessages: Array<Record<string, unknown>>,
	window: NativeCapabilityWindow,
	toolRegistry: ResponsesToolRegistry,
): Record<string, unknown>[] {
	const injectedMessages = messages.slice(0, window.headCount);
	const originalEnd = window.headCount + originalMessages.length;
	const currentOriginalMessages = messages.slice(window.headCount, originalEnd);
	const continuationMessages = messages.slice(originalEnd);
	const originalInput =
		typeof requestBody.input === "string"
			? [{ type: "message", role: "user", content: [{ type: "input_text", text: requestBody.input }] }]
			: Array.isArray(requestBody.input)
				? requestBody.input
				: [];
	// Reasoning items disappear and consecutive assistant items merge in the Chat view. Match
	// changed content by its public identity, never by its native array offset.
	const changed = new Map<string, unknown>();
	const changedRoles = new Set<unknown>();
	const keyFor = (role: unknown, id: unknown, content: unknown) => JSON.stringify([role, id, content]);
	for (const [index, original] of originalMessages.entries()) {
		const current = currentOriginalMessages[index];
		if (current && !isDeepStrictEqual(original["content"], current["content"])) {
			changedRoles.add(original["role"]);
			changed.set(keyFor(original["role"], original["tool_call_id"], original["content"]), current["content"]);
		}
	}
	const preservedInput = originalInput.map((item) => {
		const cloned = structuredClone(item) as Record<string, unknown>;
		const tool = item.type === "function_call_output";
		const role = tool ? "tool" : cloned.role;
		if (!changedRoles.has(role) || (!tool && cloned.type !== undefined && cloned.type !== "message")) {
			return cloned;
		}
		const source = tool ? cloned.output : cloned.content;
		const key = keyFor(role, tool ? cloned.call_id : undefined, responseContentToChatContent(source));
		if (changed.has(key)) {
			cloned[tool ? "output" : "content"] = chatContentToResponsesContent(changed.get(key), String(role));
		}
		return cloned;
	});
	return [
		...chatMessagesToResponsesInput(injectedMessages, toolRegistry),
		...preservedInput,
		...chatMessagesToResponsesInput(continuationMessages, toolRegistry),
	];
}

/**
 * 把 Responses 请求体翻译成下发给上游的 chat 参数。
 *
 * model、input、instructions 由消息与路由参数单独承载，这里剔除；max_output_tokens 与
 * reasoning 改写成 chat 侧语义相同的字段。
 * @param body - 客户端原始请求体
 * @param toolRegistry - 工具名映射表
 * @returns 透传给上游的可选参数
 */
export function buildResponsesOptionalParams(body: ResponsesCreateRequest, toolRegistry: ResponsesToolRegistry): Record<string, unknown> {
	const optionalParams: Record<string, unknown> = { ...body };
	delete optionalParams["model"];
	delete optionalParams["input"];
	delete optionalParams["instructions"];
	if (typeof body.max_output_tokens === "number" && optionalParams["max_completion_tokens"] === undefined) {
		optionalParams["max_completion_tokens"] = body.max_output_tokens;
	}
	delete optionalParams["max_output_tokens"];
	const reasoning = body.reasoning as Record<string, unknown> | undefined;
	if (typeof reasoning?.["effort"] === "string" && optionalParams["reasoning_effort"] === undefined) {
		optionalParams["reasoning_effort"] = reasoning["effort"];
	}
	delete optionalParams["reasoning"];
	if (toolRegistry.declaresTools) {
		optionalParams["tools"] = toolRegistry.chatTools;
	} else {
		delete optionalParams["tools"];
	}
	if (body.tool_choice !== undefined) {
		const toolChoice = normalizeResponsesToolChoice(body.tool_choice, toolRegistry);
		if (toolChoice === undefined) {
			delete optionalParams["tool_choice"];
		} else {
			optionalParams["tool_choice"] = toolChoice;
		}
	}
	return optionalParams;
}
