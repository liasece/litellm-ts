/**
 * chat → responses 的流式翻译。
 *
 * Chat 的流是「一个 choices 数组 + delta 片段」：首块拿 id/created 与 role，正文、思考、拒答
 * 都是增量字段，工具调用按 index 分片，finish_reason 只在最后一块给出，usage 可能单独一块。
 * Responses 的流是命名事件序列，客户端依赖 response.created / response.in_progress 开场，
 * 依赖 output_item.added、content_part.added、各类 delta、*.done 与 response.completed 收尾，
 * 并且每个事件都带自增 sequence_number。所以这里维护一份两侧共用的会话状态：把 chat 的
 * 正文增量映射到同一个 message 输出项，把思考增量映射到 reasoning 输出项，把带 index 的
 * 工具调用分片映射到独立 function_call 输出项。
 *
 * 两处不对称需要显式处理：
 * 1. chat 的工具调用分片可能先到参数、后到名字，而 responses 必须先有 output_item.added
 *    才能发参数增量，所以名字到达之前的参数先暂存；
 * 2. 终止帧要等 usage。chat 的 usage 常在 finish_reason 之后单独一块，所以 responses 的
 *    response.completed 推迟到 flush，等所有分片到齐再收尾。
 *
 * 结束原因与用量在这里只是转述：length 与 content_filter 记为 incomplete，其余 completed；
 * 拒答增量在 responses 里没有独立输出项，只能借用正文输出项的 refusal.delta 事件，这与旧
 * 管线一致——收尾时正文项的文本会包含拒答内容。
 *
 * includeDone 只对入口是 chat 的流有意义（是否补 [DONE]）。本对的入口是 responses，
 * 上游 chat 的 [DONE] 是字符串载荷，被忽略；出口也不补 [DONE]，所以这里不消费这个选项。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";
import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, toResponsesId } from "../../shared/ids";
import { splitThoughtSignature } from "../../shared/thoughtSignature";
import { chatReasoningText, decodeChatUsage, readChatFinish } from "../../codec/chat";
import { unwrapCustomToolInput } from "../../shared/responsesCustomTool";
import { planResponsesChatTools, type ResponsesChatToolPlan } from "./toolPlan";

/** chat 流里工具调用分片的累计状态。 */
interface ChatToolState {
	/** 调用 ID；可能后到。 */
	id: string;
	/** 工具名；名字到达前参数先暂存。 */
	name: string;
	/** 暂存的参数片段。 */
	buffered: string;
	/** 是否已经发出 tool_call_start。 */
	started: boolean;
}

/** responses 流里正文输出项的状态。 */
interface TextItemState {
	/** 输出项 ID。 */
	itemId: string;
	/** 输出位置。 */
	outputIndex: number;
	/** 内容索引。 */
	contentIndex: number;
	/** 已累计文本。 */
	text: string;
}

/** responses 流里思考输出项的状态。 */
interface ReasoningItemState {
	/** 输出项 ID。 */
	itemId: string;
	/** 输出位置。 */
	outputIndex: number;
	/** 已累计文本。 */
	text: string;
}

/** responses 流里工具输出项的状态。 */
interface ToolItemState {
	/** 输出项 ID。 */
	itemId: string;
	/** 输出位置。 */
	outputIndex: number;
	/** 调用 ID。 */
	callId: string;
	/** 工具名。 */
	name: string;
	/** 已累计参数。 */
	arguments: string;
	/** 是否由 custom 工具折成 function。 */
	readonly custom: boolean;
	/** 原始 namespace；顶层工具或上游直接给出的名字时为 undefined。 */
	readonly namespace?: string;
}

/** chat 用量归一化后的数字，缺失字段留 undefined。 */
interface ChatUsageNumbers {
	/** 输入 token。 */
	readonly inputTokens: number;
	/** 输出 token。 */
	readonly outputTokens: number;
	/** 总 token。 */
	readonly totalTokens: number;
	/** 缓存命中 token。 */
	readonly cachedTokens?: number;
	/** 思考 token。 */
	readonly reasoningTokens?: number;
}

/** 结束原因的四种取值；Responses 只用它决定是否 incomplete。 */
type StreamFinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/**
 * 把内容数组里的文本片段按顺序取出。
 * @param content - delta.content 数组
 */
function contentTexts(content: readonly unknown[]): string[] {
	const texts: string[] = [];
	for (const raw of content) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				texts.push(raw);
			}
			continue;
		}
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		switch (stringAt(part, "type")) {
			case "text":
			case "input_text":
			case "output_text": {
				const text = stringAt(part, "text");
				if (text !== undefined && text.length > 0) {
					texts.push(text);
				}
				break;
			}
			case "image_url":
			case "image":
			case "file":
			case "refusal":
			case "input_audio":
			case "audio":
				break;
			default: {
				const text = stringAt(part, "text");
				if (text !== undefined && text.length > 0) {
					texts.push(text);
				}
			}
		}
	}
	return texts;
}

/**
 * chat 流到 responses 流的有状态翻译器。
 */
class ChatToResponsesStream implements StreamTranslator {
	private readonly _context: TranslationContext;
	private _responseId = "";
	private _model = "";
	private _createdAt = 0;
	private _sequence = 0;
	private _started = false;
	private _terminal = false;
	private _decoderStarted = false;
	private _decoderFinished = false;
	private _textItem: TextItemState | undefined;
	private _reasoningItem: ReasoningItemState | undefined;
	private readonly _chatTools = new Map<number, ChatToolState>();
	private readonly _toolItems = new Map<number, ToolItemState>();
	private readonly _closedToolIndexes = new Set<number>();
	private readonly _outputItems = new Map<number, Record<string, unknown>>();
	private _usage: ChatUsageNumbers | undefined;
	private _nextOutputIndex = 0;
	private _finishReason: StreamFinishReason | undefined;
	private readonly _toolPlan: ResponsesChatToolPlan;

	constructor(context: TranslationContext) {
		this._context = context;
		this._toolPlan = planResponsesChatTools(context.requestBody ?? {});
	}

	/**
	 * 输入一条 chat 事件，返回对应的 responses 事件。
	 * @param event - 上游事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (typeof event.data === "string") {
			return [];
		}
		if (this._terminal) {
			return [];
		}
		const payload = event.data;
		if (payload["error"] !== undefined) {
			return this._emitError(payload["error"]);
		}
		const frames: ProtocolEvent[] = [];
		if (!this._decoderStarted) {
			this._decoderStarted = true;
			this._responseId = toResponsesId(stringAt(payload, "id") ?? generateId("chatcmpl"));
			this._model = this._context.model;
			this._createdAt = numberAt(payload, "created") ?? Math.floor(Date.now() / 1000);
			frames.push(...this._startFrames());
		}
		const usage = recordAt(payload, "usage");
		if (usage !== undefined) {
			this._usage = decodeChatUsage(usage);
		}
		for (const choice of asRecordArray(payload["choices"])) {
			const delta = recordAt(choice, "delta") ?? {};
			const content = delta["content"];
			if (typeof content === "string") {
				if (content.length > 0) {
					frames.push(...this._applyTextDelta(content));
				}
			} else if (Array.isArray(content)) {
				for (const text of contentTexts(content)) {
					frames.push(...this._applyTextDelta(text));
				}
			}
			const reasoning = chatReasoningText(delta);
			if (reasoning.length > 0) {
				frames.push(...this._applyThinkingDelta(reasoning));
			}
			const refusal = stringAt(delta, "refusal");
			if (refusal !== undefined && refusal.length > 0) {
				frames.push(...this._applyRefusalDelta(refusal));
			}
			for (const rawCall of asRecordArray(delta["tool_calls"])) {
				frames.push(...this._applyChatToolDelta(rawCall));
			}
			const finish = stringAt(choice, "finish_reason");
			if (finish !== undefined && finish.length > 0 && !this._decoderFinished) {
				frames.push(...this._closeChatTools());
				this._decoderFinished = true;
				frames.push(...this._applyFinish(readChatFinish(finish)));
			}
		}
		return frames;
	}

	/**
	 * 上游结束后冲刷终止帧。
	 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const frames = [...this._startFrames()];
		frames.push(...this._closeReasoningItem());
		frames.push(...this._closeTextItem());
		for (const index of this._toolItems.keys()) {
			frames.push(...this._closeToolItem(index));
		}
		frames.push(this._terminalFrame(this._finishReason ?? "stop"));
		this._terminal = true;
		return frames;
	}

	private _ensureIdentity(): void {
		if (this._responseId.length === 0) {
			this._responseId = generateId("resp");
		}
		if (this._model.length === 0) {
			this._model = this._context.model;
		}
		if (this._createdAt === 0) {
			this._createdAt = Math.floor(Date.now() / 1000);
		}
	}

	private _startFrames(): ProtocolEvent[] {
		if (this._started) {
			return [];
		}
		this._started = true;
		this._ensureIdentity();
		return [
			this._event("response.created", { response: this._responseObject("in_progress", null) }),
			this._event("response.in_progress", { response: this._responseObject("in_progress", null) }),
		];
	}

	private _event(type: string, payload: Record<string, unknown>): ProtocolEvent {
		return { event: type, data: { type: type, sequence_number: this._sequence++, ...payload } };
	}

	private _applyTextDelta(text: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._ensureTextItem()];
		const item = this._textItem;
		if (item !== undefined) {
			item.text += text;
			frames.push(
				this._event("response.output_text.delta", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: item.contentIndex,
					delta: text,
					logprobs: [],
				}),
			);
		}
		return frames;
	}

	private _applyRefusalDelta(text: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._ensureTextItem()];
		const item = this._textItem;
		if (item !== undefined) {
			item.text += text;
			frames.push(
				this._event("response.refusal.delta", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					content_index: item.contentIndex,
					delta: text,
				}),
			);
		}
		return frames;
	}

	private _applyThinkingDelta(text: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._ensureReasoningItem()];
		const item = this._reasoningItem;
		if (item !== undefined) {
			item.text += text;
			frames.push(
				this._event("response.reasoning_summary_text.delta", {
					item_id: item.itemId,
					output_index: item.outputIndex,
					summary_index: 0,
					delta: text,
				}),
			);
		}
		return frames;
	}

	/**
	 * 吃进一片 chat 工具调用增量，名字到达时才真正开启 responses 的输出项。
	 * @param rawCall - delta.tool_calls 的一个元素
	 */
	private _applyChatToolDelta(rawCall: Record<string, unknown>): ProtocolEvent[] {
		const frames: ProtocolEvent[] = [];
		const index = numberAt(rawCall, "index") ?? 0;
		const fn = recordAt(rawCall, "function");
		const state = this._chatTools.get(index) ?? { id: "", name: "", buffered: "", started: false };
		const id = stringAt(rawCall, "id");
		if (id !== undefined && id.length > 0) {
			state.id = splitThoughtSignature(id).id;
		}
		const name = stringAt(fn, "name");
		if (name !== undefined && name.length > 0) {
			state.name = name;
		}
		const args = stringAt(fn, "arguments");
		if (args !== undefined && args.length > 0) {
			if (state.started) {
				frames.push(...this._applyToolArguments(index, args));
			} else {
				state.buffered += args;
			}
		}
		if (!state.started && state.name.length > 0) {
			state.started = true;
			frames.push(...this._startToolItem(index, state.id.length > 0 ? state.id : generateId("call"), state.name));
			if (state.buffered.length > 0) {
				frames.push(...this._applyToolArguments(index, state.buffered));
				state.buffered = "";
			}
		}
		this._chatTools.set(index, state);
		return frames;
	}

	/**
	 * finish_reason 到达后补发还没开启的工具调用，并按 index 升序关闭。
	 */
	private _closeChatTools(): ProtocolEvent[] {
		const frames: ProtocolEvent[] = [];
		const indexes = [...this._chatTools.keys()].sort((left, right) => left - right);
		for (const index of indexes) {
			const state = this._chatTools.get(index);
			if (state === undefined) {
				continue;
			}
			if (!state.started) {
				state.started = true;
				frames.push(...this._startToolItem(index, state.id.length > 0 ? state.id : generateId("call"), state.name));
				if (state.buffered.length > 0) {
					frames.push(...this._applyToolArguments(index, state.buffered));
					state.buffered = "";
				}
			}
			frames.push(...this._applyToolStop(index));
		}
		return frames;
	}

	private _startToolItem(index: number, callId: string, name: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._closeReasoningItem(), ...this._closeTextItem()];
		const outputIndex = this._nextOutputIndex++;
		const identity = this._toolPlan.byChatName.get(name);
		const custom = identity?.custom === true;
		const displayName = identity?.name ?? name;
		const itemId = `${this._responseId}_${custom ? "custom" : "function"}_${outputIndex}`;
		const item: Record<string, unknown> = custom
			? {
					id: itemId,
					type: "custom_tool_call",
					status: "in_progress",
					call_id: callId,
					name: displayName,
					...(identity?.namespace === undefined ? {} : { namespace: identity.namespace }),
					input: "",
				}
			: {
					id: itemId,
					type: "function_call",
					status: "in_progress",
					call_id: callId,
					name: displayName,
					...(identity?.namespace === undefined ? {} : { namespace: identity.namespace }),
					arguments: "",
				};
		this._toolItems.set(index, {
			itemId: itemId,
			outputIndex: outputIndex,
			callId: callId,
			name: displayName,
			...(identity?.namespace === undefined ? {} : { namespace: identity.namespace }),
			arguments: "",
			custom: custom,
		});
		this._outputItems.set(outputIndex, item);
		frames.push(this._event("response.output_item.added", { output_index: outputIndex, item: item }));
		return frames;
	}

	private _applyToolArguments(index: number, delta: string): ProtocolEvent[] {
		const state = this._toolItems.get(index);
		if (state === undefined) {
			return [];
		}
		state.arguments += delta;
		if (state.custom) {
			// Chat 的 function arguments 是 JSON 分片，custom 的 input 是自由文本；
			// 分片阶段无法安全解码，等收尾时一次性给出完整 input.done 即可。
			return [];
		}
		return [
			this._event("response.function_call_arguments.delta", {
				item_id: state.itemId,
				output_index: state.outputIndex,
				delta: delta,
			}),
		];
	}

	private _applyToolStop(index: number): ProtocolEvent[] {
		return this._closeToolItem(index);
	}

	private _applyFinish(reason: StreamFinishReason): ProtocolEvent[] {
		if (this._finishReason !== undefined) {
			return [];
		}
		this._finishReason = reason;
		const frames = [...this._startFrames()];
		frames.push(...this._closeReasoningItem());
		frames.push(...this._closeTextItem());
		for (const index of this._toolItems.keys()) {
			frames.push(...this._closeToolItem(index));
		}
		// response.completed 等 usage 分片，统一在 flush 里补。
		return frames;
	}

	private _emitError(error: unknown): ProtocolEvent[] {
		const record = asRecord(error);
		// 供应商的 code 可能比 type 更具体（例如 DevEco 的数值 429 与文案
		// UserSessionLimitExceeded 同时存在）。丢掉 code 会把限流变成未知供应商错误，
		// 之后 Router 再也无法按状态选择 fallback 或生成 rate_limit_exceeded。
		const rawCode = record?.["code"];
		const numericCode = typeof rawCode === "number" && Number.isFinite(rawCode) ? String(rawCode) : undefined;
		const errorType = stringAt(record, "code")?.trim() || numericCode || stringAt(record, "type") || "upstream_error";
		const message = stringAt(record, "message", "msg", "errorMsg") ?? "上游流式响应失败";
		const frames = [...this._startFrames()];
		frames.push(...this._closeReasoningItem());
		frames.push(...this._closeTextItem());
		frames.push(
			this._event("response.failed", {
				response: this._responseObject("failed", { code: errorType, message: message }),
			}),
		);
		this._terminal = true;
		return frames;
	}

	private _ensureTextItem(): ProtocolEvent[] {
		if (this._textItem !== undefined) {
			return [];
		}
		const outputIndex = this._nextOutputIndex++;
		const itemId = `${this._responseId}_message_${outputIndex}`;
		this._textItem = { itemId: itemId, outputIndex: outputIndex, contentIndex: 0, text: "" };
		this._outputItems.set(outputIndex, {
			id: itemId,
			type: "message",
			status: "in_progress",
			role: "assistant",
			content: [],
		});
		const item: Record<string, unknown> = { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] };
		return [
			this._event("response.output_item.added", { output_index: outputIndex, item: item }),
			this._event("response.content_part.added", {
				item_id: itemId,
				output_index: outputIndex,
				content_index: 0,
				part: { type: "output_text", annotations: [], logprobs: [], text: "" },
			}),
		];
	}

	private _closeTextItem(): ProtocolEvent[] {
		const item = this._textItem;
		if (item === undefined) {
			return [];
		}
		this._textItem = undefined;
		const content = [{ type: "output_text", annotations: [], logprobs: [], text: item.text }];
		this._outputItems.set(item.outputIndex, {
			id: item.itemId,
			type: "message",
			status: "completed",
			role: "assistant",
			content: content,
		});
		const doneItem: Record<string, unknown> = {
			id: item.itemId,
			type: "message",
			status: "completed",
			role: "assistant",
			content: content,
		};
		return [
			this._event("response.output_text.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				content_index: item.contentIndex,
				text: item.text,
				logprobs: [],
			}),
			this._event("response.content_part.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				content_index: item.contentIndex,
				part: { type: "output_text", annotations: [], logprobs: [], text: item.text },
			}),
			this._event("response.output_item.done", { output_index: item.outputIndex, item: doneItem }),
		];
	}

	private _ensureReasoningItem(): ProtocolEvent[] {
		if (this._reasoningItem !== undefined) {
			return [];
		}
		const outputIndex = this._nextOutputIndex++;
		const itemId = `${this._responseId}_reasoning_${outputIndex}`;
		this._reasoningItem = { itemId: itemId, outputIndex: outputIndex, text: "" };
		this._outputItems.set(outputIndex, { id: itemId, type: "reasoning", status: "in_progress", summary: [] });
		const item: Record<string, unknown> = { id: itemId, type: "reasoning", status: "in_progress", summary: [] };
		return [
			this._event("response.output_item.added", { output_index: outputIndex, item: item }),
			this._event("response.reasoning_summary_part.added", {
				item_id: itemId,
				output_index: outputIndex,
				summary_index: 0,
				part: { type: "summary_text", text: "" },
			}),
		];
	}

	private _closeReasoningItem(): ProtocolEvent[] {
		const item = this._reasoningItem;
		if (item === undefined) {
			return [];
		}
		this._reasoningItem = undefined;
		const summary = [{ type: "summary_text", text: item.text }];
		this._outputItems.set(item.outputIndex, { id: item.itemId, type: "reasoning", status: "completed", summary: summary });
		const doneItem: Record<string, unknown> = { id: item.itemId, type: "reasoning", status: "completed", summary: summary };
		return [
			this._event("response.reasoning_summary_text.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				summary_index: 0,
				text: item.text,
			}),
			this._event("response.reasoning_summary_part.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				summary_index: 0,
				part: { type: "summary_text", text: item.text },
			}),
			this._event("response.output_item.done", { output_index: item.outputIndex, item: doneItem }),
		];
	}

	private _closeToolItem(index: number): ProtocolEvent[] {
		const state = this._toolItems.get(index);
		if (state === undefined || this._closedToolIndexes.has(index)) {
			return [];
		}
		this._closedToolIndexes.add(index);
		const item: Record<string, unknown> = state.custom
			? {
					id: state.itemId,
					type: "custom_tool_call",
					status: "completed",
					call_id: state.callId,
					name: state.name,
					...(state.namespace === undefined ? {} : { namespace: state.namespace }),
					input: unwrapCustomToolInput(state.arguments),
				}
			: {
					id: state.itemId,
					type: "function_call",
					status: "completed",
					call_id: state.callId,
					name: state.name,
					...(state.namespace === undefined ? {} : { namespace: state.namespace }),
					arguments: state.arguments,
				};
		this._outputItems.set(state.outputIndex, item);
		if (state.custom) {
			return [
				this._event("response.custom_tool_call_input.done", {
					item_id: state.itemId,
					output_index: state.outputIndex,
					input: item["input"],
				}),
				this._event("response.output_item.done", { output_index: state.outputIndex, item: item }),
			];
		}
		return [
			this._event("response.function_call_arguments.done", {
				item_id: state.itemId,
				output_index: state.outputIndex,
				arguments: state.arguments,
			}),
			this._event("response.output_item.done", { output_index: state.outputIndex, item: item }),
		];
	}

	private _terminalFrame(reason: StreamFinishReason): ProtocolEvent {
		this._ensureIdentity();
		const status = reason === "length" || reason === "content_filter" ? "incomplete" : "completed";
		const type = status === "incomplete" ? "response.incomplete" : "response.completed";
		return this._event(type, { response: this._responseObject(status, null) });
	}

	private _responseObject(status: string, error: Record<string, unknown> | null): Record<string, unknown> {
		const output = [...this._outputItems.entries()].sort(([left], [right]) => left - right).map(([, item]) => item);
		return {
			id: this._responseId,
			object: "response",
			created_at: this._createdAt,
			completed_at: status === "completed" ? Math.floor(Date.now() / 1000) : null,
			status: status,
			error: error,
			incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
			instructions: null,
			model: this._model,
			output: output,
			parallel_tool_calls: true,
			previous_response_id: null,
			reasoning: { effort: null, summary: null },
			store: false,
			temperature: 1,
			text: { format: { type: "text" } },
			tool_choice: "auto",
			tools: [],
			top_p: 1,
			truncation: "disabled",
			usage:
				this._usage === undefined
					? null
					: {
							input_tokens: this._usage.inputTokens,
							input_tokens_details: { cached_tokens: this._usage.cachedTokens ?? 0 },
							output_tokens: this._usage.outputTokens,
							output_tokens_details: { reasoning_tokens: this._usage.reasoningTokens ?? 0 },
							total_tokens: this._usage.totalTokens,
						},
			user: null,
			metadata: {},
		};
	}
}

/**
 * 创建 chat → responses 的流式翻译器。
 * @param context - 模型映射
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => new ChatToResponsesStream(context);
