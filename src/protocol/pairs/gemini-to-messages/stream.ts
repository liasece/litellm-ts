/**
 * Anthropic Messages SSE → Gemini SSE 流式转换。
 *
 * Messages 的流是一套有状态的事件机：message_start 开局，content_block_start/delta/stop
 * 描述每个内容块，message_delta 带结束原因和用量，message_stop 收尾。Gemini 的流只是
 * 一串无状态的候选分片，每片自带 candidates 与累计 usageMetadata。两者对上之后取舍如下。
 *
 * 消息结构：Messages 的文本与思考是增量 delta，Gemini 直接发 text part；Gemini 的分片
 * 里每个 part 一次成型，所以工具参数必须先在本地缓冲。
 *
 * 工具调用：Messages 的 tool_use 块先给 id/name，参数通过 input_json_delta 分片下发，
 * 只有 content_block_stop 才知道参数结束；Gemini 的 functionCall 必须一次给出完整的
 * args，因此这里按块序号缓冲参数，在块结束时解析成对象再发。参数不是合法 JSON 时发空
 * 对象，否则上游会拒帧。Gemini 的 functionCall 分片不带调用 ID，这是 Gemini 协议本身
 * 的表达能力限制。
 *
 * 思考：Messages 的 thinking_delta 变成 thought:true 的 text part；signature_delta 是
 * 单独的事件，Gemini 的流式分片没有签名位（签名只在完整响应里随 part 出现），只能丢弃。
 *
 * 用量：Messages 在 message_start 和 message_delta 分两次给用量，Gemini 要求每一片都带
 * 累计 usageMetadata，因此这里持续合并，并让已经发出的分片继续沿用累计值。
 *
 * 结束原因：Gemini 把结束原因放在最后一个分片的 finishReason 上；旧管线把终止帧延迟到
 * flush，以便收集可能紧随 message_delta 的用量分片，这里保持同样的时序。end_turn 与
 * tool_use 在 Gemini 都收敛成 STOP，max_tokens 是 MAX_TOKENS，安全拦截是 SAFETY。
 *
 * includeDone 只对 chat 入口生效：chat 流才用 [DONE] 收尾，Gemini 流没有这个约定，所以
 * 这里既不消费也不补 [DONE]。
 */

import { numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject } from "../../shared/json";
import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";

/** 转换过程中累计的用量；Gemini 没有缓存写入字段，因此不保留缓存写入计数。 */
interface UsageState {
	/** 输入 token，含缓存命中与写入。 */
	inputTokens: number;
	/** 输出 token。 */
	outputTokens: number;
	/** 总 token。 */
	totalTokens: number;
	/** 缓存命中 token；undefined 表示上游没给这个字段。 */
	cachedTokens?: number;
}

/** 一个工具调用的参数缓冲。 */
interface ToolBuffer {
	/** 工具名；input_json_delta 先于 content_block_start 出现时为空。 */
	name: string;
	/** 已累积的参数 JSON 片段。 */
	arguments: string;
	/** 是否已经发出 functionCall。 */
	closed: boolean;
}

/** 归一化后的结束原因；Gemini 编码只需要这四种。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/**
 * 从 Messages usage 归一化用量。
 * @param usage - usage 对象
 */
function usageFromAnthropic(usage: Record<string, unknown> | undefined): UsageState {
	const input = numberAt(usage, "input_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens") ?? 0;
	const cached = numberAt(usage, "cache_read_input_tokens");
	const created = numberAt(usage, "cache_creation_input_tokens");
	const promptTokens = input + (cached ?? 0) + (created ?? 0);
	return {
		inputTokens: promptTokens,
		outputTokens: output,
		totalTokens: promptTokens + output,
		...(cached === undefined ? {} : { cachedTokens: cached }),
	};
}

/**
 * 合并两次用量，字段取较大值；流式分片只增量给出新增部分。
 * @param current - 已累计用量
 * @param next - 新到用量
 */
function mergeUsage(current: UsageState | undefined, next: UsageState): UsageState {
	if (current === undefined) {
		return next;
	}
	const inputTokens = Math.max(current.inputTokens, next.inputTokens);
	const outputTokens = Math.max(current.outputTokens, next.outputTokens);
	return {
		inputTokens: inputTokens,
		outputTokens: outputTokens,
		totalTokens: Math.max(current.totalTokens, next.totalTokens, inputTokens + outputTokens),
		...(current.cachedTokens === undefined && next.cachedTokens === undefined
			? {}
			: { cachedTokens: Math.max(current.cachedTokens ?? 0, next.cachedTokens ?? 0) }),
	};
}

/**
 * 把累计用量转成 Gemini usageMetadata。
 * @param usage - 累计用量
 */
function geminiUsage(usage: UsageState): Record<string, unknown> {
	return {
		promptTokenCount: usage.inputTokens,
		candidatesTokenCount: Math.max(0, usage.outputTokens),
		totalTokenCount: usage.totalTokens,
		...(usage.cachedTokens === undefined ? {} : { cachedContentTokenCount: usage.cachedTokens }),
	};
}

/**
 * 把 Messages stop_reason 归一成结束原因。
 * @param reason - stop_reason
 */
function finishFromAnthropic(reason: string): FinishReason {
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
 * 把结束原因转成 Gemini finishReason。
 * @param reason - 结束原因
 */
function geminiFinishReason(reason: FinishReason): string {
	switch (reason) {
		case "length":
			return "MAX_TOKENS";
		case "content_filter":
			return "SAFETY";
		default:
			return "STOP";
	}
}

/** 把一条上游流翻译成 Gemini 分片；一条流对应一个实例。 */
class MessagesToGeminiStream implements StreamTranslator {
	private readonly _model: string;
	private _responseId = "";
	private _sawMessageStart = false;
	private _terminal = false;
	private _finished = false;
	private _usage: UsageState | undefined;
	private _finishReason: FinishReason | undefined;
	private _sawToolCall = false;
	private _toolCounter = 0;
	private readonly _toolIndexByBlock = new Map<number, number>();
	private readonly _blockKinds = new Map<number, "text" | "thinking" | "tool">();
	private readonly _buffers = new Map<number, ToolBuffer>();
	private readonly _toolOrder: number[] = [];

	/**
	 * @param context - 模型映射；对外模型名只取 context.model
	 */
	constructor(context: TranslationContext) {
		this._model = context.model;
	}

	/**
	 * 输入一条 Messages 事件，返回对应的 Gemini 分片。
	 * @param event - 上游事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (typeof event.data === "string" || this._terminal) {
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
			case "content_block_stop":
				return this._contentBlockStop(payload);
			case "message_delta":
				return this._messageDelta(payload);
			case "message_stop":
				return this._messageStop();
			case "ping":
				return [];
			case "error":
				return this._error(payload);
			default:
				return [];
		}
	}

	/** 上游结束后冲刷未闭合的工具调用与终止分片。 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		this._terminal = true;
		const frames = this._flushOpenTools();
		frames.push(this._chunk([], geminiFinishReason(this._finishReason ?? "stop")));
		return frames;
	}

	/**
	 * 处理 message_start：记下响应 ID 与初始用量；Gemini 没有对应的开局事件。
	 * @param payload - 事件载荷
	 */
	private _messageStart(payload: Record<string, unknown>): ProtocolEvent[] {
		if (this._sawMessageStart) {
			return [];
		}
		this._sawMessageStart = true;
		const message = recordAt(payload, "message");
		this._responseId = stringAt(message, "id") ?? generateId("msg");
		const usage = recordAt(message, "usage");
		if (usage !== undefined) {
			this._usage = mergeUsage(this._usage, usageFromAnthropic(usage));
		}
		return [];
	}

	/**
	 * 处理 content_block_start：文本与思考立即发分片，工具块先建参数缓冲。
	 * @param payload - 事件载荷
	 */
	private _contentBlockStart(payload: Record<string, unknown>): ProtocolEvent[] {
		const index = numberAt(payload, "index") ?? 0;
		const block = recordAt(payload, "content_block") ?? {};
		const blockType = stringAt(block, "type");
		if (blockType === "tool_use") {
			this._sawToolCall = true;
			const toolIndex = this._toolCounter++;
			this._toolIndexByBlock.set(index, toolIndex);
			this._blockKinds.set(index, "tool");
			const buffer: ToolBuffer = { name: stringAt(block, "name") ?? "", arguments: "", closed: false };
			this._buffers.set(toolIndex, buffer);
			this._toolOrder.push(toolIndex);
			const input = block["input"];
			if (input !== null && typeof input === "object") {
				const keys = Object.keys(input);
				if (keys.length > 0) {
					const serialized = JSON.stringify(input);
					if (serialized !== undefined) {
						buffer.arguments += serialized;
					}
				}
			}
			return [];
		}
		const startText = stringAt(block, "text");
		if (startText !== undefined && startText.length > 0) {
			this._blockKinds.set(index, "text");
			return [this._chunk([{ text: startText }], undefined)];
		}
		if (blockType === "thinking") {
			this._blockKinds.set(index, "thinking");
			const thinking = stringAt(block, "thinking");
			if (thinking !== undefined && thinking.length > 0) {
				return [this._chunk([{ text: thinking, thought: true }], undefined)];
			}
			return [];
		}
		this._blockKinds.set(index, "text");
		return [];
	}

	/**
	 * 处理 content_block_delta：正文与思考直接发分片，工具参数进缓冲，签名丢弃。
	 * @param payload - 事件载荷
	 */
	private _contentBlockDelta(payload: Record<string, unknown>): ProtocolEvent[] {
		const index = numberAt(payload, "index") ?? 0;
		const delta = recordAt(payload, "delta") ?? {};
		const deltaType = stringAt(delta, "type");
		if (deltaType === "text_delta") {
			const text = stringAt(delta, "text");
			return text !== undefined && text.length > 0 ? [this._chunk([{ text: text }], undefined)] : [];
		}
		if (deltaType === "thinking_delta") {
			const thinking = stringAt(delta, "thinking");
			return thinking !== undefined && thinking.length > 0 ? [this._chunk([{ text: thinking, thought: true }], undefined)] : [];
		}
		if (deltaType === "signature_delta") {
			// Gemini 的流式分片没有思考签名位置，只能丢。
			return [];
		}
		if (deltaType !== "input_json_delta") {
			return [];
		}
		let toolIndex = this._toolIndexByBlock.get(index);
		if (toolIndex === undefined) {
			// 上游跳过 content_block_start 时补一个只带参数的调用，参数照样能发出去。
			toolIndex = this._toolCounter++;
			this._toolIndexByBlock.set(index, toolIndex);
			this._blockKinds.set(index, "tool");
			this._buffers.set(toolIndex, { name: "", arguments: "", closed: false });
			this._toolOrder.push(toolIndex);
		}
		const partial = stringAt(delta, "partial_json");
		const buffer = this._buffers.get(toolIndex);
		if (buffer !== undefined && partial !== undefined && partial.length > 0) {
			buffer.arguments += partial;
		}
		return [];
	}

	/**
	 * 处理 content_block_stop：工具块结束时一次性发出聚合好的 functionCall。
	 * @param payload - 事件载荷
	 */
	private _contentBlockStop(payload: Record<string, unknown>): ProtocolEvent[] {
		const index = numberAt(payload, "index") ?? 0;
		const kind = this._blockKinds.get(index);
		const frames: ProtocolEvent[] = [];
		if (kind === "tool") {
			const toolIndex = this._toolIndexByBlock.get(index);
			if (toolIndex !== undefined) {
				frames.push(...this._flushTool(toolIndex));
			}
		}
		this._blockKinds.delete(index);
		return frames;
	}

	/**
	 * 处理 message_delta：累计用量并记住结束原因；终止分片延迟到 flush。
	 * @param payload - 事件载荷
	 */
	private _messageDelta(payload: Record<string, unknown>): ProtocolEvent[] {
		const usage = recordAt(payload, "usage");
		if (usage !== undefined) {
			this._usage = mergeUsage(this._usage, usageFromAnthropic(usage));
		}
		const stopReason = stringAt(recordAt(payload, "delta"), "stop_reason");
		if (stopReason === undefined || this._finished) {
			return [];
		}
		this._finished = true;
		const mapped = finishFromAnthropic(stopReason);
		this._finishReason = this._sawToolCall && mapped !== "length" && mapped !== "content_filter" ? "tool_calls" : mapped;
		return this._flushOpenTools();
	}

	/** 处理 message_stop：没有结束原因时按正常结束处理。 */
	private _messageStop(): ProtocolEvent[] {
		if (this._finished) {
			return [];
		}
		this._finished = true;
		this._finishReason = "stop";
		return this._flushOpenTools();
	}

	/**
	 * 处理上游错误事件；Gemini 用一帧 error 表示，之后不再产出。
	 * @param payload - 事件载荷
	 */
	private _error(payload: Record<string, unknown>): ProtocolEvent[] {
		// 上游错误一旦到达就终止整条流；即使之前已经收到结束原因也要把错误发出去，
		// 否则客户端会拿到一个正常收尾的流而不知道上游失败了。
		this._terminal = true;
		const error = recordAt(payload, "error");
		return [
			{
				data: {
					error: {
						code: 500,
						message: stringAt(error, "message") ?? "上游流式响应失败",
						status: stringAt(error, "type") ?? "api_error",
					},
				},
			},
		];
	}

	/**
	 * 发出一个已缓冲的工具调用。
	 * @param toolIndex - 逻辑工具序号
	 */
	private _flushTool(toolIndex: number): ProtocolEvent[] {
		const buffer = this._buffers.get(toolIndex);
		if (buffer === undefined || buffer.closed) {
			return [];
		}
		buffer.closed = true;
		return [this._chunk([{ functionCall: { name: buffer.name, args: parseArgumentsObject(buffer.arguments) } }], undefined)];
	}

	/** 按出现顺序发出所有还没发出的工具调用。 */
	private _flushOpenTools(): ProtocolEvent[] {
		const frames: ProtocolEvent[] = [];
		for (const toolIndex of this._toolOrder) {
			frames.push(...this._flushTool(toolIndex));
		}
		return frames;
	}

	/**
	 * 组一个 Gemini 候选分片；完成身份与用量的补全。
	 * @param parts - Gemini parts
	 * @param finishReason - 非终止分片传 undefined
	 */
	private _chunk(parts: Record<string, unknown>[], finishReason: string | undefined): ProtocolEvent {
		if (this._responseId.length === 0) {
			this._responseId = generateId("gemini");
		}
		return {
			data: {
				candidates: [
					{
						content: { role: "model", parts: parts },
						...(finishReason === undefined ? {} : { finishReason: finishReason }),
						index: 0,
					},
				],
				...(this._responseId.length === 0 ? {} : { responseId: this._responseId }),
				...(this._model.length === 0 ? {} : { modelVersion: this._model }),
				...(this._usage === undefined ? {} : { usageMetadata: geminiUsage(this._usage) }),
			},
		};
	}
}

/**
 * 创建 Messages → Gemini 流式转换器。
 * @param context - 模型映射
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => new MessagesToGeminiStream(context);
