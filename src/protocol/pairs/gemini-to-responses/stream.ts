/**
 * Responses SSE 事件 → Gemini SSE 事件。
 *
 * Responses 的流是「输出项生命周期」事件：output_item.added/done 划定一个 message、
 * reasoning 或 function_call 项，正文与参数增量各自成帧。Gemini 的流则是无状态的
 * candidates 增量块：每一帧都可能同时带文本、思考或 functionCall。两者的状态无法一一对应，
 * 所以这里维护一份两侧合起来的状态，把 Responses 的项生命周期压成 Gemini 增量帧。
 *
 * 取舍说明：
 * - 工具调用在 Gemini 侧没有 arguments 增量，必须等 Responses 的 output_item.done 才能拼出
 *   参数对象；因此工具参数先缓冲，到 done（或上游结束时）才吐一帧 functionCall。
 * - 文本与思考增量逐帧转发；Responses 流里没有独立的思考签名事件，Gemini 的
 *   thoughtSignature 因此不会出现，避免客户端回放时拿到无效签名。
 * - Responses 的 response.completed/incomplete 只确定结束原因，终止帧留到 flush 才发，
 *   这是为了等可能紧随其后的 usage 分片；上游报错则立即写一帧 error 并终止后续输出。
 * - Gemini 入口没有 [DONE] 收尾帧（那是 chat 的约定），所以 includeDone 在这里不产生作用。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory } from "../../types";
import { numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject } from "../../shared/json";

/** 一份在途的工具参数缓冲。 */
interface ToolBuffer {
	/** 工具名。 */
	name: string;
	/** 已累计的参数 JSON。 */
	arguments: string;
	/** 是否已经写出 functionCall 帧。 */
	closed: boolean;
}

/**
 * 把 Responses usage 写成 Gemini usageMetadata。
 * @param usage - usage 字段
 */
function usageMetadataOf(usage: Record<string, unknown>): Record<string, unknown> {
	const inputDetails = recordAt(usage, "input_tokens_details", "prompt_tokens_details");
	const outputDetails = recordAt(usage, "output_tokens_details", "completion_tokens_details");
	const inputTokens = numberAt(usage, "input_tokens", "prompt_tokens") ?? 0;
	const outputTokens = numberAt(usage, "output_tokens", "completion_tokens") ?? 0;
	const cachedTokens = numberAt(inputDetails, "cached_tokens");
	const reasoningTokens = numberAt(outputDetails, "reasoning_tokens");
	return {
		promptTokenCount: inputTokens,
		candidatesTokenCount: Math.max(0, outputTokens - (reasoningTokens ?? 0)),
		totalTokenCount: numberAt(usage, "total_tokens") ?? inputTokens + outputTokens,
		...(cachedTokens === undefined ? {} : { cachedContentTokenCount: cachedTokens }),
		...(reasoningTokens === undefined ? {} : { thoughtsTokenCount: reasoningTokens }),
	};
}

/**
 * 把归一到内部语义的结束原因写成 Gemini finishReason。
 * @param reason - 结束原因
 */
function finishReasonOf(reason: string): string {
	switch (reason) {
		case "length":
			return "MAX_TOKENS";
		case "content_filter":
			return "SAFETY";
		case "error":
			return "OTHER";
		default:
			return "STOP";
	}
}

/**
 * 有状态的 Responses → Gemini 流式翻译器。
 */
class GeminiStreamConverter implements StreamTranslator {
	private readonly _model: string;

	/** 解码侧：是否已经处理过 response.created。 */
	private _sawResponseCreated = false;

	/** 解码侧：是否已经确定结束原因。 */
	private _sawFinish = false;

	/** 解码侧：本次流里是否出现过工具调用。 */
	private _sawToolCall = false;

	/** 解码侧：工具序号分配。 */
	private _nextToolIndex = 0;

	/** 解码侧：Responses 的 output_index 到工具序号的映射。 */
	private readonly _toolIndexByOutput = new Map<number, number>();

	/** 解码侧：每个工具已经收到的参数字符串，用于判断 done 事件是否需要补发参数。 */
	private readonly _toolArguments = new Map<number, string>();

	/** 编码侧：是否已经初始化响应标识。 */
	private _started = false;

	/** 编码侧：是否已经写出终止帧。 */
	private _terminal = false;

	/** 编码侧：对外响应 ID。 */
	private _responseId = "";

	/** 编码侧：最近一次拿到的用量。 */
	private _usage: Record<string, unknown> | undefined;

	/** 编码侧：尚未写出 functionCall 帧的工具缓冲。 */
	private readonly _toolBuffers = new Map<number, ToolBuffer>();

	/** 编码侧：工具缓冲的写出顺序。 */
	private readonly _toolOrder: number[] = [];

	/** 编码侧：已确定的结束原因。 */
	private _finishReason: string | undefined;

	/**
	 * 创建一个翻译器。
	 * @param model - 客户端请求的模型名
	 */
	constructor(model: string) {
		this._model = model;
	}

	/**
	 * 输入一条 Responses 事件，返回若干 Gemini 事件。
	 * @param event - 上游事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		if (typeof event.data === "string") {
			return [];
		}
		const payload = event.data;
		const type = stringAt(payload, "type") ?? event.event ?? "";
		switch (type) {
			case "response.created": {
				return this._startResponse(payload);
			}
			case "response.output_item.added": {
				return this._addToolCall(payload);
			}
			case "response.output_text.delta": {
				const delta = stringAt(payload, "delta");
				if (delta === undefined || delta.length === 0) {
					return [];
				}
				this._ensureStarted();
				return [this._chunk([{ text: delta }], undefined)];
			}
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta": {
				const delta = stringAt(payload, "delta");
				if (delta === undefined || delta.length === 0) {
					return [];
				}
				this._ensureStarted();
				return [this._chunk([{ text: delta, thought: true }], undefined)];
			}
			case "response.function_call_arguments.delta": {
				return this._appendToolArguments(payload);
			}
			case "response.output_item.done": {
				return this._closeToolCall(payload);
			}
			case "response.completed":
			case "response.incomplete": {
				return this._complete(payload, type === "response.incomplete");
			}
			case "response.failed": {
				const response = recordAt(payload, "response");
				const error = recordAt(response, "error") ?? recordAt(payload, "error");
				return this._fail(error);
			}
			case "error":
			case "response.error": {
				return this._fail(recordAt(payload, "error") ?? payload);
			}
			default: {
				return [];
			}
		}
	}

	/**
	 * 上游结束后冲刷终止帧。
	 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		this._ensureStarted();
		const frames: ProtocolEvent[] = [];
		frames.push(...this._flushToolBuffers());
		frames.push(this._chunk([], finishReasonOf(this._finishReason ?? "stop")));
		this._terminal = true;
		return frames;
	}

	/**
	 * 补齐响应标识；Gemini 的每个增量帧都要带 responseId。
	 */
	private _ensureStarted(): void {
		if (this._started) {
			return;
		}
		this._started = true;
		if (this._responseId.length === 0) {
			// 没有 response.created 的兼容上游：用 gemini 前缀生成对外 ID，和响应体解码一致。
			this._responseId = generateId("gemini");
		}
	}

	/**
	 * 处理 response.created。
	 * @param payload - 事件载荷
	 */
	private _startResponse(payload: Record<string, unknown>): ProtocolEvent[] {
		if (this._sawResponseCreated) {
			return [];
		}
		this._sawResponseCreated = true;
		const response = recordAt(payload, "response");
		this._started = true;
		this._responseId = stringAt(response, "id") ?? generateId("resp");
		return [];
	}

	/**
	 * 处理 output_item.added 里的工具项。
	 * @param payload - 事件载荷
	 */
	private _addToolCall(payload: Record<string, unknown>): ProtocolEvent[] {
		const item = recordAt(payload, "item");
		const itemType = stringAt(item, "type");
		if (itemType !== "function_call" && itemType !== "custom_tool_call") {
			return [];
		}
		const outputIndex = numberAt(payload, "output_index") ?? this._nextToolIndex;
		const toolIndex = this._nextToolIndex++;
		this._sawToolCall = true;
		this._toolIndexByOutput.set(outputIndex, toolIndex);
		const initial = stringAt(item, "arguments") ?? stringAt(item, "input") ?? "";
		this._toolArguments.set(toolIndex, initial);
		this._openToolBuffer(toolIndex, stringAt(item, "name") ?? "");
		if (initial.length > 0) {
			this._appendBufferedArguments(toolIndex, initial);
		}
		return [];
	}

	/**
	 * 处理 function_call_arguments 增量。
	 * @param payload - 事件载荷
	 */
	private _appendToolArguments(payload: Record<string, unknown>): ProtocolEvent[] {
		const outputIndex = numberAt(payload, "output_index") ?? 0;
		let toolIndex = this._toolIndexByOutput.get(outputIndex);
		if (toolIndex === undefined) {
			// 没有 added 帧的兼容上游：先补一个空名工具项，参数到位后照样能写出调用。
			toolIndex = this._nextToolIndex++;
			this._toolIndexByOutput.set(outputIndex, toolIndex);
			this._openToolBuffer(toolIndex, "");
		}
		const delta = stringAt(payload, "delta");
		if (delta === undefined || delta.length === 0) {
			return [];
		}
		this._toolArguments.set(toolIndex, `${this._toolArguments.get(toolIndex) ?? ""}${delta}`);
		this._appendBufferedArguments(toolIndex, delta);
		return [];
	}

	/**
	 * 处理 output_item.done 里的工具项。
	 * @param payload - 事件载荷
	 */
	private _closeToolCall(payload: Record<string, unknown>): ProtocolEvent[] {
		const item = recordAt(payload, "item");
		const itemType = stringAt(item, "type");
		if (itemType !== "function_call" && itemType !== "custom_tool_call") {
			return [];
		}
		const outputIndex = numberAt(payload, "output_index") ?? 0;
		let toolIndex = this._toolIndexByOutput.get(outputIndex);
		const full = stringAt(item, "arguments") ?? stringAt(item, "input");
		if (toolIndex === undefined) {
			// 少数兼容上游只发 done、不发 added；不能把整个工具调用丢掉。
			const name = stringAt(item, "name");
			if (name === undefined || name.length === 0) {
				return [];
			}
			toolIndex = this._nextToolIndex++;
			this._sawToolCall = true;
			this._toolIndexByOutput.set(outputIndex, toolIndex);
			this._toolArguments.set(toolIndex, full ?? "");
			this._openToolBuffer(toolIndex, name);
			if (full !== undefined && full.length > 0) {
				this._appendBufferedArguments(toolIndex, full);
			}
		} else {
			const seen = this._toolArguments.get(toolIndex) ?? "";
			if (seen.length === 0 && full !== undefined && full.length > 0) {
				this._appendBufferedArguments(toolIndex, full);
			}
		}
		this._toolIndexByOutput.delete(outputIndex);
		return this._closeToolBuffer(toolIndex);
	}

	/**
	 * 处理 response.completed / response.incomplete。
	 * @param payload - 事件载荷
	 * @param incompleteEvent - 是否为 incomplete 事件
	 */
	private _complete(payload: Record<string, unknown>, incompleteEvent: boolean): ProtocolEvent[] {
		const response = recordAt(payload, "response") ?? payload;
		const usage = recordAt(response, "usage");
		if (usage !== undefined) {
			this._usage = usageMetadataOf(usage);
		}
		if (this._sawFinish) {
			return [];
		}
		this._sawFinish = true;
		const status = stringAt(response, "status");
		const incomplete = incompleteEvent || status === "incomplete";
		const incompleteReason = stringAt(recordAt(response, "incomplete_details"), "reason");
		let reason = this._sawToolCall ? "tool_calls" : "stop";
		if (incomplete) {
			reason = incompleteReason === "content_filter" ? "content_filter" : "length";
		}
		this._finishReason = reason;
		// 结束原因先记下，终止帧留到 flush，等可能紧随其后的 usage 分片。
		this._ensureStarted();
		return this._flushToolBuffers();
	}

	/**
	 * 处理上游错误事件。
	 * @param error - 错误对象
	 */
	private _fail(error: Record<string, unknown> | undefined): ProtocolEvent[] {
		this._ensureStarted();
		this._terminal = true;
		return [
			{
				data: {
					error: {
						code: 500,
						message: stringAt(error, "message") ?? "上游流式响应失败",
						status: stringAt(error, "code", "type") ?? "upstream_error",
					},
				},
			},
		];
	}

	/**
	 * 分配一个工具缓冲。
	 * @param index - 工具序号
	 * @param name - 工具名
	 */
	private _openToolBuffer(index: number, name: string): void {
		this._ensureStarted();
		this._toolBuffers.set(index, { name: name, arguments: "", closed: false });
		this._toolOrder.push(index);
	}

	/**
	 * 把参数片段追加到工具缓冲。
	 * @param index - 工具序号
	 * @param delta - 参数片段
	 */
	private _appendBufferedArguments(index: number, delta: string): void {
		const buffer = this._toolBuffers.get(index);
		if (buffer !== undefined) {
			buffer.arguments += delta;
		}
	}

	/**
	 * 写出一个工具的 functionCall 帧。
	 * @param index - 工具序号
	 */
	private _closeToolBuffer(index: number): ProtocolEvent[] {
		const buffer = this._toolBuffers.get(index);
		if (buffer === undefined || buffer.closed) {
			return [];
		}
		buffer.closed = true;
		return [this._chunk([{ functionCall: { name: buffer.name, args: parseArgumentsObject(buffer.arguments) } }], undefined)];
	}

	/**
	 * 写出所有尚未关闭的工具缓冲。
	 */
	private _flushToolBuffers(): ProtocolEvent[] {
		const frames: ProtocolEvent[] = [];
		for (const index of this._toolOrder) {
			frames.push(...this._closeToolBuffer(index));
		}
		return frames;
	}

	/**
	 * 组装一帧 Gemini candidates 增量。
	 * @param parts - 本帧的 parts
	 * @param finishReason - 结束原因；undefined 表示中间帧
	 */
	private _chunk(parts: Record<string, unknown>[], finishReason: string | undefined): ProtocolEvent {
		const data: Record<string, unknown> = {
			candidates: [
				{
					content: { role: "model", parts: parts },
					...(finishReason === undefined ? {} : { finishReason: finishReason }),
					index: 0,
				},
			],
		};
		if (this._responseId.length > 0) {
			data["responseId"] = this._responseId;
		}
		if (this._model.length > 0) {
			data["modelVersion"] = this._model;
		}
		if (this._usage !== undefined) {
			data["usageMetadata"] = this._usage;
		}
		return { data: data };
	}
}

/**
 * 创建 Responses → Gemini 的流式翻译器。
 * @param context - 模型映射与收尾选项
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => {
	return new GeminiStreamConverter(context.model);
};
