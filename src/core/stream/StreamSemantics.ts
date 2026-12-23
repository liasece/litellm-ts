/**
 * 流式响应的统一事件语义。
 *
 * Router 只能在上游尚未让客户端看到答案时切换候选。这个判断依赖事件到底携带了什么，
 * 而不是事件是否“出现过”：排队、生命周期、思考、空收尾都不构成答案，正文、拒绝文本
 * 和工具参数才会让客户端无法安全重播。历史上这层语义分别写在 Router、Responses 中继、
 * TTFT 和 Anthropic 端点里，每套名单漏掉一种新事件就会导致一次生产 fallback 失效。
 *
 * 本模块是所有流式路径的唯一语义来源：
 * - `visibleAnswer`：已经写出后不能换模型重放的答案内容；
 * - `semanticOutput`：可用于 TTFT 的首个语义输出，包含推理与答案；
 * - `terminal`：已经结束本次上游尝试的事件。
 *
 * 未识别的 Responses/Open Responses 事件不得仅因“未知”就锁定候选；只有事件自身
 * 携带可见载荷才视为答案。
 */

import { collectTextSegments } from "../utils/contentFields";

/** Responses 流在没有终态事件的情况下结束时的统一失败文案。 */
export const RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE = "Provider Responses stream 未返回终态事件";

/** 一个流事件在网关中的稳定语义分类。 */
export type StreamFrameKind = "lifecycle" | "reasoning" | "answer" | "usage" | "terminal" | "error";

/** 单个流事件的统一语义。 */
export interface StreamFrame {
	/** 事件在网关中的语义类别。 */
	readonly kind: StreamFrameKind;
	/** 上游事件类型；无类型 chunk 时为 null。 */
	readonly eventType: string | null;
	/** 写出后客户端已看到答案，不能再切换候选。 */
	readonly visibleAnswer: boolean;
	/** 是否已有语义输出，可用于 TTFT；推理与答案都算。 */
	readonly semanticOutput: boolean;
	/** 本次上游尝试已经结束（成功、失败或错误）。 */
	readonly terminal: boolean;
}

const RESPONSES_ENVELOPE_EVENT_TYPES: ReadonlySet<string> = new Set([
	"response.created",
	"response.queued",
	"response.in_progress",
	"response.output_item.added",
	"response.content_part.added",
]);

const RESPONSES_REASONING_EVENT_TYPES: ReadonlySet<string> = new Set([
	"response.reasoning.delta",
	"response.reasoning.done",
	"response.reasoning_summary.delta",
	"response.reasoning_summary.done",
	"response.reasoning_text.delta",
	"response.reasoning_text.done",
	"response.reasoning_summary_text.delta",
	"response.reasoning_summary_text.done",
	"response.reasoning_summary_part.added",
	"response.reasoning_summary_part.done",
]);

const RESPONSES_DONE_CONTENT_FIELDS: ReadonlyMap<string, string> = new Map([
	["response.output_text.done", "text"],
	["response.refusal.done", "refusal"],
	["response.function_call_arguments.done", "arguments"],
	["response.custom_tool_call_input.done", "input"],
]);

const RESPONSES_DELTA_CONTENT_FIELDS: ReadonlyMap<string, string> = new Map([
	["response.output_text.delta", "delta"],
	["response.refusal.delta", "delta"],
	["response.function_call_arguments.delta", "delta"],
	["response.custom_tool_call_input.delta", "delta"],
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyText(value: unknown): boolean {
	if (typeof value === "string") {
		return value.trim().length > 0;
	}
	if (Array.isArray(value)) {
		return collectTextSegments(value).some((segment) => segment.trim().length > 0);
	}
	return false;
}

function rawNonEmptyText(value: unknown): boolean {
	if (typeof value === "string") {
		return value.length > 0;
	}
	if (Array.isArray(value)) {
		return collectTextSegments(value).some((segment) => segment.length > 0);
	}
	return false;
}

function frame(
	kind: StreamFrameKind,
	eventType: string | null,
	options: { visibleAnswer?: boolean; semanticOutput?: boolean; terminal?: boolean } = {},
): StreamFrame {
	return {
		kind: kind,
		eventType: eventType,
		visibleAnswer: options.visibleAnswer ?? false,
		semanticOutput: options.semanticOutput ?? false,
		terminal: options.terminal ?? false,
	};
}

function partHasVisibleContent(part: unknown): boolean {
	return isRecord(part) && (nonEmptyText(part["text"]) || nonEmptyText(part["refusal"]));
}

function partHasSemanticContent(part: unknown): boolean {
	return isRecord(part) && (rawNonEmptyText(part["text"]) || rawNonEmptyText(part["refusal"]) || rawNonEmptyText(part["summary_text"]));
}

function itemHasVisibleAnswer(item: unknown): boolean {
	if (!isRecord(item)) {
		return false;
	}
	if (item["type"] === "reasoning") {
		return false;
	}
	if (nonEmptyText(item["name"]) || nonEmptyText(item["arguments"]) || nonEmptyText(item["input"]) || nonEmptyText(item["result"])) {
		return true;
	}
	return Array.isArray(item["content"]) && item["content"].some(partHasVisibleContent);
}

function itemHasSemanticContent(item: unknown): boolean {
	if (!isRecord(item)) {
		return false;
	}
	if (
		rawNonEmptyText(item["name"]) ||
		rawNonEmptyText(item["arguments"]) ||
		rawNonEmptyText(item["input"]) ||
		rawNonEmptyText(item["result"]) ||
		(Array.isArray(item["content"]) && item["content"].some(partHasSemanticContent)) ||
		(Array.isArray(item["summary"]) && item["summary"].some(partHasSemanticContent))
	) {
		return true;
	}
	return false;
}

function reasoningPayloadHasContent(event: Record<string, unknown>): boolean {
	if (rawNonEmptyText(event["delta"]) || rawNonEmptyText(event["text"])) {
		return true;
	}
	if (isRecord(event["part"])) {
		const part = event["part"];
		if (rawNonEmptyText(part["text"]) || rawNonEmptyText(part["summary_text"])) {
			return true;
		}
	}
	return isRecord(event["item"]) && itemHasSemanticContent(event["item"]);
}

function unknownEventHasVisibleAnswer(event: Record<string, unknown>): boolean {
	for (const key of ["delta", "text", "refusal", "arguments", "input", "result", "partial_image_b64", "b64_json"]) {
		if (nonEmptyText(event[key])) {
			return true;
		}
	}
	if (event["part"] !== undefined && partHasVisibleContent(event["part"])) {
		return true;
	}
	if (event["item"] !== undefined && itemHasVisibleAnswer(event["item"])) {
		return true;
	}
	return Array.isArray(event["content"]) && event["content"].some(partHasVisibleContent);
}

function unknownEventHasSemanticPayload(event: Record<string, unknown>): boolean {
	for (const key of ["delta", "text", "refusal", "arguments", "input", "result", "partial_image_b64", "b64_json"]) {
		if (rawNonEmptyText(event[key])) {
			return true;
		}
	}
	if (event["part"] !== undefined && partHasSemanticContent(event["part"])) {
		return true;
	}
	if (event["item"] !== undefined && itemHasSemanticContent(event["item"])) {
		return true;
	}
	return Array.isArray(event["content"]) && event["content"].some(partHasSemanticContent);
}

function classifyResponsesEvent(event: Record<string, unknown>, type: string): StreamFrame {
	if (type === "response.failed") {
		return frame("error", type, { terminal: true });
	}
	if (type === "response.completed" || type === "response.incomplete") {
		const response = event["response"];
		const semantic =
			isRecord(response) && Array.isArray(response["output"]) && response["output"].some((item) => itemHasSemanticContent(item));
		return frame("terminal", type, { semanticOutput: semantic, terminal: true });
	}
	if (type === "error") {
		return frame("error", type, { terminal: true });
	}
	if (RESPONSES_ENVELOPE_EVENT_TYPES.has(type)) {
		const item = event["item"];
		const part = event["part"];
		const semantic =
			(type === "response.output_item.added" && itemHasSemanticContent(item)) ||
			(type === "response.content_part.added" && partHasSemanticContent(part));
		return frame("lifecycle", type, { semanticOutput: semantic });
	}
	if (RESPONSES_REASONING_EVENT_TYPES.has(type)) {
		return frame("reasoning", type, { semanticOutput: reasoningPayloadHasContent(event) });
	}
	if (type === "response.output_item.done") {
		const item = event["item"];
		if (isRecord(item) && item["type"] === "reasoning") {
			return frame("reasoning", type, { semanticOutput: itemHasSemanticContent(item) });
		}
		const visible = itemHasVisibleAnswer(item);
		return frame(visible ? "answer" : "lifecycle", type, {
			visibleAnswer: visible,
			semanticOutput: visible || itemHasSemanticContent(item),
		});
	}
	if (type === "response.content_part.done") {
		const part = event["part"];
		const semantic = partHasSemanticContent(part);
		const visible = partHasVisibleContent(part);
		return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: semantic });
	}
	const doneField = RESPONSES_DONE_CONTENT_FIELDS.get(type);
	if (doneField !== undefined) {
		const semantic = rawNonEmptyText(event[doneField]);
		const visible = nonEmptyText(event[doneField]);
		return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: semantic });
	}
	const deltaField = RESPONSES_DELTA_CONTENT_FIELDS.get(type);
	if (deltaField !== undefined) {
		const semantic = rawNonEmptyText(event[deltaField]);
		const visible = nonEmptyText(event[deltaField]);
		return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: semantic });
	}
	if (type === "response.image_generation_call.partial_image" || type === "response.image_generation_call.completed") {
		const field = type.endsWith("partial_image") ? "partial_image_b64" : "result";
		const semantic = rawNonEmptyText(event[field]);
		const visible = nonEmptyText(event[field]);
		return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: semantic });
	}
	if (type.endsWith(".delta")) {
		const semantic = rawNonEmptyText(event["delta"]);
		const visible = nonEmptyText(event["delta"]);
		return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: semantic });
	}
	const visible = unknownEventHasVisibleAnswer(event);
	return frame(visible ? "answer" : "lifecycle", type, {
		visibleAnswer: visible,
		semanticOutput: visible || unknownEventHasSemanticPayload(event),
	});
}

function classifyChatChoice(choice: unknown): StreamFrame | undefined {
	if (!isRecord(choice)) {
		return undefined;
	}
	const delta = choice["delta"] ?? choice["message"];
	if (!isRecord(delta)) {
		return undefined;
	}
	const reasoning = delta["reasoning_content"] ?? delta["reasoning"] ?? delta["thinking"];
	const reasoningSemantic = rawNonEmptyText(reasoning);
	const content = delta["content"];
	const refusal = delta["refusal"];
	const semanticText = rawNonEmptyText(content) || rawNonEmptyText(refusal);
	const visibleText = nonEmptyText(content) || nonEmptyText(refusal);
	const hasToolCalls = Array.isArray(delta["tool_calls"]) && delta["tool_calls"].length > 0;
	const hasFunctionCall = isRecord(delta["function_call"]) && Object.keys(delta["function_call"]).length > 0;
	if (visibleText || hasToolCalls || hasFunctionCall) {
		return frame("answer", null, { visibleAnswer: true, semanticOutput: true });
	}
	if (semanticText) {
		return frame("answer", null, { semanticOutput: true });
	}
	if (reasoningSemantic) {
		return frame("reasoning", null, { semanticOutput: true });
	}
	return undefined;
}

function classifyChatChunk(record: Record<string, unknown>): StreamFrame {
	const choices = Array.isArray(record["choices"]) ? record["choices"] : [];
	let semantic = false;
	let reasoning = false;
	for (const choice of choices) {
		const result = classifyChatChoice(choice);
		if (result === undefined) {
			continue;
		}
		if (result.visibleAnswer) {
			return result;
		}
		semantic ||= result.semanticOutput;
		reasoning ||= result.kind === "reasoning";
	}
	if (semantic) {
		return frame(reasoning ? "reasoning" : "answer", null, { semanticOutput: true });
	}
	if (choices.length === 0 && record["usage"] !== undefined && record["usage"] !== null) {
		return frame("usage", null);
	}
	return frame("lifecycle", null);
}

function classifyAnthropicEvent(event: Record<string, unknown>, type: string): StreamFrame {
	if (type === "error") {
		return frame("error", type, { terminal: true });
	}
	if (type === "ping") {
		return frame("lifecycle", type);
	}
	if (type === "message_stop") {
		return frame("terminal", type, { terminal: true });
	}
	if (type === "message_start" || type === "message_delta" || type === "content_block_stop") {
		return frame("lifecycle", type);
	}
	if (type === "content_block_start") {
		const block = event["content_block"];
		if (!isRecord(block)) {
			return frame("lifecycle", type);
		}
		const blockType = typeof block["type"] === "string" ? block["type"] : "";
		const reasoning = blockType === "thinking" || blockType === "redacted_thinking";
		if (reasoning) {
			return frame("reasoning", type, {
				semanticOutput: rawNonEmptyText(block["thinking"]) || rawNonEmptyText(block["data"]),
			});
		}
		const visible =
			nonEmptyText(block["text"]) ||
			nonEmptyText(block["name"]) ||
			nonEmptyText(block["data"]) ||
			(isRecord(block["input"]) && Object.keys(block["input"]).length > 0);
		return frame(visible ? "answer" : "lifecycle", type, {
			visibleAnswer: visible,
			semanticOutput: visible || rawNonEmptyText(block["text"]) || rawNonEmptyText(block["data"]) || rawNonEmptyText(block["name"]),
		});
	}
	if (type === "content_block_delta") {
		const delta = event["delta"];
		if (!isRecord(delta)) {
			return frame("lifecycle", type);
		}
		const deltaType = typeof delta["type"] === "string" ? delta["type"] : "";
		if (deltaType === "thinking_delta" || deltaType === "signature_delta") {
			return frame("reasoning", type, {
				semanticOutput: rawNonEmptyText(delta["thinking"]) || rawNonEmptyText(delta["signature"]),
			});
		}
		if (deltaType === "text_delta") {
			const semantic = rawNonEmptyText(delta["text"]);
			const visible = nonEmptyText(delta["text"]);
			return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: semantic });
		}
		if (deltaType === "input_json_delta") {
			const semantic = rawNonEmptyText(delta["partial_json"]);
			const visible = nonEmptyText(delta["partial_json"]);
			return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: semantic });
		}
		if (deltaType === "citations_delta") {
			const visible = delta["citation"] !== undefined && delta["citation"] !== null;
			return frame(visible ? "answer" : "lifecycle", type, { visibleAnswer: visible, semanticOutput: visible });
		}
		const visible = Boolean(nonEmptyText(delta["text"]) || nonEmptyText(delta["partial_json"]) || delta["citation"] != null);
		return frame(visible ? "answer" : "lifecycle", type, {
			visibleAnswer: visible,
			semanticOutput: visible || rawNonEmptyText(delta["thinking"]) || rawNonEmptyText(delta["signature"]),
		});
	}
	const visible = unknownEventHasVisibleAnswer(event);
	return frame(visible ? "answer" : "lifecycle", type, {
		visibleAnswer: visible,
		semanticOutput: visible || unknownEventHasSemanticPayload(event),
	});
}

function isAnthropicEventType(type: string): boolean {
	return (
		type === "message_start" ||
		type === "message_delta" ||
		type === "message_stop" ||
		type === "content_block_start" ||
		type === "content_block_delta" ||
		type === "content_block_stop" ||
		type === "ping"
	);
}

/**
 * 把一个上游流事件归类为统一语义。
 * @param chunk - 已解析的事件对象、原始文本或非对象 chunk
 */
export function classifyStreamChunk(chunk: unknown): StreamFrame {
	if (chunk === null || chunk === undefined) {
		return frame("lifecycle", null);
	}
	if (typeof chunk === "string") {
		return frame(nonEmptyText(chunk) ? "answer" : "lifecycle", null, {
			visibleAnswer: nonEmptyText(chunk),
			semanticOutput: rawNonEmptyText(chunk),
		});
	}
	if (!isRecord(chunk)) {
		return frame("lifecycle", null);
	}
	const type = typeof chunk["type"] === "string" ? chunk["type"] : null;
	if (type !== null) {
		if (type.startsWith("response.") || type === "error") {
			if (type === "error" && chunk["error"] !== undefined && !("sequence_number" in chunk)) {
				// Anthropic 与 Chat 流内的 error 事件同为终态错误，语义一致。
				return frame("error", type, { terminal: true });
			}
			return classifyResponsesEvent(chunk, type);
		}
		if (isAnthropicEventType(type)) {
			return classifyAnthropicEvent(chunk, type);
		}
		if (type === "error") {
			return frame("error", type, { terminal: true });
		}
		if (Array.isArray(chunk["choices"])) {
			return classifyChatChunk(chunk);
		}
		const visible = unknownEventHasVisibleAnswer(chunk);
		return frame(visible ? "answer" : "lifecycle", type, {
			visibleAnswer: visible,
			semanticOutput: visible || unknownEventHasSemanticPayload(chunk),
		});
	}
	if (Array.isArray(chunk["choices"])) {
		return classifyChatChunk(chunk);
	}
	if (chunk["error"] !== undefined) {
		return frame("error", null, { terminal: true });
	}
	return frame("lifecycle", null);
}

/**
 * 该事件写出后，是否已经让客户端看到不可重播的答案。
 * @param chunk - 上游流事件
 */
export function hasCommittedStreamOutput(chunk: unknown): boolean {
	return classifyStreamChunk(chunk).visibleAnswer;
}

/**
 * 该事件是否携带可用于 TTFT 的语义输出（含思考内容）。
 * @param chunk - 上游流事件
 */
export function hasSemanticStreamOutput(chunk: unknown): boolean {
	return classifyStreamChunk(chunk).semanticOutput;
}

/** 一次候选尝试内的提交状态；同一状态对象同时记录锁定它的事件证据。 */
export interface StreamLockEvidence {
	/** 锁定答案的上游事件类型。 */
	readonly eventType: string | null;
	/** 锁定事件的统一语义类别。 */
	readonly kind: StreamFrameKind;
	/** 上游事件自带的序号（若有）。 */
	readonly sequenceNumber?: number;
}

/**
 * 流会话的提交状态机：只有可见答案帧才能让状态从 replay_safe 进入 answer_locked。
 * 该类不持有连接或重试逻辑，只拥有“是否已经向客户端写出答案”这一事实。
 */
export class StreamSessionState {
	private _lockedBy: StreamLockEvidence | undefined;
	private _observedFrames = 0;
	private _semanticOutputSeen = false;

	/**
	 * 观察一个即将写往下游的帧，并返回其语义。
	 * @param chunk - 上游流事件
	 */
	observe(chunk: unknown): StreamFrame {
		const result = classifyStreamChunk(chunk);
		this._observedFrames += 1;
		this._semanticOutputSeen ||= result.semanticOutput;
		if (result.visibleAnswer && this._lockedBy === undefined) {
			const record = isRecord(chunk) ? chunk : undefined;
			const sequence = record?.["sequence_number"];
			this._lockedBy = {
				eventType: result.eventType,
				kind: result.kind,
				...(typeof sequence === "number" ? { sequenceNumber: sequence } : {}),
			};
		}
		return result;
	}

	/** 是否已经锁定候选。 */
	get answerLocked(): boolean {
		return this._lockedBy !== undefined;
	}

	/** 锁定答案的事件证据；未锁定时为空。 */
	get lockedBy(): StreamLockEvidence | undefined {
		return this._lockedBy === undefined ? undefined : { ...this._lockedBy };
	}

	/** 已观察到的帧数。 */
	get observedFrames(): number {
		return this._observedFrames;
	}

	/** 是否已经观察到语义输出。 */
	get semanticOutputSeen(): boolean {
		return this._semanticOutputSeen;
	}

	/**
	 * 把同一会话中另一段尝试的锁定状态合并进来（fallback 流已被外层写出时使用）。
	 * @param other - 另一段尝试的提交状态
	 */
	adopt(other: StreamSessionState): void {
		if (this._lockedBy === undefined && other._lockedBy !== undefined) {
			this._lockedBy = { ...other._lockedBy };
		}
		this._observedFrames += other._observedFrames;
		this._semanticOutputSeen ||= other._semanticOutputSeen;
	}
}
