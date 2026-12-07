/**
 * Gemini 上游 → Responses 入口的流式直转。
 *
 * Gemini 的流是「候选快照」：每个 SSE 事件带上当前累计的 parts 与可选的 finishReason，
 * 客户端要靠增量对比才能还原出变化。Responses 的流是「输出项生命周期」：先 response.created，
 * 再按 output_item.added → delta → done 逐项推进，最后 response.completed。因此这里必须维护
 * 一套输出项状态机，把 Gemini 每次给出的快照翻译成 Responses 的增量事件，而不能简单逐字段对应。
 *
 * 消息结构方面，正文、思考、函数调用分别对应 Responses 的 message、reasoning、function_call
 * 输出项；三种项共用 output_index 计数，并且每项都有自己的 item_id。旧管线在函数调用开始前
 * 会先关闭正在进行的正文与思考项，这里保持同样的关闭顺序，避免客户端看到交错的 done 帧。
 *
 * 工具调用方面，Gemini 的 functionCall 参数在单个事件里是完整对象，没有分片；Responses 仍然
 * 要求 added/arguments.delta/arguments.done/done 的节奏，所以这里把完整参数作为一次 delta 发出。
 * Gemini 不给调用 ID 时现场生成，保证每个 function_call 有稳定的 call_id。
 *
 * 思考方面，Gemini 用 thought:true 的 part 表达思考、thoughtSignature 挂签名；Responses 用
 * reasoning_summary_text 增量与 reasoning 输出项，签名只能落在最终输出项的 encrypted_content 上。
 * 因此思考增量照常转发，签名先累计、到关闭 reasoning 项时才写出；只有签名没有正文的思考
 * 仍然会建立 reasoning 项，因为输出项本身要携带 encrypted_content。
 *
 * 用量方面，Gemini 的 usageMetadata 每个事件都可能更新，旧管线按字段取最大值合并，
 * 终止帧里才写出最终 usage；思考 token 同时计入输出 token 与 reasoning_tokens。
 * 结束原因方面，finishReason 只关闭当前输出项并记录原因，真正的 response.completed /
 * response.incomplete 要等 flush 再发，以便接住可能紧随其后的 usage 分片。
 *
 * 入口是 responses，不需要 chat 的 [DONE] 收尾，所以 includeDone 在这里没有作用；
 * 上游的字符串事件（如 [DONE]）也没有可对应的 Responses 事件，直接丢弃。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";
import { asRecord, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, toResponsesId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";

/** 归一化后的结束原因；与 Responses 终止帧的分支一一对应。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

/** 正文输出项状态。 */
interface TextItemState {
	/** 输出项 ID。 */
	readonly itemId: string;
	/** 输出位置。 */
	readonly outputIndex: number;
	/** 内容索引。 */
	readonly contentIndex: number;
	/** 已累计文本。 */
	text: string;
}

/** 思考输出项状态。 */
interface ReasoningItemState {
	/** 输出项 ID。 */
	readonly itemId: string;
	/** 输出位置。 */
	readonly outputIndex: number;
	/** 已累计文本。 */
	text: string;
	/** 已累计签名。 */
	signature?: string;
}

/** 函数调用输出项状态。 */
interface ToolItemState {
	/** 输出项 ID。 */
	readonly itemId: string;
	/** 输出位置。 */
	readonly outputIndex: number;
	/** 调用 ID。 */
	readonly callId: string;
	/** 工具名。 */
	readonly name: string;
	/** 已累计参数。 */
	arguments: string;
}

/** 累计用量；与 Responses usage 字段一一对应。 */
interface UsageTotals {
	/** 输入 token。 */
	inputTokens: number;
	/** 输出 token，已包含思考。 */
	outputTokens: number;
	/** 总 token。 */
	totalTokens: number;
	/** 缓存命中 token。 */
	cachedTokens: number;
	/** 思考 token。 */
	reasoningTokens: number;
}

/**
 * 把 Gemini finishReason 归一化为入口结束原因。
 * @param reason - Gemini finishReason
 */
function finishFromGemini(reason: string): FinishReason {
	switch (reason) {
		case "MAX_TOKENS":
			return "length";
		case "SAFETY":
		case "RECITATION":
		case "BLOCKLIST":
		case "PROHIBITED_CONTENT":
		case "SPII":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * 判断 part 是否承载 Gemini 媒体；流式 Responses 没有媒体输出项，直接跳过。
 * @param part - Gemini part
 */
function hasMedia(part: Record<string, unknown>): boolean {
	if (recordAt(part, "inlineData") !== undefined) {
		return true;
	}
	const fileData = recordAt(part, "fileData");
	return fileData !== undefined && stringAt(fileData, "fileUri") !== undefined;
}

/**
 * 把 Gemini usageMetadata 换算成累计用量。
 * @param usage - usageMetadata
 */
function usageFromGemini(usage: Record<string, unknown> | undefined): UsageTotals {
	const input = numberAt(usage, "promptTokenCount") ?? 0;
	const thoughts = numberAt(usage, "thoughtsTokenCount");
	const output = (numberAt(usage, "candidatesTokenCount") ?? 0) + (thoughts ?? 0);
	return {
		inputTokens: input,
		outputTokens: output,
		totalTokens: numberAt(usage, "totalTokenCount") ?? input + output,
		cachedTokens: numberAt(usage, "cachedContentTokenCount") ?? 0,
		reasoningTokens: thoughts ?? 0,
	};
}

/**
 * 按字段取最大值合并两次用量；流式分片只增不减，取最大值可以避免迟到的旧分片把新值覆盖。
 * @param current - 已累计用量
 * @param next - 新到用量
 */
function mergeUsage(current: UsageTotals, next: UsageTotals): UsageTotals {
	const inputTokens = Math.max(current.inputTokens, next.inputTokens);
	const outputTokens = Math.max(current.outputTokens, next.outputTokens);
	return {
		inputTokens: inputTokens,
		outputTokens: outputTokens,
		totalTokens: Math.max(current.totalTokens, next.totalTokens, inputTokens + outputTokens),
		cachedTokens: Math.max(current.cachedTokens, next.cachedTokens),
		reasoningTokens: Math.max(current.reasoningTokens, next.reasoningTokens),
	};
}

/**
 * 把累计用量写成 Responses usage 结构。
 * @param usage - 累计用量
 */
function responsesUsage(usage: UsageTotals): Record<string, unknown> {
	return {
		input_tokens: usage.inputTokens,
		input_tokens_details: { cached_tokens: usage.cachedTokens },
		output_tokens: usage.outputTokens,
		output_tokens_details: { reasoning_tokens: usage.reasoningTokens },
		total_tokens: usage.totalTokens,
	};
}

/**
 * Gemini → Responses 的有状态流式翻译器。
 *
 * 一个实例对应一条上游流；状态分两半：解码侧记录 Gemini 是否已经开始、是否已经给出结束原因
 * 以及函数调用序号，编码侧维护 Responses 的输出项与帧序号。
 */
class GeminiToResponsesStream implements StreamTranslator {
	private readonly _context: TranslationContext;
	private _responseId = "";
	private _model = "";
	private _createdAt = 0;
	private _sequence = 0;
	private _started = false;
	private _terminal = false;
	private _textItem: TextItemState | undefined;
	private _reasoningItem: ReasoningItemState | undefined;
	private readonly _toolItems = new Map<number, ToolItemState>();
	private readonly _closedToolIndexes = new Set<number>();
	private readonly _outputItems = new Map<number, Record<string, unknown>>();
	private _usage: UsageTotals | undefined;
	private _nextOutputIndex = 0;
	private _finishReason: FinishReason | undefined;
	private _decoderStarted = false;
	private _decoderFinished = false;
	private _toolCounter = 0;

	constructor(context: TranslationContext) {
		this._context = context;
	}

	/**
	 * 输入一条 Gemini SSE 事件，产出对应的 Responses 事件。
	 * @param event - 上游事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (this._terminal || typeof event.data === "string") {
			return [];
		}
		const payload = event.data;
		if (payload["error"] !== undefined) {
			const error = recordAt(payload, "error");
			return this._pushError(stringAt(error, "status", "code") ?? "api_error", stringAt(error, "message") ?? "上游流式响应失败");
		}

		const frames: ProtocolEvent[] = [];
		if (!this._decoderStarted) {
			this._decoderStarted = true;
			this._responseId = toResponsesId(stringAt(payload, "responseId") ?? generateId("gemini"));
			this._model = this._context.model;
			this._createdAt = Math.floor(Date.now() / 1000);
			frames.push(...this._startFrames());
		}
		const usage = recordAt(payload, "usageMetadata");
		if (usage !== undefined) {
			const next = usageFromGemini(usage);
			this._usage = this._usage === undefined ? next : mergeUsage(this._usage, next);
		}

		const candidates = Array.isArray(payload["candidates"]) ? payload["candidates"] : [];
		const candidate = asRecord(candidates[0]);
		if (candidate !== undefined) {
			this._pushCandidate(candidate, frames);
		}
		const blockReason = stringAt(recordAt(payload, "promptFeedback"), "blockReason");
		if (blockReason !== undefined && !this._decoderFinished) {
			this._decoderFinished = true;
			frames.push(...this._finish("content_filter"));
		}
		return frames;
	}

	/**
	 * 处理一个候选快照：把 parts 翻译成增量事件，并在出现 finishReason 时关闭输出项。
	 * @param candidate - candidates[0]
	 * @param frames - 已产生的事件收集器
	 */
	private _pushCandidate(candidate: Record<string, unknown>, frames: ProtocolEvent[]): void {
		const content = recordAt(candidate, "content");
		let sawToolCall = false;
		if (Array.isArray(content?.["parts"])) {
			for (const raw of content["parts"]) {
				const part = asRecord(raw);
				if (part !== undefined && this._pushPart(part, frames)) {
					sawToolCall = true;
				}
			}
		}
		const finishReasonRaw = stringAt(candidate, "finishReason");
		if (finishReasonRaw !== undefined && !this._decoderFinished) {
			this._decoderFinished = true;
			frames.push(...this._finish(sawToolCall && finishReasonRaw === "STOP" ? "tool_calls" : finishFromGemini(finishReasonRaw)));
		}
	}

	/**
	 * 处理单个 Gemini part；返回它是否产生了函数调用。
	 *
	 * 判定顺序与旧管线一致：先看 text，再看媒体，最后看 functionCall/functionResponse。
	 * @param part - Gemini part
	 * @param frames - 已产生的事件收集器
	 */
	private _pushPart(part: Record<string, unknown>, frames: ProtocolEvent[]): boolean {
		const text = stringAt(part, "text");
		if (text !== undefined) {
			if (booleanAt(part, "thought") === true) {
				const signature = stringAt(part, "thoughtSignature");
				if (text.length > 0 || signature !== undefined) {
					frames.push(...this._thinkingDelta(text));
					if (signature !== undefined) {
						frames.push(...this._thinkingSignature(signature));
					}
				}
			} else if (text.length > 0) {
				frames.push(...this._textDelta(text));
			}
			return false;
		}
		if (hasMedia(part)) {
			return false;
		}
		const functionCall = recordAt(part, "functionCall");
		if (functionCall === undefined) {
			return false;
		}
		const name = stringAt(functionCall, "name") ?? "";
		if (name.length === 0) {
			return false;
		}
		const index = this._toolCounter++;
		const id = stringAt(functionCall, "id") ?? generateId("call");
		const args = stringifyArguments(functionCall["args"]);
		frames.push(...this._toolCallStart(index, id, name));
		if (args.length > 0) {
			frames.push(...this._toolCallArguments(index, args));
		}
		frames.push(...this._toolCallStop(index));
		return true;
	}

	/**
	 * 上游结束后冲刷剩余的关闭帧与终止帧。
	 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const frames = [...this._startFrames(), ...this._closeReasoningItem(), ...this._closeTextItem()];
		for (const index of this._toolItems.keys()) {
			frames.push(...this._closeToolItem(index));
		}
		frames.push(this._terminalFrame(this._finishReason ?? "stop"));
		this._terminal = true;
		return frames;
	}

	/**
	 * 处理上游错误事件：关闭进行中的项并发出 response.failed，之后不再输出任何帧。
	 * @param errorType - 上游错误类型
	 * @param message - 错误信息
	 */
	private _pushError(errorType: string, message: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._closeReasoningItem(), ...this._closeTextItem()];
		frames.push(
			this._event("response.failed", {
				response: this._responseObject("failed", { code: errorType, message: message }),
			}),
		);
		this._terminal = true;
		return frames;
	}

	/**
	 * 确保响应 ID、模型与创建时间已就绪。
	 */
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

	/**
	 * 发出 response.created 与 response.in_progress；整条流只发一次。
	 */
	private _startFrames(): ProtocolEvent[] {
		if (this._started) {
			return [];
		}
		this._started = true;
		this._ensureIdentity();
		return [
			this._event("response.created", {
				response: this._responseObject("in_progress", null),
			}),
			this._event("response.in_progress", {
				response: this._responseObject("in_progress", null),
			}),
		];
	}

	/**
	 * 构造一条带序号的事件。
	 * @param type - 事件名
	 * @param payload - 事件数据中除 type/sequence_number 之外的字段
	 */
	private _event(type: string, payload: Record<string, unknown>): ProtocolEvent {
		return {
			event: type,
			data: { type: type, sequence_number: this._sequence++, ...payload },
		};
	}

	/**
	 * 处理正文增量：必要时建立 message 输出项，再追加文本。
	 * @param text - 文本增量
	 */
	private _textDelta(text: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._ensureTextItem()];
		const item = this._textItem;
		if (item === undefined) {
			return frames;
		}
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
		return frames;
	}

	/**
	 * 处理思考增量：必要时建立 reasoning 输出项，再追加思考文本。
	 * @param text - 思考文本增量
	 */
	private _thinkingDelta(text: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._ensureReasoningItem()];
		const item = this._reasoningItem;
		if (item === undefined) {
			return frames;
		}
		item.text += text;
		frames.push(
			this._event("response.reasoning_summary_text.delta", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				summary_index: 0,
				delta: text,
			}),
		);
		return frames;
	}

	/**
	 * 累计思考签名；签名只在关闭 reasoning 项时写出。
	 * @param signature - 上游签名
	 */
	private _thinkingSignature(signature: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._ensureReasoningItem()];
		const item = this._reasoningItem;
		if (item !== undefined) {
			item.signature = `${item.signature ?? ""}${signature}`;
		}
		return frames;
	}

	/**
	 * 开始一个函数调用输出项；先关闭正在进行的思考与正文项。
	 * @param index - 逻辑工具序号
	 * @param id - 调用 ID
	 * @param name - 工具名
	 */
	private _toolCallStart(index: number, id: string, name: string): ProtocolEvent[] {
		const frames = [...this._startFrames(), ...this._closeReasoningItem(), ...this._closeTextItem()];
		const outputIndex = this._nextOutputIndex++;
		const itemId = `${this._responseId}_function_${outputIndex}`;
		this._toolItems.set(index, {
			itemId: itemId,
			outputIndex: outputIndex,
			callId: id,
			name: name,
			arguments: "",
		});
		const item = { id: itemId, type: "function_call", status: "in_progress", call_id: id, name: name, arguments: "" };
		this._outputItems.set(outputIndex, item);
		frames.push(this._event("response.output_item.added", { output_index: outputIndex, item: item }));
		return frames;
	}

	/**
	 * 追加函数调用参数增量。
	 * @param index - 逻辑工具序号
	 * @param delta - 参数增量
	 */
	private _toolCallArguments(index: number, delta: string): ProtocolEvent[] {
		const state = this._toolItems.get(index);
		if (state === undefined) {
			return [];
		}
		state.arguments += delta;
		return [
			this._event("response.function_call_arguments.delta", {
				item_id: state.itemId,
				output_index: state.outputIndex,
				delta: delta,
			}),
		];
	}

	/**
	 * 结束一个函数调用输出项。
	 * @param index - 逻辑工具序号
	 */
	private _toolCallStop(index: number): ProtocolEvent[] {
		return this._closeToolItem(index);
	}

	/**
	 * 记录结束原因，并关闭仍在进行中的输出项。
	 * @param reason - 结束原因
	 */
	private _finish(reason: FinishReason): ProtocolEvent[] {
		if (this._finishReason !== undefined) {
			return [];
		}
		this._finishReason = reason;
		const frames = [...this._startFrames(), ...this._closeReasoningItem(), ...this._closeTextItem()];
		for (const index of this._toolItems.keys()) {
			frames.push(...this._closeToolItem(index));
		}
		return frames;
	}

	/**
	 * 确保正文输出项已建立，并发出 added 帧。
	 */
	private _ensureTextItem(): ProtocolEvent[] {
		if (this._textItem !== undefined) {
			return [];
		}
		const outputIndex = this._nextOutputIndex++;
		const itemId = `${this._responseId}_message_${outputIndex}`;
		this._textItem = { itemId: itemId, outputIndex: outputIndex, contentIndex: 0, text: "" };
		const item = { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] };
		this._outputItems.set(outputIndex, item);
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

	/**
	 * 关闭正文输出项并发出对应 done 帧。
	 */
	private _closeTextItem(): ProtocolEvent[] {
		const item = this._textItem;
		if (item === undefined) {
			return [];
		}
		this._textItem = undefined;
		const content = { type: "output_text", annotations: [], logprobs: [], text: item.text };
		this._outputItems.set(item.outputIndex, {
			id: item.itemId,
			type: "message",
			status: "completed",
			role: "assistant",
			content: [content],
		});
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
				part: content,
			}),
			this._event("response.output_item.done", {
				output_index: item.outputIndex,
				item: {
					id: item.itemId,
					type: "message",
					status: "completed",
					role: "assistant",
					content: [content],
				},
			}),
		];
	}

	/**
	 * 确保思考输出项已建立，并发出 added 帧。
	 */
	private _ensureReasoningItem(): ProtocolEvent[] {
		if (this._reasoningItem !== undefined) {
			return [];
		}
		const outputIndex = this._nextOutputIndex++;
		const itemId = `${this._responseId}_reasoning_${outputIndex}`;
		this._reasoningItem = { itemId: itemId, outputIndex: outputIndex, text: "" };
		const item = { id: itemId, type: "reasoning", status: "in_progress", summary: [] };
		this._outputItems.set(outputIndex, item);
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

	/**
	 * 关闭思考输出项并写出累计签名。
	 */
	private _closeReasoningItem(): ProtocolEvent[] {
		const item = this._reasoningItem;
		if (item === undefined) {
			return [];
		}
		this._reasoningItem = undefined;
		const part = { type: "summary_text", text: item.text };
		this._outputItems.set(item.outputIndex, {
			id: item.itemId,
			type: "reasoning",
			status: "completed",
			summary: [part],
			...(item.signature === undefined ? {} : { encrypted_content: item.signature }),
		});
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
				part: part,
			}),
			this._event("response.output_item.done", {
				output_index: item.outputIndex,
				item: {
					id: item.itemId,
					type: "reasoning",
					status: "completed",
					summary: [part],
					...(item.signature === undefined ? {} : { encrypted_content: item.signature }),
				},
			}),
		];
	}

	/**
	 * 关闭函数调用输出项并发出参数与输出项的 done 帧。
	 * @param index - 逻辑工具序号
	 */
	private _closeToolItem(index: number): ProtocolEvent[] {
		const state = this._toolItems.get(index);
		if (state === undefined || this._closedToolIndexes.has(index)) {
			return [];
		}
		this._closedToolIndexes.add(index);
		const item = {
			id: state.itemId,
			type: "function_call",
			status: "completed",
			call_id: state.callId,
			name: state.name,
			arguments: state.arguments,
		};
		this._outputItems.set(state.outputIndex, item);
		return [
			this._event("response.function_call_arguments.done", {
				item_id: state.itemId,
				output_index: state.outputIndex,
				arguments: state.arguments,
			}),
			this._event("response.output_item.done", { output_index: state.outputIndex, item: item }),
		];
	}

	/**
	 * 构造终止事件；长度与安全截断记为 incomplete，其余记为 completed。
	 * @param reason - 结束原因
	 */
	private _terminalFrame(reason: FinishReason): ProtocolEvent {
		this._ensureIdentity();
		const status = reason === "length" || reason === "content_filter" ? "incomplete" : "completed";
		const type = status === "incomplete" ? "response.incomplete" : "response.completed";
		return this._event(type, {
			response: this._responseObject(status, null),
		});
	}

	/**
	 * 组装 Responses 快照对象；所有 output_item 挂在这里随事件一起发出。
	 * @param status - 快照状态
	 * @param error - 错误结构，无错误时为 null
	 */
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
			usage: this._usage === undefined ? null : responsesUsage(this._usage),
			user: null,
			metadata: {},
		};
	}
}

/**
 * 创建 Gemini → Responses 的流式翻译器。
 * @param context - 模型映射；入口是 responses，includeDone 不参与
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => new GeminiToResponsesStream(context);
