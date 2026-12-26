/**
 * 流式 Responses 的事件映射与写出。
 *
 * 上游 chat chunk、原生 Responses 事件和被任意切块的 SSE 文本都要落到同一套下游事件序列：
 * open item、内容增量、完成事件、终态事件。坏帧处理、序号推进与「流结束至少要读到一帧」的
 * 判定也在这里，因为这些规则只有和事件写入放在一起才不会互相矛盾。
 */

import type { Response } from "express";
import { randomUUID } from "node:crypto";
import { ApiError } from "../../core/api/ApiError";
import { classifyClientError } from "../../core/api/ClientErrorCode";
import { isForwardableUpstreamHeader } from "../../core/api/upstreamHeaders";
import { markFirstContentFrame } from "../../spend/FirstContentFrame";
import { unwrapCustomToolInput } from "../../protocol/shared/responsesCustomTool";
import type { BuiltinGeneratedImage } from "../../capabilities/ImageGenerationCapability";
import type { Usage } from "../../types/openai";
import type { UpstreamLogContext } from "../../types/upstreamLog";
import { hasNativeResponsesContent, isRecord } from "../../core/stream/NativeResponsesAccumulator";
import { logger } from "./logging";
import { buildMessageItem, buildReasoningItem, buildResponseObject, mapResponseUsage } from "./responseConversion";
import type { ResponseError, ResponseOutputItem, ResponsesCreateRequest, ResponsesStreamState, StandardResponseObject } from "./types";

/**
 * 把上游终态响应体挂回日志上下文。
 *
 * 流式请求的终态响应只出现在最后一条事件里，而日志上下文记录的是请求；缺了这一步，失败
 * 日志看不到上游真正返回了什么。
 * @param context - 现有日志上下文
 * @param body - 上游终态响应体
 * @returns 带上响应体的新上下文；缺任一方时原样返回
 */
export function withUpstreamResponseBody(
	context: UpstreamLogContext | undefined,
	body: Record<string, unknown> | undefined,
): UpstreamLogContext | undefined {
	if (!context?.response || body === undefined) {
		return context;
	}
	return {
		...context,
		response: {
			...context.response,
			body: body,
		},
	};
}

/**
 * 原生流既可能是已解析事件，也可能是被任意切块的 SSE 文本；跨块帧需要保留残余缓冲。
 */
export function createNativeEventParser(): (raw: unknown) => Record<string, unknown>[] {
	let pending = "";
	return (raw: unknown): Record<string, unknown>[] => {
		if (typeof raw === "object" && raw !== null) {
			return [raw as Record<string, unknown>];
		}
		if (typeof raw !== "string") {
			return [];
		}
		pending += raw;
		const frames = pending.split("\n\n");
		pending = frames.pop() ?? "";
		const events: Record<string, unknown>[] = [];
		for (const frame of frames) {
			const dataLines = frame
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => line.slice(5).trimStart());
			if (dataLines.length === 0) {
				continue;
			}
			const payload = dataLines.join("\n").trim();
			if (payload.length === 0 || payload === "[DONE]") {
				continue;
			}
			try {
				const parsed = JSON.parse(payload) as unknown;
				if (typeof parsed === "object" && parsed !== null) {
					events.push(parsed as Record<string, unknown>);
				}
			} catch {
				// 非 JSON 帧（注释/心跳）忽略
			}
		}
		return events;
	};
}

/**
 * 原生流既可能是已解析事件，也可能是原始 SSE 文本，统一为事件对象。
 * @param raw - 上游返回的单个事件对象或整段 SSE 文本
 * @returns 解析后的事件对象列表；非 JSON 帧被丢弃
 */
export function toNativeResponseEvents(raw: unknown): Record<string, unknown>[] {
	if (typeof raw === "object" && raw !== null) {
		return [raw as Record<string, unknown>];
	}
	if (typeof raw !== "string") {
		return [];
	}
	const events: Record<string, unknown>[] = [];
	for (const frame of raw.split("\n\n")) {
		const dataLines = frame
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart());
		if (dataLines.length === 0) {
			continue;
		}
		const payload = dataLines.join("\n").trim();
		if (payload.length === 0 || payload === "[DONE]") {
			continue;
		}
		try {
			const parsed = JSON.parse(payload) as unknown;
			if (typeof parsed === "object" && parsed !== null) {
				events.push(parsed as Record<string, unknown>);
			}
		} catch {
			// 非 JSON 帧（注释/心跳）忽略
		}
	}
	return events;
}

/**
 * 原生 Responses 事件转内部 chat chunk：只有可见文本需要下行。
 * @param event - 单个原生 Responses 事件
 * @returns 对应 chat chunk；无可见文本增量时返回 undefined
 */
export function nativeResponsesEventToChatChunk(event: Record<string, unknown>): Record<string, unknown> | undefined {
	const type = typeof event["type"] === "string" ? event["type"] : "";
	if (type === "response.output_text.delta" && typeof event["delta"] === "string" && event["delta"].length > 0) {
		return { choices: [{ index: 0, delta: { content: event["delta"] }, finish_reason: null }] };
	}
	if (
		(type === "response.reasoning_text.delta" || type === "response.reasoning_summary_text.delta") &&
		typeof event["delta"] === "string" &&
		event["delta"].length > 0
	) {
		return { choices: [{ index: 0, delta: { reasoning_content: event["delta"] }, finish_reason: null }] };
	}
	return undefined;
}

/**
 * 记录并跳过一帧无法解释的上游数据。
 *
 * 只留计数与首帧摘要：一帧坏数据本身不该让客户端看到报错，但完全不留痕会让
 * 「上游一直在发垃圾」这种真实故障变成静默空回答，所以收尾时由
 * `assertStreamReadable` 依据计数决定是否失败。
 * @param state - 当前流状态
 * @param reason - 判定为不可读的原因
 * @param frame - 原始帧，仅用于首次诊断日志
 */
function skipUnreadableChunk(state: ResponsesStreamState, reason: string, frame: unknown): void {
	state.unreadableFrames++;
	if (state.unreadableFrames === 1) {
		logger.warn(`Responses 流跳过不可读帧（${reason}）：${summarizeStreamFrame(frame)}`);
	}
}

/**
 * 汇总一帧的摘要，避免把整段上下文写进日志。
 * @param frame - 原始帧
 * @returns 有界长度的 JSON 摘要
 */
function summarizeStreamFrame(frame: unknown): string {
	try {
		const text = JSON.stringify(frame) ?? String(frame);
		return text.length > 200 ? `${text.slice(0, 200)}…` : text;
	} catch {
		return String(frame);
	}
}

/**
 * 流结束时确认至少解释过一帧。
 *
 * 上游可能返回 200 却只给注释、心跳或不可读数据；这类响应必须失败，否则客户端会收到
 * 一个 status=completed 的空回答，并且整次调用照常计费。
 * @param state - 当前流状态
 * @throws ApiError 一帧都读不出来时抛 503
 */
export function assertStreamReadable(state: ResponsesStreamState): void {
	if (state.readableFrames > 0) {
		return;
	}
	throw ApiError.unavailable(
		`Provider 未返回可解析的流式响应${state.unreadableFrames > 0 ? `（${state.unreadableFrames} 帧不可读）` : ""}`,
	);
}

/**
 * 把上游 chat chunk 翻译成 Responses 语义事件。
 *
 * 单个无法识别的 chunk 只跳过并留痕，不中断整条流：这里的 chunk 来自跨了多层的上游
 * （订阅运行时、原生 Responses→chat 转换、能力循环的合成流），其中夹进心跳、注释对象或
 * 结构变体是常见的，而一次 3.8MB 上下文的请求因为末尾一帧不可读就整体 503 是明确的
 * 事故（生产请求 c07e7787：上游 200、流已下发、最终整条失败且未触发 fallback）。
 * 反过来也不能静默放过：整条流一帧都读不出来时由 `assertStreamReadable` 收尾失败，
 * 所以不会把「上游什么都没给」伪装成成功。
 * @param chunk - 上游单个 chat chunk
 * @param state - 当前流状态
 * @param res - 下游响应
 * @throws ApiError 上游在帧里显式报错时抛 503（这是语义失败，与不可读帧不同）
 */
export function consumeChatStreamChunk(chunk: unknown, state: ResponsesStreamState, res: Response): void {
	if (!isRecord(chunk)) {
		skipUnreadableChunk(state, "stream event 不是对象", chunk);
		return;
	}
	const record = chunk;
	if (record["error"] !== undefined) {
		// 上游明确报错是语义失败，不能当成坏帧跳过。
		throw ApiError.unavailable(errorMessage(record["error"]));
	}
	const choices = record["choices"];
	if (!Array.isArray(choices)) {
		// 先于 usage 采纳返回：读不出来的帧不该改写记账使用的用量。
		skipUnreadableChunk(state, "stream event 缺少 choices 数组", record);
		return;
	}
	state.readableFrames++;
	const chunkUsage = (record["usage"] ?? record["_usage"]) as Usage | undefined;
	if (chunkUsage) {
		state.usage = chunkUsage;
	}
	// 普通链路沿用上游 chunk 里的 model：中途换过候选时，最后产出的那个才是真正作答的部署，
	// 记它比记最初被选中的那个更贴近事实。能力链路例外，它在开头就把 pinnedToRequestModel 打开。
	if (!state.pinnedToRequestModel && typeof record["model"] === "string" && record["model"].length > 0) {
		state.model = record["model"];
	}
	for (const choice of choices) {
		if (!isRecord(choice)) {
			skipUnreadableChunk(state, "stream choice 不是对象", choice);
			continue;
		}
		const delta = (choice as Record<string, unknown>)["delta"] as Record<string, unknown> | undefined;
		const finishReason = (choice as Record<string, unknown>)["finish_reason"];
		if (typeof finishReason === "string") {
			state.finishReason = finishReason;
		}
		if (!delta) {
			continue;
		}
		const reasoningDelta =
			typeof delta["reasoning_content"] === "string" && delta["reasoning_content"].length > 0
				? delta["reasoning_content"]
				: extractThinkingDelta(delta["thinking_blocks"]);
		if (reasoningDelta) {
			state.reasoning += reasoningDelta;
			// 空白增量本身不构成可展示内容：只在已经有真正的文字时才产出思考分区。
			// 注意不能在这里 continue——同一 delta 里可能还带着正文或工具调用，跳过会丢掉它们。
			if (state.reasoning.trim().length > 0) {
				openReasoningItem(state, res);
				writeEvent(res, state, "response.reasoning_text.delta", {
					item_id: state.reasoningItem!.id,
					output_index: state.output.indexOf(state.reasoningItem!),
					content_index: 0,
					delta: reasoningDelta,
				});
			}
		}
		if (typeof delta["content"] === "string" && delta["content"].length > 0) {
			openTextPart(state, res);
			state.text += delta["content"];
			writeEvent(res, state, "response.output_text.delta", {
				item_id: state.messageItem!.id,
				output_index: state.output.indexOf(state.messageItem!),
				content_index: state.textContentIndex!,
				delta: delta["content"],
				logprobs: [],
			});
		}
		if (typeof delta["refusal"] === "string" && delta["refusal"].length > 0) {
			openRefusalPart(state, res);
			state.refusal += delta["refusal"];
			writeEvent(res, state, "response.refusal.delta", {
				item_id: state.messageItem!.id,
				output_index: state.output.indexOf(state.messageItem!),
				content_index: state.refusalContentIndex!,
				delta: delta["refusal"],
			});
		}
		for (const toolDelta of (delta["tool_calls"] as Array<Record<string, unknown>> | undefined) ?? []) {
			consumeToolDelta(toolDelta, state, res);
		}
		for (const image of (delta["_builtinGeneratedImages"] as BuiltinGeneratedImage[] | undefined) ?? []) {
			const item: ResponseOutputItem = {
				id: image.id,
				type: "image_generation_call",
				status: "completed",
				result: image.b64Json,
				output_format: image.outputFormat,
				size: image.size ?? "auto",
				quality: image.quality ?? "auto",
				background: image.background ?? "auto",
			};
			const outputIndex = state.output.length;
			state.output.push(item);
			writeEvent(res, state, "response.output_item.added", { output_index: outputIndex, item: item });
			writeEvent(res, state, "response.image_generation_call.completed", {
				item_id: image.id,
				output_index: outputIndex,
				result: image.b64Json,
			});
			writeEvent(res, state, "response.output_item.done", { output_index: outputIndex, item: item });
		}
	}
}

function extractThinkingDelta(value: unknown): string {
	if (!Array.isArray(value)) {
		return "";
	}
	return value
		.filter((block): block is Record<string, unknown> => typeof block === "object" && block !== null)
		.map((block) => (typeof block["thinking"] === "string" ? block["thinking"] : ""))
		.join("");
}

function openReasoningItem(state: ResponsesStreamState, res: Response): void {
	if (state.reasoningItem) {
		return;
	}
	const item = buildReasoningItem(state.responseId, state.output.length, "");
	item.status = "in_progress";
	state.reasoningItem = item;
	state.output.push(item);
	writeEvent(res, state, "response.output_item.added", { output_index: state.output.length - 1, item: item });
}

function openMessageItem(state: ResponsesStreamState, res: Response): void {
	if (state.messageItem) {
		return;
	}
	const item = buildMessageItem(state.responseId, state.output.length, "");
	item.status = "in_progress";
	state.messageItem = item;
	state.output.push(item);
	const outputIndex = state.output.length - 1;
	writeEvent(res, state, "response.output_item.added", { output_index: outputIndex, item: item });
}

function openTextPart(state: ResponsesStreamState, res: Response): void {
	openMessageItem(state, res);
	if (state.textContentIndex !== undefined) {
		return;
	}
	state.textContentIndex = state.nextContentIndex++;
	const outputIndex = state.output.indexOf(state.messageItem!);
	writeEvent(res, state, "response.content_part.added", {
		item_id: state.messageItem!.id,
		output_index: outputIndex,
		content_index: state.textContentIndex,
		part: { type: "output_text", annotations: [], logprobs: [], text: "" },
	});
}

function openRefusalPart(state: ResponsesStreamState, res: Response): void {
	openMessageItem(state, res);
	if (state.refusalContentIndex !== undefined) {
		return;
	}
	state.refusalContentIndex = state.nextContentIndex++;
	writeEvent(res, state, "response.content_part.added", {
		item_id: state.messageItem!.id,
		output_index: state.output.indexOf(state.messageItem!),
		content_index: state.refusalContentIndex,
		part: { type: "refusal", refusal: "" },
	});
}

function consumeToolDelta(delta: Record<string, unknown>, state: ResponsesStreamState, res: Response): void {
	const index = typeof delta["index"] === "number" ? delta["index"] : 0;
	const fn = (delta["function"] as Record<string, unknown> | undefined) ?? {};
	let tool = state.tools.get(index);
	if (!tool) {
		const callId = typeof delta["id"] === "string" ? delta["id"] : `call_${randomUUID()}`;
		const itemId = `${state.responseId}_function_${state.output.length}`;
		tool = {
			id: callId,
			name: "",
			arguments: "",
			itemId: itemId,
			outputIndex: state.output.length,
		};
		state.tools.set(index, tool);
		const initialChatName = typeof fn["name"] === "string" ? fn["name"] : "";
		const initialToolName = state.toolRegistry.fromChatName(initialChatName);
		const custom = initialToolName.custom === true;
		tool.custom = custom;
		const item: ResponseOutputItem = custom
			? {
					id: itemId,
					type: "custom_tool_call",
					status: "in_progress",
					call_id: callId,
					name: initialToolName.name,
					...(initialToolName.namespace !== undefined ? { namespace: initialToolName.namespace } : {}),
					input: "",
				}
			: {
					id: itemId,
					type: "function_call",
					status: "in_progress",
					call_id: callId,
					name: initialToolName.name,
					...(initialToolName.namespace !== undefined ? { namespace: initialToolName.namespace } : {}),
					arguments: "",
				};
		state.output.push(item);
		writeEvent(res, state, "response.output_item.added", { output_index: tool.outputIndex, item: item });
	}
	if (typeof fn["name"] === "string") {
		tool.name += fn["name"];
	}
	if (typeof fn["arguments"] === "string" && fn["arguments"].length > 0) {
		tool.arguments += fn["arguments"];
		if (tool.custom === true) {
			// Chat 的 JSON 分片不能当作 custom 自由文本的增量；收尾时一次性给出 input.done。
			return;
		}
		writeEvent(res, state, "response.function_call_arguments.delta", {
			item_id: tool.itemId,
			output_index: tool.outputIndex,
			delta: fn["arguments"],
		});
	}
}

// 增量一经发出就属于这条响应。中途失败和在途快照不能依赖仅在正常收尾时发送的 done 事件。
function snapshotOutput(state: ResponsesStreamState): ResponseOutputItem[] {
	const output = state.output.map((item) => {
		if (item.status !== "in_progress") {
			return item;
		}
		if (item.type === "reasoning") {
			return { ...item, content: [{ type: "reasoning_text", text: state.reasoning }] };
		}
		if (item.type === "message") {
			const content: Record<string, unknown>[] = [];
			if (state.textContentIndex !== undefined) {
				content[state.textContentIndex] = { type: "output_text", annotations: [], logprobs: [], text: state.text };
			}
			if (state.refusalContentIndex !== undefined) {
				content[state.refusalContentIndex] = { type: "refusal", refusal: state.refusal };
			}
			return { ...item, content: content };
		}
		return item;
	});
	for (const tool of state.tools.values()) {
		const item = output[tool.outputIndex];
		// custom 工具的 JSON 包装没有作为公开增量下发。
		if (item?.type === "function_call" && item.status === "in_progress") {
			output[tool.outputIndex] = { ...item, arguments: tool.arguments };
		}
	}
	return output;
}

/**
 * 为已下发的 output item 补齐完成事件。
 *
 * 全程只有空白的思考没有可展示内容，直接从 output 移除；图片的字节下发时就已经收尾，这里
 * 不重复发 output_item.done，否则 Codex 会把同一张图记两遍。
 * @param res - 下游响应
 * @param state - 当前流状态
 */
export function writeCompletedEvents(res: Response, state: ResponsesStreamState): void {
	// reasoning 全程只有空白时没有可展示内容，直接从 output 移除，避免客户端渲染空思考区。
	if (state.reasoningItem && state.reasoning.trim().length === 0) {
		state.output = state.output.filter((entry) => entry !== state.reasoningItem);
		state.reasoningItem = undefined;
	}
	state.output = snapshotOutput(state);
	for (let outputIndex = 0; outputIndex < state.output.length; outputIndex++) {
		const item = state.output[outputIndex]!;
		item.status = "completed";
		if (item.type === "reasoning") {
			writeEvent(res, state, "response.reasoning_text.done", {
				item_id: item.id,
				output_index: outputIndex,
				content_index: 0,
				text: state.reasoning,
			});
		} else if (item.type === "message") {
			if (state.textContentIndex !== undefined) {
				writeEvent(res, state, "response.output_text.done", {
					item_id: item.id,
					output_index: outputIndex,
					content_index: state.textContentIndex,
					text: state.text,
					logprobs: [],
				});
			}
			if (state.refusalContentIndex !== undefined) {
				writeEvent(res, state, "response.refusal.done", {
					item_id: item.id,
					output_index: outputIndex,
					content_index: state.refusalContentIndex,
					refusal: state.refusal,
				});
			}
			for (const [index, part] of (item.content as Record<string, unknown>[]).entries()) {
				writeEvent(res, state, "response.content_part.done", {
					item_id: item.id,
					output_index: outputIndex,
					content_index: index,
					part: part,
				});
			}
		} else if (item.type === "function_call" || item.type === "custom_tool_call") {
			const tool = [...state.tools.values()].find((candidate) => candidate.itemId === item.id);
			if (tool !== undefined) {
				const toolName = state.toolRegistry.fromChatName(tool.name);
				item.name = toolName.name;
				if (toolName.namespace !== undefined) {
					item.namespace = toolName.namespace;
				} else {
					delete item.namespace;
				}
				if (item.type === "custom_tool_call") {
					item.input = unwrapCustomToolInput(tool.arguments);
					delete item.arguments;
					writeEvent(res, state, "response.custom_tool_call_input.done", {
						item_id: item.id,
						output_index: outputIndex,
						input: item.input,
					});
				} else {
					item.arguments = tool.arguments;
					writeEvent(res, state, "response.function_call_arguments.done", {
						item_id: item.id,
						output_index: outputIndex,
						arguments: tool.arguments,
						name: toolName.name,
						...(toolName.namespace !== undefined ? { namespace: toolName.namespace } : {}),
					});
				}
			}
		}
		// Image items were closed when their bytes were delivered. Codex persists one
		// history item per output_item.done, so closing it again duplicates the image.
		if (item.type === "image_generation_call") {
			continue;
		}
		writeEvent(res, state, "response.output_item.done", { output_index: outputIndex, item: item });
	}
}

/**
 * 把能力循环挂在结果对象上的内部记账字段复制到落库响应里。
 *
 * 流式路径落库的是重建后的客户端响应，非流式路径落库的是协议映射后的对象，两者都只保留
 * 公开字段；`_builtin` 字段仅用于日志详情，不能回流给客户端。
 * @param target - 即将写入 SpendLog 的响应对象
 * @param source - 能力循环返回的原始结果
 */
export function copyBuiltinBookkeeping(target: Record<string, unknown>, source: unknown): void {
	if (typeof source !== "object" || source === null) {
		return;
	}
	for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
		if (key.startsWith("_builtin")) {
			target[key] = value;
		}
	}
}

/**
 * 按当前流状态拼装对外响应对象。
 * @param state - 当前流状态
 * @param request - 客户端原始请求体
 * @param status - 本次要报告的状态
 * @param error - 失败信息；非失败状态传 null
 * @returns 对外 Responses 对象
 */
export function buildStreamResponse(
	state: ResponsesStreamState,
	request: ResponsesCreateRequest,
	status: StandardResponseObject["status"],
	error: ResponseError | null,
): StandardResponseObject {
	return buildResponseObject({
		id: state.responseId,
		createdAt: state.createdAt,
		status: status,
		error: error,
		instructions: state.instructions,
		model: state.model,
		output: status === "in_progress" || status === "failed" ? snapshotOutput(state) : state.output,
		usage: mapResponseUsage(state.usage as unknown as Record<string, unknown> | undefined),
		request: request,
		incompleteDetails: status === "incomplete" ? { reason: "max_output_tokens" } : null,
	});
}

/**
 * 写一条 SSE 事件并推进序号。
 *
 * 终态已发出或连接已结束时静默丢弃，避免在已经收尾的流上追加事件。
 * @param res - 下游响应
 * @param state - 当前流状态
 * @param type - 事件类型
 * @param payload - 事件负载
 */
export function writeEvent(res: Response, state: ResponsesStreamState, type: string, payload: Record<string, unknown>): void {
	if (state.terminalSent || res.writableEnded || res.destroyed) {
		return;
	}
	const event = { type: type, sequence_number: state.sequence++, ...payload };
	res.write(`event: ${type}\ndata: ${JSON.stringify(event)}\n\n`);
	// Conversion can consume private tools, usage and role chunks without delivering any content.
	if (res.req.litellmFirstContentFrameAt === undefined && hasNativeResponsesContent(event)) {
		markFirstContentFrame(res.req);
	}
}

/**
 * 写终态事件并锁定后续写入。
 * @param res - 下游响应
 * @param state - 当前流状态
 * @param type - 终态事件类型
 * @param payload - 事件负载
 */
export function writeTerminalEvent(
	res: Response,
	state: ResponsesStreamState,
	type: "response.completed" | "response.incomplete" | "response.failed",
	payload: Record<string, unknown>,
): void {
	if (state.terminalSent || res.writableEnded) {
		return;
	}
	writeEvent(res, state, type, payload);
	state.terminalSent = true;
}

/**
 * 把上游透传头复制到下游响应。
 *
 * 只复制允许转发的头，且不覆盖本端已设置的同名头，避免上游改写网关自己的协议头。
 * @param result - 上游结果
 * @param res - 下游响应
 */
export function copyProviderHeaders(result: Record<string, unknown>, res: Response): void {
	const headers = result["_providerHeaders"];
	if (typeof headers !== "object" || headers === null) {
		return;
	}
	for (const [key, value] of Object.entries(headers)) {
		if (typeof value === "string" && isForwardableUpstreamHeader(key) && !res.getHeader(key)) {
			res.setHeader(key, value);
		}
	}
}

/**
 * 判断上游返回的是否为异步可迭代流。
 * @param value - 待判断的返回值
 * @returns 是否为异步可迭代对象
 */
export function isAsyncIterable(value: unknown): value is AsyncIterable<Record<string, unknown>> {
	return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

/**
 * 流式 chat 的聚合结果会在 `_` 前缀字段上带网关计费/追踪元数据。
 * 写上游响应前去掉它们，保存 provider 返回的 completion 形状而不是网关包装。
 * @param result - `finalizeStreamedCompletion` 的聚合结果
 */
export function publicUpstreamResponseBody(result: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(result).filter(([key]) => !key.startsWith("_")));
}

/**
 * 从任意抛出值里取出可读错误信息。
 * @param error - 抛出值
 * @returns 用于日志与下游事件的错误文本
 */
export function errorMessage(error: unknown): string {
	if (error instanceof Error) {
		return error.message;
	}
	if (typeof error === "object" && error !== null) {
		const record = error as Record<string, unknown>;
		if (typeof record["message"] === "string") {
			return record["message"];
		}
	}
	return String(error);
}

/**
 * 流内 `response.failed` 的 error.code。
 *
 * SSE 已开始后 HTTP 状态行固定为 200，code 是下游唯一能判断"限流可重试"还是
 * "服务端故障"的依据，因此按真实错误分类取值（429 → rate_limit_exceeded），
 * 不能一律压成 server_error。上游中断沿用既有 provider_timeout 语义。
 * @param error - 终止本次流的异常
 */
export function streamErrorCode(error: unknown): string {
	return error instanceof Error && error.name === "AbortError" ? "provider_timeout" : classifyClientError(error).code;
}
