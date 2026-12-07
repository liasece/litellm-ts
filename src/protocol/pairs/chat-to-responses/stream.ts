/**
 * responses SSE → chat SSE 流式转换。
 *
 * 上游的事件序列围绕「输出项」组织：response.created 给出响应身份，正文有
 * response.output_text.delta，思考有 reasoning_summary_text.delta / reasoning_text.delta，
 * 工具调用先 output_item.added 再 function_call_arguments.delta 再 output_item.done，
 * 最后 response.completed 或 response.incomplete 收尾。chat 的流是一条 chunk 序列，每帧只有
 * choices[0].delta，且首帧要带 role、末帧要带 finish_reason，用量单独一帧，最后按入口约定
 * 补 [DONE]。所以这里维护一套有状态映射：把输出项上的增量直接翻译成 delta 片段，把终止
 * 状态翻译成 finish_reason，并在收尾时把用量补成一帧。
 *
 * 工具调用的差异最大。responses 的 output_index 与 chat 的 tool_calls[].index 语义不同：
 * 前者标识输出项位置，后者标识第几个工具调用。转换时按「第几个进入的工具项」重新编号，
 * 这样 chat 客户端才能把同一调用的参数增量拼回一起。调用 ID 从 call_id（兼容实现用 id）
 * 取，缺失时才生成；上游只发 done 不发 added 时要补一发调用头，否则整段调用会丢。
 *
 * 思考上，responses 的思考增量最终要落成 chat 的 reasoning_content 增量；签名
 * （encrypted_content 或独立的签名事件）在 chat 流里没有容器，直接丢弃。
 *
 * 用量上，responses 只在终止事件里给出 usage，chat 习惯在 finish_reason 之后单独发一帧
 * 只带 usage 的 chunk，因此终止事件里的 usage 要延后到终止帧之后输出，且在 flush 时兜底
 * 补发一次。结束原因上，incomplete 按 incomplete_details.reason 区分长度与内容过滤；
 * completed 时如果这次流里出现过工具调用就报 tool_calls，否则报 stop。错误事件转换为 chat
 * 风格的 {error:{type,message}} 帧，不再补 finish_reason，但 flush 仍会按入口约定收尾。
 *
 * 入口是 chat，所以 flush 的最后要按 includeDone 决定是否补 [DONE]；这个开关只有入口是
 * chat 时才有意义。
 */

import { numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";
import { chatUsageFromResponsesUsage } from "./response";

/** 当前时间（秒）。 */
function nowSeconds(): number {
	return Math.floor(Date.now() / 1000);
}

/**
 * 把协议内的结束原因翻译成 chat 的 finish_reason。
 *
 * chat 没有独立的「错误」结束原因；出现过工具调用时统一报 tool_calls，长度截断与内容
 * 过滤保持各自的值，其余都归到 stop。
 * @param reason - 协议内结束原因
 * @param hasToolCalls - 这次流里是否出现过工具调用
 */
function chatFinishReason(reason: string, hasToolCalls: boolean): string {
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
 * 单条上游流对应的状态化翻译器。
 *
 * 一个实例只处理一条流，状态包括 chat 帧的身份（id、created）、终止状态、用量，以及
 * responses 输出位置到 chat 工具序号的映射。
 */
class ChatStreamFromResponses implements StreamTranslator {
	private readonly _context: TranslationContext;
	private readonly _toolIndexByOutput = new Map<number, number>();
	private readonly _toolArguments = new Map<number, string>();
	private _id = "";
	private _created = 0;
	private _chatStarted = false;
	private _identityResolved = false;
	private _terminal = false;
	private _chatFinished = false;
	private _upstreamStarted = false;
	private _upstreamFinished = false;
	// 两个工具调用标记看似重复，实际取自旧管线的两层状态：上游解码侧只在 added / done 里
	// 置位，chat 侧则在每发出一条调用头帧时置位。只发参数增量、不发 added 的上游会让两者
	// 短暂不一致，而 finish_reason 用的是 chat 侧标记，所以这里必须分别记录。
	private _upstreamSawToolCall = false;
	private _emittedToolCall = false;
	private _usage: Record<string, unknown> | undefined;
	private _usageEmitted = false;
	private _nextToolIndex = 0;

	/**
	 * @param context - 模型映射
	 */
	constructor(context: TranslationContext) {
		this._context = context;
	}

	/**
	 * 输入一条上游事件，返回零到多条 chat 事件。
	 * @param event - responses SSE 事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (typeof event.data === "string") {
			return [];
		}
		const payload = event.data;
		const type = stringAt(payload, "type") ?? event.event ?? "";
		switch (type) {
			case "response.created":
				return this._handleCreated(payload);
			case "response.output_item.added":
				return this._handleItemAdded(payload);
			case "response.output_text.delta":
				return this._handleTextDelta(payload);
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
				return this._handleThinkingDelta(payload);
			case "response.function_call_arguments.delta":
				return this._handleArgumentsDelta(payload);
			case "response.output_item.done":
				return this._handleItemDone(payload);
			case "response.completed":
			case "response.incomplete":
				return this._handleTerminal(type, payload);
			case "response.failed":
				return this._handleFailed(payload);
			case "error":
			case "response.error":
				return this._handleError(payload);
			default:
				return [];
		}
	}

	/** 上游结束后冲刷终止帧。 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const frames: ProtocolEvent[] = [];
		if (!this._chatFinished) {
			frames.push(...this._startFrames());
			frames.push(this._chunkFrame({}, chatFinishReason("stop", false)));
			this._chatFinished = true;
		}
		frames.push(...this._usageFrames());
		if (this._context.includeDone !== false) {
			frames.push({ data: "[DONE]" });
		}
		this._terminal = true;
		return frames;
	}

	/**
	 * 处理 response.created：确定 chat 帧的 id 与 created，并发出首帧。
	 * @param payload - 事件载荷
	 */
	private _handleCreated(payload: Record<string, unknown>): ProtocolEvent[] {
		if (this._upstreamStarted) {
			return [];
		}
		this._upstreamStarted = true;
		const response = recordAt(payload, "response");
		this._id = stringAt(response, "id") ?? generateId("resp");
		this._created = numberAt(response, "created_at") ?? nowSeconds();
		return this._startFrames();
	}

	/**
	 * 处理 response.output_item.added：工具项开始时先发一次调用头。
	 * @param payload - 事件载荷
	 */
	private _handleItemAdded(payload: Record<string, unknown>): ProtocolEvent[] {
		const item = recordAt(payload, "item");
		const itemType = stringAt(item, "type");
		if (itemType !== "function_call" && itemType !== "custom_tool_call") {
			return [];
		}
		const outputIndex = numberAt(payload, "output_index") ?? this._nextToolIndex;
		const toolIndex = this._nextToolIndex++;
		this._upstreamSawToolCall = true;
		this._toolIndexByOutput.set(outputIndex, toolIndex);
		const initial = stringAt(item, "arguments") ?? stringAt(item, "input") ?? "";
		this._toolArguments.set(toolIndex, initial);
		const frames = this._startFrames();
		frames.push(
			this._toolCallStartFrame(toolIndex, stringAt(item, "call_id", "id") ?? generateId("call"), stringAt(item, "name") ?? ""),
		);
		if (initial.length > 0) {
			frames.push(this._toolArgumentsFrame(toolIndex, initial));
		}
		return frames;
	}

	/**
	 * 处理 response.output_text.delta：正文增量。
	 * @param payload - 事件载荷
	 */
	private _handleTextDelta(payload: Record<string, unknown>): ProtocolEvent[] {
		const delta = stringAt(payload, "delta");
		if (delta === undefined || delta.length === 0) {
			return [];
		}
		return [...this._startFrames(), this._chunkFrame({ content: delta }, null)];
	}

	/**
	 * 处理思考增量事件：落成 reasoning_content 增量。
	 * @param payload - 事件载荷
	 */
	private _handleThinkingDelta(payload: Record<string, unknown>): ProtocolEvent[] {
		const delta = stringAt(payload, "delta");
		if (delta === undefined || delta.length === 0) {
			return [];
		}
		return [...this._startFrames(), this._chunkFrame({ reasoning_content: delta }, null)];
	}

	/**
	 * 处理 response.function_call_arguments.delta：参数增量。
	 *
	 * 少数兼容上游不发 output_item.added 就直接发参数，这时要在这里补调用头，
	 * 否则 chat 客户端拿不到工具名和调用 ID。
	 * @param payload - 事件载荷
	 */
	private _handleArgumentsDelta(payload: Record<string, unknown>): ProtocolEvent[] {
		const outputIndex = numberAt(payload, "output_index") ?? 0;
		const frames = this._startFrames();
		let toolIndex = this._toolIndexByOutput.get(outputIndex);
		if (toolIndex === undefined) {
			toolIndex = this._nextToolIndex++;
			this._toolIndexByOutput.set(outputIndex, toolIndex);
			frames.push(this._toolCallStartFrame(toolIndex, generateId("call"), ""));
		}
		const delta = stringAt(payload, "delta");
		if (delta !== undefined && delta.length > 0) {
			this._toolArguments.set(toolIndex, `${this._toolArguments.get(toolIndex) ?? ""}${delta}`);
			frames.push(this._toolArgumentsFrame(toolIndex, delta));
		}
		return frames;
	}

	/**
	 * 处理 response.output_item.done：补齐参数并收尾这个工具项。
	 *
	 * 上游可能只发 done 不发 added；此时整段参数都在 done 里，需要补调用头并一次性发出。
	 * 已经通过增量发过的参数不再重复，避免客户端拼出双份 JSON。
	 * @param payload - 事件载荷
	 */
	private _handleItemDone(payload: Record<string, unknown>): ProtocolEvent[] {
		const item = recordAt(payload, "item");
		const itemType = stringAt(item, "type");
		if (itemType !== "function_call" && itemType !== "custom_tool_call") {
			return [];
		}
		const outputIndex = numberAt(payload, "output_index") ?? 0;
		const full = stringAt(item, "arguments") ?? stringAt(item, "input");
		const existing = this._toolIndexByOutput.get(outputIndex);
		if (existing === undefined) {
			const name = stringAt(item, "name");
			if (name === undefined || name.length === 0) {
				return [];
			}
			const frames = this._startFrames();
			const toolIndex = this._nextToolIndex++;
			this._upstreamSawToolCall = true;
			this._toolIndexByOutput.set(outputIndex, toolIndex);
			this._toolArguments.set(toolIndex, full ?? "");
			frames.push(this._toolCallStartFrame(toolIndex, stringAt(item, "call_id", "id") ?? generateId("call"), name));
			if (full !== undefined && full.length > 0) {
				frames.push(this._toolArgumentsFrame(toolIndex, full));
			}
			this._toolIndexByOutput.delete(outputIndex);
			return frames;
		}
		const frames = this._startFrames();
		const seen = this._toolArguments.get(existing) ?? "";
		if (seen.length === 0 && full !== undefined && full.length > 0) {
			frames.push(this._toolArgumentsFrame(existing, full));
		}
		this._toolIndexByOutput.delete(outputIndex);
		return frames;
	}

	/**
	 * 处理 response.completed / response.incomplete：输出用量与终止帧。
	 * @param type - 事件类型
	 * @param payload - 事件载荷
	 */
	private _handleTerminal(type: string, payload: Record<string, unknown>): ProtocolEvent[] {
		const response = recordAt(payload, "response") ?? payload;
		const frames: ProtocolEvent[] = [];
		const usage = recordAt(response, "usage");
		if (usage !== undefined) {
			this._usage = chatUsageFromResponsesUsage(usage);
			// 用量在终止帧之前到达时先攒着，等 finish 帧发完再单独补一帧，符合 chat 的帧序。
			if (this._chatFinished) {
				frames.push(...this._usageFrames());
			}
		}
		if (this._upstreamFinished) {
			return frames;
		}
		this._upstreamFinished = true;
		const status = stringAt(response, "status");
		const incomplete = type === "response.incomplete" || status === "incomplete";
		const incompleteReason = stringAt(recordAt(response, "incomplete_details"), "reason");
		const reason = !incomplete
			? this._upstreamSawToolCall
				? "tool_calls"
				: "stop"
			: incompleteReason === "content_filter"
				? "content_filter"
				: "length";
		if (this._chatFinished) {
			return frames;
		}
		this._chatFinished = true;
		frames.push(...this._startFrames());
		frames.push(this._chunkFrame({}, chatFinishReason(reason, this._emittedToolCall)));
		frames.push(...this._usageFrames());
		return frames;
	}

	/**
	 * 处理 response.failed：把响应体里的错误转成 chat 错误帧。
	 * @param payload - 事件载荷
	 */
	private _handleFailed(payload: Record<string, unknown>): ProtocolEvent[] {
		const response = recordAt(payload, "response");
		const error = recordAt(response, "error") ?? recordAt(payload, "error");
		return this._errorFrames(error);
	}

	/**
	 * 处理 error / response.error：错误载荷本身可能就是错误对象。
	 * @param payload - 事件载荷
	 */
	private _handleError(payload: Record<string, unknown>): ProtocolEvent[] {
		const error = recordAt(payload, "error") ?? payload;
		return this._errorFrames(error);
	}

	/**
	 * 构造 chat 错误帧；错误之后不再发 finish_reason。
	 * @param error - 错误对象
	 */
	private _errorFrames(error: Record<string, unknown> | undefined): ProtocolEvent[] {
		this._chatFinished = true;
		return [
			...this._startFrames(),
			{
				data: {
					error: {
						message: stringAt(error, "message") ?? "上游流式响应失败",
						type: stringAt(error, "code", "type") ?? "upstream_error",
					},
				},
			},
		];
	}

	/**
	 * 补 id、created 等首帧身份字段。
	 *
	 * 只解析一次：上游随后发来的 response.created 可以直接改写 id 与 created，但改写后
	 * 不再回填默认值，否则一份 created_at 为 0 的上游响应会被本地时间悄悄顶掉。
	 */
	private _ensureIdentity(): void {
		if (this._identityResolved) {
			return;
		}
		this._identityResolved = true;
		if (this._id.length === 0) {
			this._id = generateId("chatcmpl");
		}
		if (this._created === 0) {
			this._created = nowSeconds();
		}
	}

	/** 返回首帧（只发一次）。 */
	private _startFrames(): ProtocolEvent[] {
		if (this._chatStarted) {
			return [];
		}
		this._chatStarted = true;
		this._ensureIdentity();
		return [this._chunkFrame({ role: "assistant", content: "" }, null)];
	}

	/**
	 * 构造一条 chat chunk 帧。
	 * @param delta - choices[0].delta
	 * @param finishReason - choices[0].finish_reason
	 */
	private _chunkFrame(delta: Record<string, unknown>, finishReason: string | null): ProtocolEvent {
		this._ensureIdentity();
		return {
			data: {
				id: this._id,
				object: "chat.completion.chunk",
				created: this._created,
				model: this._context.model,
				choices: [{ index: 0, delta: delta, finish_reason: finishReason }],
			},
		};
	}

	/** 构造只带用量的收尾帧（只发一次）。 */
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
					model: this._context.model,
					choices: [],
					usage: this._usage,
				},
			},
		];
	}

	/**
	 * 构造工具调用头帧。
	 * @param index - chat 的工具序号
	 * @param id - 调用 ID
	 * @param name - 工具名
	 */
	private _toolCallStartFrame(index: number, id: string, name: string): ProtocolEvent {
		this._emittedToolCall = true;
		return this._chunkFrame(
			{
				tool_calls: [{ index: index, id: id, type: "function", function: { name: name, arguments: "" } }],
			},
			null,
		);
	}

	/**
	 * 构造工具参数增量帧。
	 * @param index - chat 的工具序号
	 * @param delta - 参数 JSON 片段
	 */
	private _toolArgumentsFrame(index: number, delta: string): ProtocolEvent {
		return this._chunkFrame({ tool_calls: [{ index: index, function: { arguments: delta } }] }, null);
	}
}

/**
 * 创建 responses → chat 的流式翻译器。
 * @param context - 模型映射与收尾选项
 */
export const createStreamConverter: StreamTranslatorFactory = (context: TranslationContext) => new ChatStreamFromResponses(context);
