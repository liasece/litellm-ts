/**
 * Anthropic 原生流式响应的解析与重组：把上游 SSE 事件累积成可记账的完整消息，识别坏帧与
 * 上游 error 终态，并生成下游需要的 SSE 帧与 keep-alive ping。
 *
 * 坏帧判定和「error 即终态」的语义最容易在后续改动里回归，单独成文件后可以脱离路由测试；
 * 端点文件因此只保留流式写出与记账编排。
 */

import { anthropicErrorTypeForStatus } from "../../core/api/ClientErrorCode";
import { classifyProviderStreamEvent } from "../../core/api/providerErrorPolicy";
import { attachProviderFailure } from "../../core/api/ProviderFailure";

// ========== Patch 7: websearch_override_target_model ==========

/**
 * @param t
 */
export function _isWebSearchTool(t: unknown): boolean {
	const tool = t as Record<string, unknown> | undefined;
	if (!tool) {
		return false;
	}
	if (
		tool["type"] === "web_search" ||
		tool["type"] === "web_search_20250305" ||
		(typeof tool["type"] === "string" && (tool["type"] as string).startsWith("web_search_"))
	) {
		return true;
	}
	if (tool["name"] === "web_search" || tool["name"] === "litellm_web_search") {
		return true;
	}
	if (tool["type"] === "function") {
		const fn = tool["function"] as Record<string, unknown> | undefined;
		if (fn && (fn["name"] === "web_search" || fn["name"] === "litellm_web_search")) {
			return true;
		}
	}
	return false;
}

/**
 * @param data
 * @param generalSettings
 */
export function _applyWebSearchOverrideTargetModel(data: Record<string, unknown>, generalSettings: Record<string, unknown>): void {
	const targetModel = generalSettings["websearch_override_target_model"];
	if (!targetModel || typeof targetModel !== "string") {
		return;
	}
	const tools = data["tools"];
	if (!Array.isArray(tools) || tools.length === 0) {
		return;
	}
	const allWebSearch = tools.every((t) => _isWebSearchTool(t));
	if (!allWebSearch) {
		return;
	}
	const toolChoice = data["tool_choice"];
	if (typeof toolChoice !== "object" || toolChoice === null) {
		return;
	}
	const tc = toolChoice as Record<string, unknown>;
	if (tc["type"] !== "tool" || tc["name"] !== "web_search") {
		return;
	}
	data["model"] = targetModel;
}

// ========== Patch 9: _ensureBlockForItem + tool_use 空名 guard ==========

/**
 * _ensureBlockForItem 合成 content_block_start 时的待发帧，配合 item 到 block 下标的映射使用。
 */
export interface ChunkQueueItem {
	/** SSE 事件名。 */
	type: string;
	/** 内容块下标。 */
	index: number;
	/** content_block_start 携带的初始块。 */
	content_block?: Record<string, unknown>;
	/** content_block_delta 携带的增量。 */
	delta?: Record<string, unknown>;
}

/**
 * @param chunkQueue
 * @param itemIdToBlockIndex
 * @param currentBlockIndex
 * @param itemId
 * @param blockType
 */
export function _ensureBlockForItem(
	chunkQueue: ChunkQueueItem[],
	itemIdToBlockIndex: Map<string, number>,
	currentBlockIndex: { value: number },
	itemId: string | undefined,
	blockType: "text" | "thinking" | "tool_use",
): number {
	if (itemId && itemIdToBlockIndex.has(itemId)) {
		return itemIdToBlockIndex.get(itemId)!;
	}
	// tool_use: 故意跳过 content_block_start 合成（name 不可用，空名会触发 Claude Code 拒绝）
	if (blockType === "tool_use") {
		const idx = currentBlockIndex.value;
		if (itemId) {
			itemIdToBlockIndex.set(itemId, idx);
		}
		return idx;
	}
	// text/thinking: 合成 content_block_start
	const idx = currentBlockIndex.value++;
	if (itemId) {
		itemIdToBlockIndex.set(itemId, idx);
	}
	const contentBlock: Record<string, unknown> =
		blockType === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" };
	chunkQueue.push({ type: "content_block_start", index: idx, content_block: contentBlock });
	return idx;
}

/**
 * 流式消息的累积状态：按 block 下标保存内容，tool_use 的 input JSON 先分段拼接再解析。
 */
export interface NativeStreamAccumulator {
	/** 上游消息 id。 */
	id?: string;
	/** 消息类型，缺省按 message 处理。 */
	type?: string;
	/** 消息角色，缺省按 assistant 处理。 */
	role?: string;
	/** 上游模型名。 */
	model?: string;
	/** 按 block 下标累积的内容块。 */
	content: Map<number, Record<string, unknown>>;
	/** 按 block 下标累积的 tool_use 参数 JSON 片段。 */
	toolInputJson: Map<number, string>;
	/** message_delta 给出的停止原因。 */
	stopReason?: unknown;
	/** message_delta 给出的停止序列。 */
	stopSequence?: unknown;
	/** 归一化后的 usage 字段。 */
	usage: Record<string, number>;
}

function setNumberField(target: Record<string, number>, source: Record<string, unknown>, field: string): void {
	if (typeof source[field] === "number") {
		target[field] = source[field];
	}
}

/**
 * 从一帧 SSE 文本里取出 data 并解析；坏帧返回 undefined，由调用方决定丢弃还是报错。
 * @param chunk
 */
export function parseSsePayload(chunk: string): Record<string, unknown> | undefined {
	const data = chunk
		.split("\n")
		.filter((line) => line.startsWith("data: "))
		.map((line) => line.slice(6))
		.join("\n");
	if (!data) {
		return undefined;
	}
	try {
		const payload: unknown = JSON.parse(data);
		return typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 把单个上游事件并入累积状态；进行中 checkpoint 与最终账务都依赖这份状态。
 * @param state
 * @param payload
 */
export function accumulateNativeStreamEvent(state: NativeStreamAccumulator, payload: Record<string, unknown>): void {
	const type = payload["type"];
	if (type === "message_start") {
		const message = payload["message"] as Record<string, unknown> | undefined;
		if (!message) {
			return;
		}
		for (const field of ["id", "type", "role", "model"] as const) {
			if (typeof message[field] === "string") {
				if (field === "id") {
					state.id ??= message.id as string;
				} else {
					state[field] = message[field];
				}
			}
		}
		const usage = message["usage"] as Record<string, unknown> | undefined;
		if (usage) {
			for (const field of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
				setNumberField(state.usage, usage, field);
			}
		}
		return;
	}
	if (type === "content_block_start" && typeof payload["index"] === "number") {
		const block = payload["content_block"];
		if (typeof block === "object" && block !== null) {
			state.content.set(payload["index"], { ...(block as Record<string, unknown>) });
		}
		return;
	}
	if (type === "content_block_delta" && typeof payload["index"] === "number") {
		const index = payload["index"];
		const delta = payload["delta"] as Record<string, unknown> | undefined;
		const block = state.content.get(index);
		if (!delta || !block) {
			return;
		}
		if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
			block["text"] = `${String(block["text"] ?? "")}${delta["text"]}`;
		} else if (delta["type"] === "thinking_delta" && typeof delta["thinking"] === "string") {
			block["thinking"] = `${String(block["thinking"] ?? "")}${delta["thinking"]}`;
		} else if (delta["type"] === "signature_delta" && typeof delta["signature"] === "string") {
			block["signature"] = `${String(block["signature"] ?? "")}${delta["signature"]}`;
		} else if (delta["type"] === "input_json_delta" && typeof delta["partial_json"] === "string") {
			state.toolInputJson.set(index, `${state.toolInputJson.get(index) ?? ""}${delta["partial_json"]}`);
		}
		return;
	}
	if (type === "content_block_stop" && typeof payload["index"] === "number") {
		const index = payload["index"];
		const partialJson = state.toolInputJson.get(index);
		const block = state.content.get(index);
		if (partialJson !== undefined && block) {
			try {
				block["input"] = JSON.parse(partialJson);
			} catch {
				block["input"] = partialJson;
			}
		}
		return;
	}
	if (type === "message_delta") {
		const delta = payload["delta"] as Record<string, unknown> | undefined;
		if (delta) {
			state.stopReason = delta["stop_reason"];
			state.stopSequence = delta["stop_sequence"];
		}
		const usage = payload["usage"] as Record<string, unknown> | undefined;
		if (usage) {
			for (const field of ["input_tokens", "output_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"]) {
				setNumberField(state.usage, usage, field);
			}
		}
	}
}

/**
 * 流结束后用累积状态还原一条完整的 Anthropic message，供记账与客户端回查。
 * @param state
 * @param requestedModel
 */
export function buildNativeStreamResponse(state: NativeStreamAccumulator, requestedModel: string): Record<string, unknown> | undefined {
	if (!state.id && state.content.size === 0) {
		return undefined;
	}
	return {
		id: state.id ?? "",
		type: state.type ?? "message",
		role: state.role ?? "assistant",
		model: requestedModel,
		content: [...state.content.entries()].sort(([left], [right]) => left - right).map(([, block]) => block),
		stop_reason: state.stopReason,
		stop_sequence: state.stopSequence,
		usage: state.usage,
	};
}
// ========== SSE 格式化 ==========

/**
 * 统一下游 SSE 帧的换行格式，event 名与 data 必须成对出现。
 * @param event
 * @param data
 */
export function formatSSE(event: string, data: string): string {
	return `event: ${event}\ndata: ${data}\n\n`;
}

/** Build a protocol-valid Anthropic keep-alive event. */
export function formatAnthropicPingEvent(): string {
	return formatSSE("ping", JSON.stringify({ type: "ping" }));
}

/**
 * 已经通过 Anthropic SSE 转发给客户端的上游错误。
 *
 * 这类错误发生在上游已经返回 HTTP 200 并开始流式响应之后。客户端可以根据
 * `error.type` 决定是否重新发起完整请求；代理不得把随后的正常 EOF 再解释成
 * `message_stop` 缺失，也不得因此触发 deployment 冷却。
 */
export class ForwardedAnthropicStreamError extends Error {
	override readonly name = "ForwardedAnthropicStreamError";

	constructor(
		readonly errorType: string,
		message: string,
		/** provider 错误体的 HTTP 等价状态；未识别时为 undefined。 */
		readonly statusCode?: number,
	) {
		super(`${errorType}: ${message}`);
	}
}

// Anthropic 官方 error.type；这些已经是规范值，不应被状态兜底改写（例如 billing_error）。
const STANDARD_ANTHROPIC_ERROR_TYPES: ReadonlySet<string> = new Set([
	"invalid_request_error",
	"authentication_error",
	"permission_error",
	"not_found_error",
	"request_too_large",
	"rate_limit_error",
	"billing_error",
	"api_error",
	"overloaded_error",
]);

/**
 * 把上游 error 事件转成网关内部异常，并把 provider 特有的错误码归一成 Anthropic 的
 * 标准 type。例如 DevEco 的 WaitingInLine 在 SSE 里没有 HTTP 状态行，但错误体
 * 的数值 code=429 给出等价状态，下游因此看到 rate_limit_error 并可以重试。
 * @param payload - Anthropic error 事件
 * @param provider - 当前 deployment 的 provider 名
 */
export function buildForwardedAnthropicStreamError(payload: Record<string, unknown>, provider?: string): ForwardedAnthropicStreamError {
	const error = payload["error"];
	const errorRecord = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : undefined;
	const code = errorRecord?.["code"];
	const fallbackType = typeof code === "string" || (typeof code === "number" && Number.isFinite(code)) ? String(code) : "api_error";
	const rawErrorType = typeof errorRecord?.["type"] === "string" ? errorRecord["type"] : fallbackType;
	const message = typeof errorRecord?.["message"] === "string" ? errorRecord["message"] : "Upstream streaming request failed";
	if (provider === undefined) {
		return new ForwardedAnthropicStreamError(rawErrorType, message);
	}
	const resolution = classifyProviderStreamEvent(provider, payload);
	const status = resolution?.status;
	if (status === undefined || STANDARD_ANTHROPIC_ERROR_TYPES.has(rawErrorType)) {
		if (resolution !== undefined) {
			return attachProviderFailure(new ForwardedAnthropicStreamError(rawErrorType, message, status), resolution, message, {
				upstreamStatus: 200,
				stage: "terminal",
			});
		}
		return new ForwardedAnthropicStreamError(rawErrorType, message, status);
	}
	const mapped = new ForwardedAnthropicStreamError(anthropicErrorTypeForStatus(status), message, status);
	return resolution === undefined
		? mapped
		: attachProviderFailure(mapped, resolution, message, { upstreamStatus: 200, stage: "terminal" });
}
