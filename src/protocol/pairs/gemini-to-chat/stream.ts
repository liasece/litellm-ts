/**
 * OpenAI Chat → Gemini 的流式翻译。
 *
 * 两条流的节奏并不一样：chat 把正文、思考、工具调用都塞在 choices[].delta 的增量里，Gemini 则
 * 按 chunk 给出 candidates[].content.parts，工具调用必须是一个完整的 functionCall part 而不是
 * 参数碎片。所以这里对工具调用做缓冲：名字和参数先收着，等 chat 的 finish_reason 到达（或上游
 * 直接断流）时再一次性吐出 functionCall。
 *
 * 几个取舍：
 * - Gemini 的 functionCall 不带 ID，chat 的调用 ID 与 thoughtSignature 在 Gemini 流里没有落点，
 *   只能丢弃；签名能回到下一轮请求的前提是走非流式响应，或者客户端自己保留了 ID。
 * - Gemini 流没有 [DONE] 终止帧，结束由最后一个带 finishReason 的 chunk 表达，因此 includeDone
 *   对本方向没有意义；那个选项只在入口是 chat 时生效。
 * - Gemini 的 thought 分片是带 thought:true 的 text part，chat 的 reasoning_content 增量逐条转成
 *   这种 part；签名在流里没有字段可带，直接省略。
 * - usage 在 chat 里通常来自最后的独立 chunk，Gemini 则把 usageMetadata 挂到每个 chunk 上，所以
 *   这里记住最新一次用量，之后每个 chunk 都带上它。
 * - 上游报错时 chat 用 {"error":{...}} 帧，Gemini 用 {"error":{"code","message","status"}}；转换后
 *   立即进入终止状态，不再输出收尾 chunk。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";
import { asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject } from "../../shared/json";

/** 一个工具调用在缓冲期的状态；名字一旦见到就固定下来，后续改名不再影响输出。 */
interface ToolBuffer {
	/** 解码侧最新的工具名，可能还会被后续增量覆盖。 */
	name: string;
	/** 已经对外定下的工具名；缓冲开始后不再变化。 */
	emittedName: string;
	/** 累计的参数 JSON 片段。 */
	arguments: string;
	/** 是否已经见过工具名，即调用是否已经开始。 */
	started: boolean;
	/** 是否已经吐出 functionCall。 */
	closed: boolean;
}

/**
 * 把 chat 的 finish_reason 归成 Gemini 的 finishReason。
 * @param reason - chat 的 finish_reason
 */
function geminiFinishReasonOf(reason: string): string {
	switch (reason) {
		case "length":
			return "MAX_TOKENS";
		case "content_filter":
			return "SAFETY";
		default:
			// Gemini 没有「以工具调用结束」这个值，stop 与 tool_calls 都落成 STOP。
			return "STOP";
	}
}

/**
 * 把 chat 的 usage 翻成 Gemini 的 usageMetadata。
 * @param usage - chat 帧里的 usage 对象
 */
function geminiUsageOf(usage: Record<string, unknown>): Record<string, unknown> {
	const promptDetails = recordAt(usage, "prompt_tokens_details", "input_tokens_details");
	const completionDetails = recordAt(usage, "completion_tokens_details", "output_tokens_details");
	const input = numberAt(usage, "prompt_tokens", "input_tokens") ?? 0;
	const output = numberAt(usage, "completion_tokens", "output_tokens") ?? 0;
	const cached = numberAt(promptDetails, "cached_tokens") ?? numberAt(usage, "cache_read_input_tokens");
	const reasoningTokens = numberAt(completionDetails, "reasoning_tokens") ?? numberAt(usage, "reasoning_tokens");
	return {
		promptTokenCount: input,
		candidatesTokenCount: Math.max(0, output - (reasoningTokens ?? 0)),
		totalTokenCount: numberAt(usage, "total_tokens") ?? input + output,
		...(cached === undefined ? {} : { cachedContentTokenCount: cached }),
		...(reasoningTokens === undefined ? {} : { thoughtsTokenCount: reasoningTokens }),
	};
}

/**
 * 提取 chat delta 里可表达的思考文本。
 *
 * 优先取 reasoning_content/reasoning/thinking 里的字符串，没有再退到 reasoning_details 的拼接。
 * @param delta - chat 的 choices[].delta
 */
function reasoningTextOf(delta: Record<string, unknown>): string {
	const direct = stringAt(delta, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		return direct;
	}
	const joined = asRecordArray(delta["reasoning_details"])
		.map((item) => stringAt(item, "text", "content") ?? "")
		.filter((text) => text.length > 0)
		.join("");
	return joined;
}

/**
 * 提取 chat delta 的正文增量。
 *
 * content 既可能是字符串，也可能是内容块数组；数组里只有文本块能落成 Gemini 的 text part。
 * @param delta - chat 的 choices[].delta
 */
function textDeltasOf(delta: Record<string, unknown>): string[] {
	const content = delta["content"];
	if (typeof content === "string") {
		return content.length === 0 ? [] : [content];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	const texts: string[] = [];
	for (const item of content) {
		if (typeof item === "string") {
			if (item.length > 0) {
				texts.push(item);
			}
			continue;
		}
		const part = asRecord(item);
		if (part === undefined) {
			continue;
		}
		const type = stringAt(part, "type");
		if (type === "text" || type === "input_text" || type === "output_text") {
			const text = stringAt(part, "text");
			if (text !== undefined && text.length > 0) {
				texts.push(text);
			}
			continue;
		}
		if (
			type === "image_url" ||
			type === "image" ||
			type === "file" ||
			type === "refusal" ||
			type === "input_audio" ||
			type === "audio"
		) {
			// 这些块即便出现在正文增量里也不会变成 Gemini 的 text part。
			continue;
		}
		// 未知类型与省略 type 的块按 chat 的兜底规则取 text，和上游保持一致。
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	return texts;
}

/**
 * Chat → Gemini 的流式翻译器。
 */
class GeminiStreamTranslator implements StreamTranslator {
	private readonly _context: TranslationContext;

	private _responseId = "";

	private _model = "";

	/** 是否已经见过上游的第一条有效帧，用于取 responseId。 */
	private _started = false;

	/** 是否已经产出过结束原因，避免重复收尾。 */
	private _finished = false;

	/** 是否已经初始化过输出身份。 */
	private _encoderStarted = false;

	/** 上游报错后进入终止状态，后续事件一律丢弃。 */
	private _terminal = false;

	/** 最近一次见到的用量，转成 Gemini 形状。 */
	private _usage: Record<string, unknown> | undefined;

	/** 生成到一半的结束原因，等 flush 时补最后的 chunk。 */
	private _finishReason: string | undefined;

	private readonly _tools = new Map<number, ToolBuffer>();

	/** 工具调用的出现顺序，决定收尾时 functionCall 的先后。 */
	private readonly _toolOrder: number[] = [];

	/**
	 * @param context - 模型映射
	 */
	constructor(context: TranslationContext) {
		this._context = context;
	}

	/**
	 * 输入一条 chat SSE 事件，返回它对应的 Gemini 事件。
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
		if (payload["error"] !== undefined) {
			const error = asRecord(payload["error"]);
			this._terminal = true;
			return [
				{
					data: {
						error: {
							code: 500,
							message: stringAt(error, "message") ?? "上游流式响应失败",
							status: stringAt(error, "type", "code") ?? "upstream_error",
						},
					},
				},
			];
		}
		const frames: ProtocolEvent[] = [];
		if (!this._started) {
			this._started = true;
			this._model = this._context.model;
			this._responseId = stringAt(payload, "id") ?? generateId("chatcmpl");
		}
		const usage = recordAt(payload, "usage");
		if (usage !== undefined) {
			this._usage = geminiUsageOf(usage);
		}
		for (const choice of asRecordArray(payload["choices"])) {
			const delta = recordAt(choice, "delta") ?? {};
			for (const text of textDeltasOf(delta)) {
				frames.push(this._chunk([{ text: text }], undefined));
			}
			const reasoning = reasoningTextOf(delta);
			if (reasoning.length > 0) {
				frames.push(this._chunk([{ text: reasoning, thought: true }], undefined));
			}
			const refusal = stringAt(delta, "refusal");
			if (refusal !== undefined && refusal.length > 0) {
				frames.push(this._chunk([{ text: refusal }], undefined));
			}
			for (const rawCall of asRecordArray(delta["tool_calls"])) {
				this._toolDelta(rawCall);
			}
			const finish = stringAt(choice, "finish_reason");
			if (finish !== undefined && finish.length > 0 && !this._finished) {
				this._finished = true;
				// chat 用 finish_reason 表示本轮结束，此时把还没吐出的工具调用补完。
				this._closeTools(frames);
				this._finishReason = geminiFinishReasonOf(finish);
			}
		}
		return frames;
	}

	/**
	 * 上游结束后冲刷剩余事件。
	 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const frames: ProtocolEvent[] = [];
		this._ensureStarted();
		frames.push(...this._flushTools());
		frames.push(this._chunk([], this._finishReason ?? "STOP"));
		this._terminal = true;
		return frames;
	}

	/**
	 * 消费一条 chat 工具调用增量。
	 * @param rawCall - choices[].delta.tool_calls[] 元素
	 */
	private _toolDelta(rawCall: Record<string, unknown>): void {
		const index = numberAt(rawCall, "index") ?? 0;
		const existing = this._tools.get(index);
		const buffer: ToolBuffer = existing ?? {
			name: "",
			emittedName: "",
			arguments: "",
			started: false,
			closed: false,
		};
		const fn = recordAt(rawCall, "function");
		const name = stringAt(fn, "name");
		if (name !== undefined && name.length > 0) {
			buffer.name = name;
		}
		const args = stringAt(fn, "arguments");
		if (args !== undefined && args.length > 0) {
			buffer.arguments += args;
		}
		if (!buffer.started && buffer.name.length > 0) {
			// 名字出现才算调用开始；此后参数一路累积，等 finish 时一次性输出。
			buffer.started = true;
			buffer.emittedName = buffer.name;
			this._toolOrder.push(index);
		}
		this._tools.set(index, buffer);
	}

	/**
	 * 在结束原因到达时补完所有工具调用。
	 * @param frames - 已生成的出口事件
	 */
	private _closeTools(frames: ProtocolEvent[]): void {
		const ordered = [...this._tools.entries()].sort(([left], [right]) => left - right);
		for (const [index, buffer] of ordered) {
			if (buffer.closed) {
				continue;
			}
			if (!buffer.started) {
				buffer.started = true;
				buffer.emittedName = buffer.name;
				this._toolOrder.push(index);
			}
			buffer.closed = true;
			frames.push(this._toolCallChunk(buffer));
		}
	}

	/**
	 * 冲刷上游断流时还没结束的工具调用。
	 */
	private _flushTools(): ProtocolEvent[] {
		const frames: ProtocolEvent[] = [];
		for (const index of this._toolOrder) {
			const buffer = this._tools.get(index);
			if (buffer === undefined || buffer.closed) {
				continue;
			}
			buffer.closed = true;
			frames.push(this._toolCallChunk(buffer));
		}
		return frames;
	}

	/**
	 * 构造一条只带一个 functionCall 的 chunk。
	 * @param buffer - 工具调用缓冲
	 */
	private _toolCallChunk(buffer: ToolBuffer): ProtocolEvent {
		return this._chunk([{ functionCall: { name: buffer.emittedName, args: parseArgumentsObject(buffer.arguments) } }], undefined);
	}

	/**
	 * 补齐输出身份。
	 */
	private _ensureStarted(): void {
		if (this._encoderStarted) {
			return;
		}
		this._encoderStarted = true;
		if (this._model.length === 0) {
			this._model = this._context.model;
		}
		if (this._responseId.length === 0) {
			this._responseId = generateId("gemini");
		}
	}

	/**
	 * 构造一条 Gemini SSE 事件。
	 * @param parts - candidates[0].content.parts
	 * @param finishReason - Gemini finishReason；只有终止帧才带
	 */
	private _chunk(parts: Record<string, unknown>[], finishReason: string | undefined): ProtocolEvent {
		this._ensureStarted();
		return {
			data: {
				candidates: [
					{
						content: { role: "model", parts: parts },
						...(finishReason === undefined ? {} : { finishReason: finishReason }),
						index: 0,
					},
				],
				responseId: this._responseId,
				modelVersion: this._model,
				...(this._usage === undefined ? {} : { usageMetadata: this._usage }),
			},
		};
	}
}

/**
 * 创建 chat → Gemini 的流式翻译器。
 * @param context - 模型映射
 */
export const createStreamConverter: StreamTranslatorFactory = (context: TranslationContext): StreamTranslator =>
	new GeminiStreamTranslator(context);
