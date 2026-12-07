/**
 * 上游 gemini（streamGenerateContent 的 SSE）→ 入口 chat（chat.completion.chunk）的流式翻译。
 *
 * 两侧的结构差异与这里的取舍：
 *
 * 事件形态。Gemini 每个 chunk 是完整的 JSON（candidates[].content.parts[]），没有 event 名，
 * 一个 chunk 里可能同时出现正文、思考、函数调用和结束原因；chat 每个 chunk 只有一条 delta，
 * 所以一个上游事件可能被展开成多帧，顺序必须保持 parts 的原顺序。
 *
 * 文本与思考。Gemini 的增量文本直接翻译成 content delta；thought=true 的文本翻译成
 * reasoning_content delta。思考签名在 chat 里没有可放的位置，随事件丢弃，不塞进正文。
 *
 * 工具调用。chat 的工具调用是「先给 id 和函数名，再分片给参数」的增量协议，Gemini 则一次性
 * 给出完整 functionCall。因此每遇到一个 functionCall 就补一帧 arguments 为空的调用头
 * （带 index、id 与函数名），紧接一帧完整参数，让客户端按 chat 的增量形状装配。Gemini 的
 * 调用 ID 不稳定，上游没给时补随机 ID，不影响客户端回传。
 *
 * 用量。Gemini 会在多个 chunk 里带 usageMetadata，且后面的分片才补全；这里逐片取大值合并，
 * 结算时的用量不会因为中间片较小而回退。最终按 chat 的 usage 块单独发一帧（choices 为空），
 * 思考 token 计入 completion_tokens 并额外给出 reasoning_tokens。
 *
 * 结束原因。上游的 finishReason 与「这一片是否带函数调用」共同决定 finish_reason：STOP 且带
 * 函数调用要报 tool_calls。上游不发结束帧时，flush 补一帧 stop，并按 includeDone 决定是否
 * 追加 [DONE]，保证 chat 客户端一定能读到终止信号。
 */

import { arrayAt, asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";
import { embedThoughtSignature } from "../../shared/thoughtSignature";
import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";

/** 归一化后的结束原因；与 chat 的 finish_reason 一一对应。 */
type ChatFinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/** 归一化后的 token 用量。 */
interface ChatUsage {
	/** 输入 token */
	readonly inputTokens: number;
	/** 输出 token，含思考 */
	readonly outputTokens: number;
	/** 总 token */
	readonly totalTokens: number;
	/** 缓存命中 token */
	readonly cachedTokens?: number;
	/** 思考 token */
	readonly reasoningTokens?: number;
}

/**
 * 从 Gemini usageMetadata 归一化用量。
 * @param usage - usageMetadata 对象
 */
function usageOf(usage: Record<string, unknown> | undefined): ChatUsage {
	const inputTokens = numberAt(usage, "promptTokenCount") ?? 0;
	const reasoningTokens = numberAt(usage, "thoughtsTokenCount");
	const outputTokens = (numberAt(usage, "candidatesTokenCount") ?? 0) + (reasoningTokens ?? 0);
	const cachedTokens = numberAt(usage, "cachedContentTokenCount");
	return {
		inputTokens: inputTokens,
		outputTokens: outputTokens,
		totalTokens: numberAt(usage, "totalTokenCount") ?? inputTokens + outputTokens,
		...(cachedTokens === undefined ? {} : { cachedTokens: cachedTokens }),
		...(reasoningTokens === undefined ? {} : { reasoningTokens: reasoningTokens }),
	};
}

/**
 * 合并同一路流里先后到达的用量；Gemini 的分片只补不撤，因此逐字段取大值。
 * @param current - 已有用量
 * @param next - 新到用量
 */
function mergeUsage(current: ChatUsage | undefined, next: ChatUsage): ChatUsage {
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
		...(current.reasoningTokens === undefined && next.reasoningTokens === undefined
			? {}
			: { reasoningTokens: Math.max(current.reasoningTokens ?? 0, next.reasoningTokens ?? 0) }),
	};
}

/**
 * 把用量写成 chat 的 usage 字段。
 * @param usage - 归一化用量
 */
function chatUsage(usage: ChatUsage): Record<string, unknown> {
	return {
		prompt_tokens: usage.inputTokens,
		completion_tokens: usage.outputTokens,
		total_tokens: usage.totalTokens,
		...(usage.cachedTokens === undefined ? {} : { prompt_tokens_details: { cached_tokens: usage.cachedTokens } }),
		...(usage.reasoningTokens === undefined ? {} : { completion_tokens_details: { reasoning_tokens: usage.reasoningTokens } }),
	};
}

/**
 * 把 Gemini 的 finishReason 归一化为 chat 的结束原因。
 * @param reason - Gemini finishReason
 */
function finishFromGemini(reason: string | undefined): ChatFinishReason {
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
 * 判断一个 part 是否会被解析成媒体片段；媒体片段在 chat 流里没有可发送的形态。
 * @param part - Gemini part
 */
function isMediaPart(part: Record<string, unknown>): boolean {
	if (recordAt(part, "inlineData") !== undefined) {
		return true;
	}
	const fileData = recordAt(part, "fileData");
	return fileData !== undefined && stringAt(fileData, "fileUri") !== undefined;
}

/**
 * 单条上游流的 chat 翻译器；一个实例只服务一条流，负责记住开头帧与用量的发送状态。
 */
class ChatFromGeminiStream implements StreamTranslator {
	private readonly _model: string;
	private readonly _includeDone: boolean;
	private _id = "";
	private _created = 0;
	/** 标识是否已经补齐；补齐身份后不再补发开头帧，与旧编码器的语义保持一致。 */
	private _identityReady = false;
	/** 开头帧是否已经发出（或被身份补全顺手压制掉）。 */
	private _started = false;
	/** chat 侧是否已经发过结束帧；再来的结束信号不再重复发。 */
	private _finished = false;
	/** 已经 flush 过，之后的一切输入都忽略。 */
	private _terminal = false;
	private _usage: ChatUsage | undefined;
	private _usageEmitted = false;
	private _sawToolCall = false;
	/** 是否已经见过上游首个 chunk；只有它会带 responseId。 */
	private _geminiStarted = false;
	/** 上游是否已经给过结束信号，用来忽略重复的 finishReason。 */
	private _geminiFinished = false;
	private _toolIndex = 0;

	constructor(context: TranslationContext) {
		this._model = context.model;
		this._includeDone = context.includeDone !== false;
	}

	/**
	 * 翻译一条上游事件。
	 * @param event - 上游 SSE 事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (typeof event.data === "string" || this._terminal) {
			return [];
		}
		const payload = event.data;
		if (payload["error"] !== undefined) {
			return this._errorFrames(payload["error"]);
		}
		const frames: ProtocolEvent[] = [];
		if (!this._geminiStarted) {
			this._geminiStarted = true;
			this._id = stringAt(payload, "responseId") ?? generateId("gemini");
			this._created = Math.floor(Date.now() / 1000);
			frames.push(...this._startFrames());
		}
		const usage = recordAt(payload, "usageMetadata");
		if (usage !== undefined) {
			this._usage = mergeUsage(this._usage, usageOf(usage));
			if (this._finished) {
				frames.push(...this._usageFrames());
			}
		}
		const candidate = asRecordArray(payload["candidates"])[0];
		if (candidate !== undefined) {
			const content = recordAt(candidate, "content");
			let hasToolCall = false;
			for (const raw of arrayAt(content, "parts") ?? []) {
				const outcome = this._appendPart(asRecord(raw));
				hasToolCall = hasToolCall || outcome.isToolCall;
				frames.push(...outcome.frames);
			}
			const finishReason = stringAt(candidate, "finishReason");
			if (finishReason !== undefined && !this._geminiFinished) {
				this._geminiFinished = true;
				frames.push(...this._finishFrames(hasToolCall && finishReason === "STOP" ? "tool_calls" : finishFromGemini(finishReason)));
			}
		}
		const blockReason = stringAt(recordAt(payload, "promptFeedback"), "blockReason");
		if (blockReason !== undefined && !this._geminiFinished) {
			this._geminiFinished = true;
			frames.push(...this._finishFrames("content_filter"));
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
		const frames: ProtocolEvent[] = [];
		if (!this._finished) {
			frames.push(...this._startFrames());
			frames.push(this._chunk({}, "stop"));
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
	 * 翻译单个上游 part，返回产生的帧以及它是否是工具调用。
	 * @param part - Gemini part
	 */
	private _appendPart(part: Record<string, unknown> | undefined): { frames: ProtocolEvent[]; isToolCall: boolean } {
		if (part === undefined) {
			return { frames: [], isToolCall: false };
		}
		const text = stringAt(part, "text");
		if (text !== undefined) {
			if (booleanAt(part, "thought") === true) {
				const signature = stringAt(part, "thoughtSignature");
				// Gemini 允许只带签名、没有正文的思考片；chat 侧没有对应形态，跳过。
				if (text.length === 0 && signature === undefined) {
					return { frames: [], isToolCall: false };
				}
				return { frames: [...this._startFrames(), this._chunk({ reasoning_content: text }, null)], isToolCall: false };
			}
			if (text.length === 0) {
				return { frames: [], isToolCall: false };
			}
			return { frames: [...this._startFrames(), this._chunk({ content: text }, null)], isToolCall: false };
		}
		if (isMediaPart(part)) {
			return { frames: [], isToolCall: false };
		}
		const functionCall = recordAt(part, "functionCall");
		if (functionCall === undefined) {
			return { frames: [], isToolCall: false };
		}
		const name = stringAt(functionCall, "name") ?? "";
		if (name.length === 0) {
			return { frames: [], isToolCall: false };
		}
		const index = this._toolIndex;
		this._toolIndex += 1;
		this._sawToolCall = true;
		const frames: ProtocolEvent[] = [
			...this._startFrames(),
			this._chunk(
				{
					tool_calls: [
						{
							index: index,
							id: embedThoughtSignature(
								stringAt(functionCall, "id") ?? generateId("call"),
								stringAt(part, "thoughtSignature"),
							),
							type: "function",
							function: { name: name, arguments: "" },
						},
					],
				},
				null,
			),
		];
		const args = stringifyArguments(functionCall["args"]);
		if (args.length > 0) {
			frames.push(...this._startFrames(), this._chunk({ tool_calls: [{ index: index, function: { arguments: args } }] }, null));
		}
		return { frames: frames, isToolCall: true };
	}

	/**
	 * 翻译上游错误载荷。
	 * @param value - payload.error
	 */
	private _errorFrames(value: unknown): ProtocolEvent[] {
		const error = asRecord(value);
		this._finished = true;
		return [
			...this._startFrames(),
			{
				data: {
					error: {
						message: stringAt(error, "message") ?? "上游流式响应失败",
						type: stringAt(error, "status", "code") ?? "api_error",
					},
				},
			},
		];
	}

	/**
	 * 补齐响应标识；一旦补齐就视为开头帧已处理，不再补发角色帧。
	 */
	private _ensureIdentity(): void {
		if (this._identityReady) {
			return;
		}
		this._identityReady = true;
		this._started = true;
		if (this._id.length === 0) {
			this._id = generateId("chatcmpl");
		}
		if (this._created === 0) {
			this._created = Math.floor(Date.now() / 1000);
		}
	}

	/**
	 * 只发送一次的开头帧。
	 */
	private _startFrames(): ProtocolEvent[] {
		if (this._started) {
			return [];
		}
		this._started = true;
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
	 * 构造一帧 chat.chunk。
	 * @param delta - 增量字段
	 * @param finishReason - 结束原因；未结束时为 null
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
	 * 用过量的独立帧；chat 把它放在 choices 为空的 chunk 里。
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

	/**
	 * 结束帧：结束原因一帧，随后补用量帧。
	 * @param reason - 归一化结束原因
	 */
	private _finishFrames(reason: ChatFinishReason): ProtocolEvent[] {
		if (this._finished) {
			return [];
		}
		this._finished = true;
		const finishReason = this._sawToolCall && reason !== "length" && reason !== "content_filter" ? "tool_calls" : reason;
		return [...this._startFrames(), this._chunk({}, finishReason), ...this._usageFrames()];
	}
}

/**
 * 创建 gemini → chat 的流式翻译器。
 * @param context - 模型映射与终止帧选项
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => new ChatFromGeminiStream(context);
