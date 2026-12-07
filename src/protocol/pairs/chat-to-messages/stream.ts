/**
 * messages → chat 流式翻译。
 *
 * Messages 的 SSE 是「消息生命周期」：message_start 建立 ID 与模型，content_block_start/
 * delta/stop 划分文本、思考、工具三类块，message_delta 携带 stop_reason 与尾部用量，
 * message_stop 收尾。chat 的 SSE 是「增量片段」：每条 chunk 重复完整身份字段，正文、思考、
 * 工具参数各走 delta 字段，结束原因只在最后一帧出现，用量单独一帧，入口是 chat 时通常
 * 还要补一个 [DONE]。
 *
 * 因此转换器要同时维护两侧状态：上游侧跟踪块索引到工具序号的映射、是否已经出现过工具
 * 调用、是否已经收到 stop_reason；入口侧跟踪是否发过 role 帧、ID/created、是否已经收尾、
 * 用量是否已经发出。chat 的工具调用增量按 tool_calls[].index 对齐，所以上游每个 tool_use
 * 块都会被分配一个从 0 开始递增的稳定序号，块内 arguments 的 partial_json 原样转成
 * arguments 增量。
 *
 * includeDone 只在入口是 chat 时有意义：未显式关闭时 flush 补一条 [DONE]，因为多数 chat
 * 客户端靠它判断流结束；上游已经发过 error 时仍然补，这个流在协议层已经结束。
 *
 * 思考内容映射到 reasoning_content 增量；Messages 的 thinking signature 在 chat 侧没有
 * 对应字段，不产生任何帧。结束原因 max_tokens 归为 length、refusal/sensitive 归为
 * content_filter；只要出现过工具调用，除这两种之外都改报 tool_calls，和 chat 客户端判断
 * 是否需要继续执行工具的方式保持一致。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";
import { numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";

/** 归一化后的结束原因；只在本文件内使用。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/** 归一化后的用量累计值。 */
interface UsageTotals {
	/** 输入 token，包含缓存命中与写入。 */
	inputTokens: number;
	/** 输出 token。 */
	outputTokens: number;
	/** 缓存命中 token。 */
	cachedTokens?: number;
	/** 缓存写入 token。 */
	cacheCreationTokens?: number;
}

/**
 * 从 Anthropic usage 归一化 token 用量。
 * @param usage - usage 对象
 */
function usageFromAnthropic(usage: Record<string, unknown> | undefined): UsageTotals {
	const input = numberAt(usage, "input_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens") ?? 0;
	const cached = numberAt(usage, "cache_read_input_tokens");
	const cacheCreation = numberAt(usage, "cache_creation_input_tokens");
	return {
		inputTokens: input + (cached ?? 0) + (cacheCreation ?? 0),
		outputTokens: output,
		...(cached === undefined ? {} : { cachedTokens: cached }),
		...(cacheCreation === undefined ? {} : { cacheCreationTokens: cacheCreation }),
	};
}

/**
 * 合并流式分片里的用量，字段取较大值。
 * @param current - 已累计用量
 * @param next - 新到用量
 */
function mergeUsage(current: UsageTotals | undefined, next: UsageTotals): UsageTotals {
	if (current === undefined) {
		return next;
	}
	const inputTokens = Math.max(current.inputTokens, next.inputTokens);
	const outputTokens = Math.max(current.outputTokens, next.outputTokens);
	return {
		inputTokens: inputTokens,
		outputTokens: outputTokens,
		...(current.cachedTokens === undefined && next.cachedTokens === undefined
			? {}
			: { cachedTokens: Math.max(current.cachedTokens ?? 0, next.cachedTokens ?? 0) }),
		...(current.cacheCreationTokens === undefined && next.cacheCreationTokens === undefined
			? {}
			: { cacheCreationTokens: Math.max(current.cacheCreationTokens ?? 0, next.cacheCreationTokens ?? 0) }),
	};
}

/**
 * 把归一化用量转成 chat usage。
 * @param usage - 归一化用量
 */
function chatUsage(usage: UsageTotals): Record<string, unknown> {
	return {
		prompt_tokens: usage.inputTokens,
		completion_tokens: usage.outputTokens,
		total_tokens: usage.inputTokens + usage.outputTokens,
		...(usage.cachedTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: usage.cachedTokens } }),
	};
}

/**
 * Anthropic stop_reason 转归一化结束原因。
 * @param reason - stop_reason
 */
function finishFromAnthropic(reason: string | undefined): FinishReason {
	switch (reason) {
		case "max_tokens":
		case "model_context_window_exceeded":
			return "length";
		case "tool_use":
			return "tool_calls";
		case "refusal":
		case "sensitive":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * 归一化结束原因转 chat finish_reason。
 * @param reason - 归一化原因
 * @param hasToolCalls - 是否带工具调用
 */
function finishToChat(reason: FinishReason, hasToolCalls: boolean): string {
	if (hasToolCalls && reason !== "length" && reason !== "content_filter") {
		return "tool_calls";
	}
	switch (reason) {
		case "length":
			return "length";
		case "tool_calls":
			return "tool_calls";
		case "content_filter":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * 一条 messages 流到 chat 流的有状态转换器。
 */
class MessagesToChatStream implements StreamTranslator {
	/** 入口流是否补 [DONE]。 */
	private readonly _includeDone: boolean;
	/** 回填给客户端的模型名。 */
	private readonly _model: string;
	/** 上游是否已经出现过 message_start。 */
	private _upstreamStarted = false;
	/** 上游是否已经给出结束原因。 */
	private _upstreamFinished = false;
	/** 上游是否出现过 tool_use 块，用于结束原因判定。 */
	private _upstreamSawToolCall = false;
	/** 入口流是否出现过工具调用，用于结束原因判定。 */
	private _chatSawToolCall = false;
	/** 下一个可分配的工具序号。 */
	private _nextToolIndex = 0;
	/** 上游内容块索引到工具序号的映射。 */
	private readonly _toolIndexByBlock = new Map<number, number>();
	/** 上游内容块索引到块类型的映射。 */
	private readonly _blockTypes = new Map<number, "text" | "thinking" | "tool">();
	/** 回填给客户端的响应 ID。 */
	private _id = "";
	/** 响应创建时间（秒）。 */
	private _created = 0;
	/** 入口流是否已经发过 role 帧。 */
	private _started = false;
	/** 入口流是否已经收尾。 */
	private _finished = false;
	/** 入口流是否已经完全结束。 */
	private _terminal = false;
	/** 累计用量。 */
	private _usage: UsageTotals | undefined;
	/** 用量帧是否已经发出。 */
	private _usageEmitted = false;

	constructor(context: TranslationContext) {
		this._includeDone = context.includeDone !== false;
		this._model = context.model;
	}

	/**
	 * 转换一条上游 SSE 事件。
	 * @param event - 上游事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (this._terminal) {
			// 流已经 flush 过，再到的上游事件没有入口侧位置可放。
			return [];
		}
		if (typeof event.data === "string") {
			// 上游的非 JSON 行（例如异常实现的 [DONE]）没有可翻译的语义，直接丢弃。
			return [];
		}
		const payload = event.data;
		switch (stringAt(payload, "type") ?? event.event ?? "") {
			case "message_start":
				return this._messageStart(payload);
			case "content_block_start":
				return this._contentBlockStart(payload);
			case "content_block_delta":
				return this._contentBlockDelta(payload);
			case "content_block_stop": {
				const index = numberAt(payload, "index") ?? 0;
				// chat 没有块的概念，工具调用的收尾也不需要额外帧。
				this._blockTypes.delete(index);
				return [];
			}
			case "message_delta":
				return this._messageDelta(payload);
			case "message_stop":
				return this._messageStop();
			case "ping":
				// chat 没有独立的心跳事件，上游 ping 只用于保活，不往入口流里塞帧。
				return [];
			case "error":
				return this._error(payload);
			default:
				return [];
		}
	}

	/**
	 * 冲刷终止帧。
	 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const frames: ProtocolEvent[] = [];
		if (!this._finished) {
			frames.push(...this._startFrames());
			frames.push(this._chunk({}, finishToChat("stop", false)));
			this._finished = true;
		}
		frames.push(...this._usageFrames());
		if (this._includeDone) {
			frames.push({ data: "[DONE]" });
		}
		this._terminal = true;
		return frames;
	}

	/**
	 * 处理 message_start。
	 * @param payload - 事件载荷
	 */
	private _messageStart(payload: Record<string, unknown>): ProtocolEvent[] {
		if (this._upstreamStarted) {
			return [];
		}
		this._upstreamStarted = true;
		const message = recordAt(payload, "message");
		const usage = recordAt(message, "usage");
		if (usage !== undefined) {
			this._usage = mergeUsage(this._usage, usageFromAnthropic(usage));
		}
		// 上游把 ID 和创建时间放在 message_start 里；即使流已经开始，这两项也照旧覆盖。
		this._id = stringAt(message, "id") ?? generateId("msg");
		this._created = Math.floor(Date.now() / 1000);
		const frames = this._startFrames();
		if (this._usage !== undefined && this._finished) {
			frames.push(...this._usageFrames());
		}
		return frames;
	}

	/**
	 * 处理 content_block_start。
	 * @param payload - 事件载荷
	 */
	private _contentBlockStart(payload: Record<string, unknown>): ProtocolEvent[] {
		const index = numberAt(payload, "index") ?? 0;
		const block = recordAt(payload, "content_block") ?? {};
		const blockType = stringAt(block, "type");
		if (blockType === "tool_use") {
			this._upstreamSawToolCall = true;
			this._chatSawToolCall = true;
			const toolIndex = this._nextToolIndex++;
			this._toolIndexByBlock.set(index, toolIndex);
			this._blockTypes.set(index, "tool");
			const frames = [
				...this._startFrames(),
				this._chunk(
					{
						tool_calls: [
							{
								index: toolIndex,
								id: stringAt(block, "id") ?? generateId("toolu"),
								type: "function",
								function: { name: stringAt(block, "name") ?? "", arguments: "" },
							},
						],
					},
					null,
				),
			];
			const input = block["input"];
			// 上游可能把整段参数直接放在 content_block_start 里，此时补一条参数增量。
			if (input !== null && typeof input === "object" && Object.keys(input).length > 0) {
				frames.push(this._chunk({ tool_calls: [{ index: toolIndex, function: { arguments: JSON.stringify(input) } }] }, null));
			}
			return frames;
		}
		const startText = stringAt(block, "text");
		if (startText !== undefined && startText.length > 0) {
			this._blockTypes.set(index, "text");
			return [...this._startFrames(), this._chunk({ content: startText }, null)];
		}
		if (blockType === "thinking") {
			this._blockTypes.set(index, "thinking");
			const thinking = stringAt(block, "thinking");
			if (thinking === undefined || thinking.length === 0) {
				// 没有正文也没有签名时上游这一帧不携带任何信息，入口流也不应出现新帧。
				return [];
			}
			// thinking 的 signature 在 chat 入口没有对应字段，不产生任何帧。
			return [...this._startFrames(), this._chunk({ reasoning_content: thinking }, null)];
		}
		this._blockTypes.set(index, "text");
		return [];
	}

	/**
	 * 处理 content_block_delta。
	 * @param payload - 事件载荷
	 */
	private _contentBlockDelta(payload: Record<string, unknown>): ProtocolEvent[] {
		const index = numberAt(payload, "index") ?? 0;
		const delta = recordAt(payload, "delta") ?? {};
		switch (stringAt(delta, "type")) {
			case "text_delta": {
				const text = stringAt(delta, "text");
				if (text === undefined || text.length === 0) {
					return [];
				}
				return [...this._startFrames(), this._chunk({ content: text }, null)];
			}
			case "thinking_delta": {
				const thinking = stringAt(delta, "thinking");
				if (thinking === undefined || thinking.length === 0) {
					return [];
				}
				return [...this._startFrames(), this._chunk({ reasoning_content: thinking }, null)];
			}
			case "signature_delta":
				return [];
			case "input_json_delta": {
				const frames: ProtocolEvent[] = [];
				let toolIndex = this._toolIndexByBlock.get(index);
				if (toolIndex === undefined) {
					// 没有成对 content_block_start 的增量也要能落成 tool_calls，否则客户端拿不到。
					toolIndex = this._nextToolIndex++;
					this._toolIndexByBlock.set(index, toolIndex);
					this._blockTypes.set(index, "tool");
					this._chatSawToolCall = true;
					frames.push(...this._startFrames());
					frames.push(
						this._chunk(
							{
								tool_calls: [
									{
										index: toolIndex,
										id: generateId("toolu"),
										type: "function",
										function: { name: "", arguments: "" },
									},
								],
							},
							null,
						),
					);
				}
				const partial = stringAt(delta, "partial_json");
				if (partial !== undefined && partial.length > 0) {
					frames.push(...this._startFrames());
					frames.push(this._chunk({ tool_calls: [{ index: toolIndex, function: { arguments: partial } }] }, null));
				}
				return frames;
			}
			default:
				return [];
		}
	}

	/**
	 * 处理 message_delta。
	 * @param payload - 事件载荷
	 */
	private _messageDelta(payload: Record<string, unknown>): ProtocolEvent[] {
		const frames: ProtocolEvent[] = [];
		const usage = recordAt(payload, "usage");
		if (usage !== undefined) {
			this._usage = mergeUsage(this._usage, usageFromAnthropic(usage));
			if (this._finished) {
				frames.push(...this._usageFrames());
			}
		}
		const delta = recordAt(payload, "delta");
		const stopReason = stringAt(delta, "stop_reason");
		if (stopReason === undefined || this._upstreamFinished) {
			return frames;
		}
		this._upstreamFinished = true;
		const mapped = finishFromAnthropic(stopReason);
		const reason: FinishReason =
			this._upstreamSawToolCall && mapped !== "length" && mapped !== "content_filter" ? "tool_calls" : mapped;
		if (this._finished) {
			return frames;
		}
		this._finished = true;
		frames.push(...this._startFrames());
		frames.push(this._chunk({}, finishToChat(reason, this._chatSawToolCall)));
		frames.push(...this._usageFrames());
		return frames;
	}

	/**
	 * 处理 message_stop。
	 */
	private _messageStop(): ProtocolEvent[] {
		if (this._upstreamFinished) {
			return [];
		}
		this._upstreamFinished = true;
		if (this._finished) {
			return [];
		}
		this._finished = true;
		return [...this._startFrames(), this._chunk({}, finishToChat("stop", this._chatSawToolCall)), ...this._usageFrames()];
	}

	/**
	 * 处理 error 事件。
	 * @param payload - 事件载荷
	 */
	private _error(payload: Record<string, unknown>): ProtocolEvent[] {
		const error = recordAt(payload, "error");
		const errorType = stringAt(error, "type") ?? "api_error";
		const message = stringAt(error, "message") ?? "上游流式响应失败";
		// 上游可能在同一段流里重复报错，且错误帧是客户端唯一能看到的失败信号，
		// 所以即使已经收尾也照常转发，不再补 role 帧。
		this._finished = true;
		return [...this._startFrames(), { data: { error: { message: message, type: errorType } } }];
	}

	/**
	 * 补齐 ID 与创建时间；首次补齐同时算作流已经开始。
	 */
	private _ensureIdentity(): void {
		if (!this._started) {
			this._started = true;
			if (this._id.length === 0) {
				this._id = generateId("chatcmpl");
			}
			if (this._created === 0) {
				this._created = Math.floor(Date.now() / 1000);
			}
		}
	}

	/**
	 * 入口流的 role 帧；身份补齐过就不再补。
	 */
	private _startFrames(): ProtocolEvent[] {
		if (this._started) {
			return [];
		}
		this._ensureIdentity();
		return [
			{
				data: {
					id: this._id,
					object: "chat.completion.chunk",
					created: this._created,
					model: this._model,
					choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
				},
			},
		];
	}

	/**
	 * 构造一条 chat chunk。
	 * @param delta - 增量内容
	 * @param finishReason - 结束原因；中间帧为 null
	 */
	private _chunk(delta: Record<string, unknown>, finishReason: string | null): ProtocolEvent {
		this._ensureIdentity();
		return {
			data: {
				id: this._id,
				object: "chat.completion.chunk",
				created: this._created,
				model: this._model,
				choices: [{ index: 0, delta: delta, finish_reason: finishReason }],
			},
		};
	}

	/**
	 * 用量帧；只在有累计用量且尚未发出时产生。
	 */
	private _usageFrames(): ProtocolEvent[] {
		if (this._usage === undefined || this._usageEmitted) {
			return [];
		}
		this._usageEmitted = true;
		this._ensureIdentity();
		return [
			{
				data: {
					id: this._id,
					object: "chat.completion.chunk",
					created: this._created,
					model: this._model,
					choices: [],
					usage: chatUsage(this._usage),
				},
			},
		];
	}
}

/**
 * 创建 messages → chat 的流式转换器。
 * @param context - 模型映射与终止帧选项
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => new MessagesToChatStream(context);
