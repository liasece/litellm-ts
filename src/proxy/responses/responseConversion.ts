/**
 * 上游结果到 Responses 协议对象的转换（响应方向）。
 *
 * chat completion 与原生 Responses 两种上游都要落到同一套对外结构：output item、usage、
 * 工具名还原。这些函数只做纯数据翻译，不发事件、不记账，因此流式与非流式路径都能复用。
 */

import { randomUUID } from "node:crypto";
import type { BuiltinGeneratedImage } from "../../capabilities/ImageGenerationCapability";
import { reasoningTextFromBlock } from "../../core/utils/contentFields";
import { toChatUsage } from "../../core/utils/usage";
import { customToolArguments, unwrapCustomToolInput } from "../../protocol/shared/responsesCustomTool";
import type { ThinkingBlock, ToolCall } from "../../types/openai";
import { restoreNativeFunctionCallItem } from "./toolRegistry";
import type {
	ResponseError,
	ResponseOutputItem,
	ResponseUsage,
	ResponsesCreateRequest,
	ResponsesToolRegistry,
	StandardResponseObject,
} from "./types";

/**
 * 把 chat 消息还原成 Responses item，供原生上游续写历史。
 * @param messages - chat 形态的消息
 * @param toolRegistry - 工具名映射表
 * @returns Responses item 列表
 */
export function chatMessagesToResponsesInput(
	messages: Array<Record<string, unknown>>,
	toolRegistry: ResponsesToolRegistry,
): Record<string, unknown>[] {
	const input: Record<string, unknown>[] = [];
	const customCallIds = new Set<string>();
	for (const message of messages) {
		const role = typeof message["role"] === "string" ? message["role"] : "user";
		if (role === "tool" && typeof message["tool_call_id"] === "string") {
			const callId = message["tool_call_id"];
			input.push({
				type: customCallIds.has(callId) ? "custom_tool_call_output" : "function_call_output",
				call_id: callId,
				output: typeof message["content"] === "string" ? message["content"] : JSON.stringify(message["content"] ?? ""),
			});
			continue;
		}
		if (message["content"] !== null && message["content"] !== undefined) {
			input.push({
				type: "message",
				role: role,
				content: chatContentToResponsesContent(message["content"], role),
			});
		}
		const toolCalls = Array.isArray(message["tool_calls"]) ? (message["tool_calls"] as ToolCall[]) : [];
		for (const toolCall of toolCalls) {
			const mapped = toolRegistry.fromChatName(toolCall.function.name);
			if (mapped.custom === true) {
				customCallIds.add(toolCall.id);
				input.push({
					type: "custom_tool_call",
					call_id: toolCall.id,
					name: mapped.name,
					...(mapped.namespace ? { namespace: mapped.namespace } : {}),
					input: unwrapCustomToolInput(toolCall.function.arguments),
				});
			} else {
				input.push({
					type: "function_call",
					call_id: toolCall.id,
					name: mapped.name,
					...(mapped.namespace ? { namespace: mapped.namespace } : {}),
					arguments: toolCall.function.arguments,
				});
			}
		}
	}
	return input;
}

/**
 * 把 chat 内容片段转换成 Responses 内容片段。
 *
 * 文本类型随角色变化：assistant 用 output_text，其余用 input_text；图片从 image_url 形态
 * 改写成 input_image，未知片段类型原样克隆。
 * @param content - chat 侧内容
 * @param role - 该消息的角色
 * @returns Responses 内容片段数组
 */
export function chatContentToResponsesContent(content: unknown, role: string): unknown {
	const textType = role === "assistant" ? "output_text" : "input_text";
	if (typeof content === "string") {
		return [{ type: textType, text: content }];
	}
	if (!Array.isArray(content)) {
		return [{ type: textType, text: JSON.stringify(content ?? "") }];
	}
	return content.map((rawPart) => {
		if (typeof rawPart !== "object" || rawPart === null) {
			return { type: textType, text: String(rawPart ?? "") };
		}
		const part = rawPart as Record<string, unknown>;
		if (part["type"] === "text" && typeof part["text"] === "string") {
			return { type: textType, text: part["text"] };
		}
		if (part["type"] === "image_url") {
			const imageUrl = part["image_url"];
			const url =
				typeof imageUrl === "string"
					? imageUrl
					: typeof imageUrl === "object" && imageUrl !== null
						? (imageUrl as Record<string, unknown>)["url"]
						: undefined;
			if (typeof url === "string") {
				const detail = typeof imageUrl === "object" && imageUrl !== null ? (imageUrl as Record<string, unknown>).detail : undefined;
				return { type: "input_image", image_url: url, ...(detail === undefined ? {} : { detail: detail }) };
			}
		}
		return structuredClone(part);
	});
}

/**
 * 把原生 Responses 结果压成 chat completion，供能力循环统一处理。
 *
 * 只搬运能力循环需要的正文、拒答、思考与工具调用；以 `_` 开头的私有字段原样带到结果上，
 * 不进入公开字段。
 * @param result - 原生 Responses 结果
 * @param toolRegistry - 工具名映射表
 * @param status - 流式快照只表示接收进度，结束状态取自上游终态事件
 * @returns chat completion 形态的结果
 */
export function mapNativeResponsesToChatCompletion(
	result: Record<string, unknown>,
	toolRegistry: ResponsesToolRegistry,
	status: unknown = result["status"],
): Record<string, unknown> {
	const output = Array.isArray(result["output"]) ? (result["output"] as Array<Record<string, unknown>>) : [];
	const toolCalls: ToolCall[] = [];
	const text: string[] = [];
	const refusal: string[] = [];
	const reasoning: string[] = [];
	for (const item of output) {
		if ((item["type"] === "function_call" || item["type"] === "custom_tool_call") && typeof item["name"] === "string") {
			// 能力循环会执行返回的函数。截断时即使参数前缀恰好是合法 JSON，也不能当成完整指令。
			if (status === "incomplete" || item["status"] === "incomplete") {
				continue;
			}
			const namespace = typeof item["namespace"] === "string" ? item["namespace"] : undefined;
			const custom = item["type"] === "custom_tool_call";
			toolCalls.push({
				id: typeof item["call_id"] === "string" ? item["call_id"] : String(item["id"] ?? `call_${randomUUID()}`),
				type: "function",
				function: {
					name: toolRegistry.toChatName(item["name"], namespace),
					arguments: custom
						? customToolArguments(typeof item["input"] === "string" ? item["input"] : "")
						: typeof item["arguments"] === "string"
							? item["arguments"]
							: JSON.stringify(item["arguments"] ?? {}),
				},
			});
			continue;
		}
		if (item["type"] === "message" && Array.isArray(item["content"])) {
			for (const content of item["content"] as Array<Record<string, unknown>>) {
				if ((content["type"] === "output_text" || content["type"] === "text") && typeof content["text"] === "string") {
					text.push(content["text"]);
				}
				if (content["type"] === "refusal" && typeof content["refusal"] === "string") {
					refusal.push(content["refusal"]);
				}
			}
			continue;
		}
		if (item["type"] === "reasoning") {
			const itemText = reasoningTextFromBlock(item, ["text", "content"]);
			if (itemText.length > 0) {
				reasoning.push(itemText);
			}
		}
	}
	const usage = result["usage"] as Record<string, unknown> | undefined;
	const message: Record<string, unknown> = {
		role: "assistant",
		content: text.length > 0 ? text.join("") : null,
		...(refusal.length > 0 ? { refusal: refusal.join("") } : {}),
		...(reasoning.length > 0 ? { reasoning_content: reasoning.join("\n") } : {}),
		...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
	};
	const chatResult: Record<string, unknown> = {
		id: result["id"],
		created: result["created_at"],
		model: result["model"],
		choices: [
			{
				index: 0,
				finish_reason: status === "incomplete" ? "length" : toolCalls.length > 0 ? "tool_calls" : "stop",
				message: message,
			},
		],
		usage: toChatUsage(usage ?? {}),
		_responseProtocol: "chat_completions",
	};
	for (const [key, value] of Object.entries(result)) {
		if (key.startsWith("_") && key !== "_responseProtocol") {
			chatResult[key] = value;
		}
	}
	return chatResult;
}

/**
 * 把 chat completion 映射成对外的 Responses 对象。
 *
 * 空白思考不生成 output item，免得客户端渲染空思考区；图片与工具调用按出现顺序追加。
 * @param result - 上游 chat completion
 * @param request - 客户端原始请求体
 * @param toolRegistry - 工具名映射表
 * @returns 对外 Responses 对象
 */
export function mapChatCompletionToResponse(
	result: Record<string, unknown>,
	request: ResponsesCreateRequest,
	toolRegistry: ResponsesToolRegistry,
): StandardResponseObject {
	const responseId = toResponseId(result["id"]);
	const createdAt = typeof result["created"] === "number" ? result["created"] : Math.floor(Date.now() / 1000);
	const model = typeof result["model"] === "string" ? result["model"] : request.model!;
	const choice = Array.isArray(result["choices"]) ? (result["choices"][0] as Record<string, unknown> | undefined) : undefined;
	const message = (choice?.["message"] as Record<string, unknown> | undefined) ?? {};
	const finishReason = typeof choice?.["finish_reason"] === "string" ? choice["finish_reason"] : "stop";
	const output: ResponseOutputItem[] = [];
	const reasoning = extractReasoningText(message);
	// 上游可能只产出空白（实测是一个空格、reasoning_tokens 为 1）；为空时不生成 output item，
	// 免得客户端渲染出一个没有内容的思考区。
	if (reasoning.trim().length > 0) {
		output.push(buildReasoningItem(responseId, output.length, reasoning));
	}
	const text = typeof message["content"] === "string" ? message["content"] : "";
	const refusal = typeof message["refusal"] === "string" ? message["refusal"] : "";
	if (text.length > 0 || refusal.length > 0) {
		output.push(buildMessageItem(responseId, output.length, text, refusal));
	}
	for (const toolCall of (message["tool_calls"] as ToolCall[] | undefined) ?? []) {
		output.push(buildFunctionCallItem(responseId, output.length, toolCall, toolRegistry));
	}
	for (const image of (result["_builtinGeneratedImages"] as BuiltinGeneratedImage[] | undefined) ?? []) {
		output.push({
			id: image.id,
			type: "image_generation_call",
			status: "completed",
			result: image.b64Json,
			output_format: image.outputFormat,
			size: image.size ?? "auto",
			quality: image.quality ?? "auto",
			background: image.background ?? "auto",
		});
	}
	const usage = mapResponseUsage(result["usage"] as Record<string, unknown> | undefined);
	const status = finishReason === "length" ? "incomplete" : finishReason === "content_filter" ? "failed" : "completed";
	const error = status === "failed" ? { code: "content_filter", message: "Response blocked by content filter" } : null;
	const response = buildResponseObject({
		id: responseId,
		createdAt: createdAt,
		status: status,
		error: error,
		instructions: request.instructions ?? null,
		model: model,
		output: output,
		usage: usage,
		request: request,
		incompleteDetails: status === "incomplete" ? { reason: "max_output_tokens" } : null,
	});
	return response;
}

/**
 * 清洗原生 Responses 结果后交给客户端。
 *
 * 去掉以 `_` 开头的网关内部字段，还原工具名与工具声明，并从 usage 里移除只在内部使用的
 * cost 字段。
 * @param result - 上游原生 Responses 结果
 * @param request - 客户端原始请求体
 * @param toolRegistry - 工具名映射表
 * @returns 可直接下发的响应对象
 */
export function buildNativeResponsesClientObject(
	result: Record<string, unknown>,
	request: ResponsesCreateRequest,
	toolRegistry: ResponsesToolRegistry,
): Record<string, unknown> {
	const publicResult = Object.fromEntries(Object.entries(result).filter(([key]) => !key.startsWith("_")));
	const response = structuredClone(publicResult) as Record<string, unknown>;
	restoreNativeResponsesPayload(response, request, toolRegistry);
	const usage =
		typeof response["usage"] === "object" && response["usage"] !== null && !Array.isArray(response["usage"])
			? ({ ...(response["usage"] as Record<string, unknown>) } as Record<string, unknown>)
			: undefined;
	if (usage) {
		delete usage["cost"];
		response["usage"] = usage;
	}
	return response;
}

/**
 * 还原原生 Responses 载荷里的工具名与工具声明。
 *
 * 同时处理顶层 item、response.output 与函数参数完成事件三种形状，因为这三处都会把
 * 压平后的 chat 函数名暴露给客户端。
 * @param payload - 待还原的事件或响应载荷
 * @param request - 客户端原始请求体
 * @param toolRegistry - 工具名映射表
 */
export function restoreNativeResponsesPayload(
	payload: Record<string, unknown>,
	request: ResponsesCreateRequest,
	toolRegistry: ResponsesToolRegistry,
): void {
	restoreNativeFunctionCallItem(payload["item"], toolRegistry);
	const response =
		typeof payload["response"] === "object" && payload["response"] !== null && !Array.isArray(payload["response"])
			? (payload["response"] as Record<string, unknown>)
			: payload["object"] === "response"
				? payload
				: undefined;
	if (response) {
		for (const item of Array.isArray(response["output"]) ? response["output"] : []) {
			restoreNativeFunctionCallItem(item, toolRegistry);
		}
		if (request.tools !== undefined) {
			response["tools"] = structuredClone(request.tools);
		}
		if (request.tool_choice !== undefined) {
			response["tool_choice"] = structuredClone(request.tool_choice);
		}
	}
	if (payload["type"] === "response.function_call_arguments.done" && typeof payload["name"] === "string") {
		const toolName =
			typeof payload["namespace"] === "string"
				? { name: payload["name"], namespace: payload["namespace"] }
				: toolRegistry.fromChatName(payload["name"]);
		payload["name"] = toolName.name;
		if (toolName.namespace !== undefined) {
			payload["namespace"] = toolName.namespace;
		}
	}
}

/**
 * 按公开协议拼装 Responses 对象。
 * @param input - 已算好的响应字段与客户端原始请求
 * @returns 对外 Responses 对象
 */
export function buildResponseObject(input: {
	id: string;
	createdAt: number;
	status: StandardResponseObject["status"];
	error: ResponseError | null;
	instructions: string | null;
	model: string;
	output: ResponseOutputItem[];
	usage: ResponseUsage | null;
	request: ResponsesCreateRequest;
	incompleteDetails?: Record<string, unknown> | null;
}): StandardResponseObject {
	return {
		id: input.id,
		object: "response",
		created_at: input.createdAt,
		completed_at: input.status === "completed" ? Math.floor(Date.now() / 1000) : null,
		status: input.status,
		error: input.error,
		incomplete_details: input.incompleteDetails ?? null,
		instructions: input.instructions,
		max_output_tokens: input.request.max_output_tokens ?? null,
		model: input.model,
		output: input.output,
		parallel_tool_calls: input.request.parallel_tool_calls ?? true,
		previous_response_id: input.request.previous_response_id ?? null,
		reasoning: input.request.reasoning ?? { effort: null, summary: null },
		store: false,
		temperature: input.request.temperature ?? 1,
		text: input.request.text ?? { format: { type: "text" } },
		tool_choice: input.request.tool_choice ?? "auto",
		tools: input.request.tools ?? [],
		top_p: input.request.top_p ?? 1,
		truncation: input.request.truncation ?? "disabled",
		usage: input.usage,
		user: input.request.user ?? null,
		metadata: input.request.metadata ?? {},
	};
}

function toResponseId(value: unknown): string {
	if (typeof value === "string" && value.startsWith("resp_")) {
		return value;
	}
	if (typeof value === "string" && value.length > 0) {
		const separator = value.indexOf("-");
		return `resp_${separator >= 0 ? value.slice(separator + 1) : value}`;
	}
	return `resp_${randomUUID()}`;
}

/**
 * 构造思考 output item。
 * @param responseId - 响应 ID，用作 item ID 前缀
 * @param index - item 在 output 中的下标
 * @param text - 思考正文
 * @returns 思考 output item
 */
export function buildReasoningItem(responseId: string, index: number, text: string): ResponseOutputItem {
	return {
		id: `${responseId}_reasoning_${index}`,
		type: "reasoning",
		status: "completed",
		summary: [],
		content: [{ type: "reasoning_text", text: text }],
	};
}

/**
 * 构造 message output item。
 * @param responseId - 响应 ID，用作 item ID 前缀
 * @param index - item 在 output 中的下标
 * @param text - 正文；为空时不生成 output_text part
 * @param refusal - 拒答文本；为空时不生成 refusal part
 * @returns message output item
 */
export function buildMessageItem(responseId: string, index: number, text: string, refusal = ""): ResponseOutputItem {
	const content: Array<Record<string, unknown>> = [];
	if (text.length > 0) {
		content.push({ type: "output_text", annotations: [], logprobs: [], text: text });
	}
	if (refusal.length > 0) {
		content.push({ type: "refusal", refusal: refusal });
	}
	return {
		id: `${responseId}_message_${index}`,
		type: "message",
		status: "completed",
		role: "assistant",
		content: content,
	};
}

function buildFunctionCallItem(
	responseId: string,
	index: number,
	toolCall: ToolCall,
	toolRegistry: ResponsesToolRegistry,
): ResponseOutputItem {
	const toolName = toolRegistry.fromChatName(toolCall.function.name);
	if (toolName.custom === true) {
		return {
			id: `${responseId}_custom_${index}`,
			type: "custom_tool_call",
			status: "completed",
			call_id: toolCall.id,
			name: toolName.name,
			...(toolName.namespace !== undefined ? { namespace: toolName.namespace } : {}),
			input: unwrapCustomToolInput(toolCall.function.arguments),
		};
	}
	return {
		id: `${responseId}_function_${index}`,
		type: "function_call",
		status: "completed",
		call_id: toolCall.id,
		name: toolName.name,
		...(toolName.namespace !== undefined ? { namespace: toolName.namespace } : {}),
		arguments: toolCall.function.arguments,
	};
}

function extractReasoningText(message: Record<string, unknown>): string {
	const segments: string[] = [];
	if (typeof message["reasoning_content"] === "string" && message["reasoning_content"].length > 0) {
		segments.push(message["reasoning_content"]);
	}
	for (const block of (message["thinking_blocks"] as ThinkingBlock[] | undefined) ?? []) {
		if (block.thinking && !segments.includes(block.thinking)) {
			segments.push(block.thinking);
		}
	}
	return segments.join("\n");
}

/**
 * 把上游用量归一化成对外 usage。
 *
 * 不同上游对输入、输出与缓存字段的命名不一致，这里按 chat 与 Responses 两套键名依次取值，
 * 缺失的明细记 0。
 * @param usage - 上游 usage
 * @returns 对外 usage；上游未给出时返回 null
 */
export function mapResponseUsage(usage: Record<string, unknown> | undefined): ResponseUsage | null {
	if (!usage) {
		return null;
	}
	const inputTokens = numberField(usage, "prompt_tokens", "input_tokens");
	const outputTokens = numberField(usage, "completion_tokens", "output_tokens");
	const inputDetails =
		(usage["prompt_tokens_details"] as Record<string, unknown> | undefined) ??
		(usage["input_tokens_details"] as Record<string, unknown> | undefined);
	const outputDetails =
		(usage["completion_tokens_details"] as Record<string, unknown> | undefined) ??
		(usage["output_tokens_details"] as Record<string, unknown> | undefined);
	return {
		input_tokens: inputTokens,
		input_tokens_details: {
			cached_tokens: numberField(inputDetails, "cached_tokens") || numberField(usage, "cache_read_input_tokens"),
		},
		output_tokens: outputTokens,
		output_tokens_details: { reasoning_tokens: numberField(outputDetails, "reasoning_tokens") },
		total_tokens: numberField(usage, "total_tokens") || inputTokens + outputTokens,
		...(typeof usage?.["cost"] === "number" && Number.isFinite(usage["cost"]) ? { cost: usage["cost"] } : {}),
	};
}

function numberField(record: Record<string, unknown> | undefined, ...keys: string[]): number {
	for (const key of keys) {
		if (typeof record?.[key] === "number") {
			return record[key] as number;
		}
	}
	return 0;
}
