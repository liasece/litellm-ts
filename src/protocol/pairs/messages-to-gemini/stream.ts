/**
 * gemini 上游 SSE → messages 入口 SSE 的流式翻译。
 *
 * 流式的错位比非流式更难掩盖，逐条事件对照后要守住这些约定：
 *
 * 1. 分帧：Gemini 每个分片是一次完整的 generateContent 结果，只有 candidates[0].content.parts，
 *    Messages 则要求先用 message_start 建立消息、再用 content_block_start/delta/stop 表达
 *    每个内容块、最后用 message_delta + message_stop 收尾。因此本模块自己维护「当前打开的
 *    块」与「下一个块序号」，上游每到一个片段就补齐它前面的 start 帧。
 * 2. 工具调用：Gemini 的函数调用是整块到达的（args 已经是对象），Messages 要求先
 *    content_block_start 建块，再用 input_json_delta 把参数字符串分片下发。这里把整块
 *    参数序列化后一次下发，客户端行为与逐片下发一致；上游每个分片里的多个函数调用按出现
 *    顺序各占一个块。
 * 3. 思考：Gemini 用 thought:true 的文本片段 + thoughtSignature 表达思考，Messages 用
 *    thinking 块 + signature_delta。签名分片即使正文为空也要下发，否则客户端补不出历史。
 * 4. 用量与结束：Gemini 的 usageMetadata 分散在若干分片里且只增不减，按字段取最大值累积；
 *    结束帧推迟到 flush，等最后一个用量分片到齐后再写 message_delta，否则会漏掉输出 token。
 *    上游的 STOP 同时表示正常结束与工具调用，只有该分片里确实带了函数调用才翻译成 tool_use。
 * 5. 收尾：入口是 messages 时不存在 [DONE]（那是 chat 的约定），所以 includeDone 在这里
 *    不生效；flush 只补 message_delta 与 message_stop。错误分片要转成 Messages 的 error
 *    事件并终止后续输出，避免客户端在错误之后继续等一个永远不会到的 message_stop。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";
import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";

/** 归一化后的结束原因；Messages 侧只区分这四种。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";

/** 归一化用量；字段含义与 Messages 的 usage 对齐。 */
interface Usage {
	/** 输入 token，已含缓存命中。 */
	inputTokens: number;
	/** 输出 token，已含思考 token。 */
	outputTokens: number;
	/** 总 token。 */
	totalTokens: number;
	/** 缓存命中 token。 */
	cachedTokens?: number;
	/** 缓存写入 token。 */
	cacheCreationTokens?: number;
	/** 思考 token。 */
	reasoningTokens?: number;
}

/**
 * 从 Gemini usageMetadata 归一化用量。
 * @param usage - usageMetadata 对象
 */
function usageFromGemini(usage: Record<string, unknown> | undefined): Usage {
	const input = numberAt(usage, "promptTokenCount") ?? 0;
	const thoughts = numberAt(usage, "thoughtsTokenCount");
	const output = (numberAt(usage, "candidatesTokenCount") ?? 0) + (thoughts ?? 0);
	const cachedTokens = numberAt(usage, "cachedContentTokenCount");
	const cacheCreationTokens = numberAt(usage, "cacheCreationTokenCount");
	return {
		inputTokens: input,
		outputTokens: output,
		totalTokens: numberAt(usage, "totalTokenCount") ?? input + output,
		...(cachedTokens === undefined ? {} : { cachedTokens: cachedTokens }),
		...(cacheCreationTokens === undefined ? {} : { cacheCreationTokens: cacheCreationTokens }),
		...(thoughts === undefined ? {} : { reasoningTokens: thoughts }),
	};
}

/**
 * 合并用量分片，每个字段取较大值。
 *
 * Gemini 的用量分片是累计值，但不同分片会补齐不同字段（例如首片只有 prompt，
 * 末片才带 candidates 与 thoughts），所以只能逐字段取最大值而不是整块覆盖。
 * @param current - 已累计用量
 * @param next - 新到用量
 */
function mergeUsage(current: Usage | undefined, next: Usage): Usage {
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
		...(current.cacheCreationTokens === undefined && next.cacheCreationTokens === undefined
			? {}
			: { cacheCreationTokens: Math.max(current.cacheCreationTokens ?? 0, next.cacheCreationTokens ?? 0) }),
		...(current.reasoningTokens === undefined && next.reasoningTokens === undefined
			? {}
			: { reasoningTokens: Math.max(current.reasoningTokens ?? 0, next.reasoningTokens ?? 0) }),
	};
}

/**
 * 把归一化用量翻译成 Messages 的 usage。
 * @param usage - 归一化用量
 */
function anthropicUsage(usage: Usage): Record<string, unknown> {
	const cached = usage.cachedTokens ?? 0;
	const created = usage.cacheCreationTokens ?? 0;
	return {
		input_tokens: Math.max(0, usage.inputTokens - cached - created),
		output_tokens: usage.outputTokens,
		...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		...(created > 0 ? { cache_creation_input_tokens: created } : {}),
	};
}

/**
 * Gemini finishReason 转归一化结束原因。
 * @param reason - finishReason
 */
function finishFromGemini(reason: string | undefined): FinishReason {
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
 * 归一化结束原因转 Messages 的 stop_reason。
 * @param reason - 归一化结束原因
 * @param hasToolCalls - 是否带工具调用
 */
function finishToAnthropic(reason: FinishReason, hasToolCalls: boolean): string {
	if (hasToolCalls && reason !== "length" && reason !== "content_filter") {
		return "tool_use";
	}
	switch (reason) {
		case "length":
			return "max_tokens";
		case "tool_calls":
			return "tool_use";
		case "content_filter":
			return "refusal";
		default:
			return "end_turn";
	}
}

/** 当前打开的文本/思考块；工具块不需要保持打开状态，参数一次下发完就关。 */
interface OpenBlock {
	/** Messages 侧的块序号。 */
	index: number;
	/** 块种类。 */
	type: "text" | "thinking";
}

/** 有状态的 gemini → messages 流式翻译器。 */
class MessagesStreamConverter implements StreamTranslator {
	private readonly _context: TranslationContext;
	private _id = "";
	private _started = false;
	private _terminal = false;
	private _finished = false;
	private _upstreamStarted = false;
	private _upstreamFinished = false;
	private _nextBlockIndex = 0;
	private _openBlock: OpenBlock | undefined;
	private _sawToolCall = false;
	private _usage: Usage | undefined;
	private _finishReason: FinishReason | undefined;

	/**
	 * @param context - 模型映射
	 */
	constructor(context: TranslationContext) {
		this._context = context;
	}

	/**
	 * 翻译一条 gemini SSE 事件。
	 * @param event - 上游事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const payload = event.data;
		if (typeof payload === "string") {
			return [];
		}
		if (payload["error"] !== undefined) {
			const error = recordAt(payload, "error");
			return this._errorFrames(stringAt(error, "status", "code") ?? "api_error", stringAt(error, "message") ?? "上游流式响应失败");
		}
		const frames: ProtocolEvent[] = [];
		if (!this._upstreamStarted) {
			this._upstreamStarted = true;
			this._id = stringAt(payload, "responseId") ?? generateId("gemini");
			frames.push(...this._messageStartFrames());
		}
		const usage = recordAt(payload, "usageMetadata");
		if (usage !== undefined) {
			// 用量只在收尾帧里体现，分片期间静默累积。
			this._usage = mergeUsage(this._usage, usageFromGemini(usage));
		}
		const candidate = asRecordArray(payload["candidates"])[0];
		if (candidate !== undefined) {
			const content = recordAt(candidate, "content");
			const rawParts = Array.isArray(content?.["parts"]) ? content["parts"] : [];
			let sawToolCall = false;
			for (const raw of rawParts) {
				const part = asRecord(raw);
				if (part === undefined) {
					continue;
				}
				const text = stringAt(part, "text");
				if (text !== undefined) {
					if (booleanAt(part, "thought") === true) {
						const signature = stringAt(part, "thoughtSignature");
						if (text.length > 0 || signature !== undefined) {
							// 正文为空但有签名时也要下发，否则客户端补不出思考历史。
							frames.push(...this._thinkingFrames(text));
							if (signature !== undefined) {
								frames.push(...this._signatureFrames(signature));
							}
						}
					} else if (text.length > 0) {
						frames.push(...this._textFrames(text));
					}
					continue;
				}
				// 媒体片段无法增量表达，客户端也没有对应的半截图片块，直接跳过。
				if (recordAt(part, "inlineData") !== undefined) {
					continue;
				}
				const fileData = recordAt(part, "fileData");
				if (fileData !== undefined && stringAt(fileData, "fileUri") !== undefined) {
					continue;
				}
				const functionCall = recordAt(part, "functionCall");
				if (functionCall !== undefined) {
					const name = stringAt(functionCall, "name") ?? "";
					if (name.length > 0) {
						sawToolCall = true;
						frames.push(
							...this._toolFrames(
								stringAt(functionCall, "id") ?? generateId("call"),
								name,
								stringifyArguments(functionCall["args"]),
							),
						);
					}
				}
			}
			const finishReason = stringAt(candidate, "finishReason");
			if (finishReason !== undefined && !this._upstreamFinished) {
				this._upstreamFinished = true;
				frames.push(...this._finishFrames(sawToolCall && finishReason === "STOP" ? "tool_calls" : finishFromGemini(finishReason)));
			}
		}
		const blockReason = stringAt(recordAt(payload, "promptFeedback"), "blockReason");
		if (blockReason !== undefined && !this._upstreamFinished) {
			this._upstreamFinished = true;
			frames.push(...this._finishFrames("content_filter"));
		}
		return frames;
	}

	/**
	 * 冲刷终止帧。
	 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const frames = [...this._messageStartFrames(), ...this._closeBlock()];
		frames.push(this._messageDelta());
		frames.push({ event: "message_stop", data: { type: "message_stop" } });
		this._terminal = true;
		return frames;
	}

	/**
	 * 首次输出前补 message_start。
	 *
	 * 此时用量分片还没到（上游把用量放在后面的分片），所以这里固定写零值，
	 * 真正的用量由收尾的 message_delta 补齐。
	 */
	private _messageStartFrames(): ProtocolEvent[] {
		if (this._started) {
			return [];
		}
		this._started = true;
		if (this._id.length === 0) {
			this._id = generateId("msg");
		}
		return [
			{
				event: "message_start",
				data: {
					type: "message_start",
					message: {
						id: this._id,
						type: "message",
						role: "assistant",
						model: this._context.model,
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: { input_tokens: 0, output_tokens: 0 },
					},
				},
			},
		];
	}

	/**
	 * 输出一段文本增量。
	 * @param text - 文本
	 */
	private _textFrames(text: string): ProtocolEvent[] {
		const frames = [...this._messageStartFrames(), ...this._ensureBlock("text")];
		const block = this._openBlock;
		if (block !== undefined) {
			frames.push({
				event: "content_block_delta",
				data: { type: "content_block_delta", index: block.index, delta: { type: "text_delta", text: text } },
			});
		}
		return frames;
	}

	/**
	 * 输出一段思考增量。
	 * @param text - 思考文本
	 */
	private _thinkingFrames(text: string): ProtocolEvent[] {
		const frames = [...this._messageStartFrames(), ...this._ensureBlock("thinking")];
		const block = this._openBlock;
		if (block !== undefined) {
			frames.push({
				event: "content_block_delta",
				data: { type: "content_block_delta", index: block.index, delta: { type: "thinking_delta", thinking: text } },
			});
		}
		return frames;
	}

	/**
	 * 输出思考签名增量。
	 * @param signature - 签名
	 */
	private _signatureFrames(signature: string): ProtocolEvent[] {
		const frames = [...this._messageStartFrames(), ...this._ensureBlock("thinking")];
		const block = this._openBlock;
		if (block !== undefined) {
			frames.push({
				event: "content_block_delta",
				data: { type: "content_block_delta", index: block.index, delta: { type: "signature_delta", signature: signature } },
			});
		}
		return frames;
	}

	/**
	 * 输出一个完整的工具调用块。
	 *
	 * Gemini 的函数调用是整块到达的，而 Messages 需要先建块再下发参数增量，
	 * 所以这里一次补齐 start、参数 delta、stop 三帧。
	 * @param id - 调用 ID
	 * @param name - 函数名
	 * @param args - 参数 JSON 文本
	 */
	private _toolFrames(id: string, name: string, args: string): ProtocolEvent[] {
		const frames = [...this._messageStartFrames(), ...this._closeBlock()];
		const blockIndex = this._nextBlockIndex++;
		this._sawToolCall = true;
		frames.push({
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: blockIndex,
				content_block: { type: "tool_use", id: id, name: name, input: {} },
			},
		});
		if (args.length > 0) {
			frames.push({
				event: "content_block_delta",
				data: { type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: args } },
			});
		}
		frames.push({ event: "content_block_stop", data: { type: "content_block_stop", index: blockIndex } });
		return frames;
	}

	/**
	 * 记录结束原因并关闭打开的块。
	 * @param reason - 归一化结束原因
	 */
	private _finishFrames(reason: FinishReason): ProtocolEvent[] {
		if (this._finished) {
			return [];
		}
		this._finished = true;
		this._finishReason = reason;
		return [...this._messageStartFrames(), ...this._closeBlock()];
	}

	/**
	 * 输出错误帧并终止后续输出。
	 * @param errorType - 上游错误类型
	 * @param message - 错误信息
	 */
	private _errorFrames(errorType: string, message: string): ProtocolEvent[] {
		if (this._finished) {
			return [];
		}
		this._finished = true;
		this._terminal = true;
		return [
			...this._messageStartFrames(),
			...this._closeBlock(),
			{ event: "error", data: { type: "error", error: { type: errorType, message: message } } },
		];
	}

	/**
	 * 确保当前打开的是指定种类的块。
	 * @param type - 目标块种类
	 */
	private _ensureBlock(type: "text" | "thinking"): ProtocolEvent[] {
		if (this._openBlock?.type === type) {
			return [];
		}
		const frames = this._closeBlock();
		const index = this._nextBlockIndex++;
		this._openBlock = { index: index, type: type };
		frames.push({
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: index,
				content_block: type === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
			},
		});
		return frames;
	}

	/**
	 * 关闭当前打开的块。
	 */
	private _closeBlock(): ProtocolEvent[] {
		const block = this._openBlock;
		if (block === undefined) {
			return [];
		}
		this._openBlock = undefined;
		return [{ event: "content_block_stop", data: { type: "content_block_stop", index: block.index } }];
	}

	/**
	 * 生成收尾的 message_delta。
	 */
	private _messageDelta(): ProtocolEvent {
		if (this._id.length === 0) {
			this._id = generateId("msg");
		}
		const reason = this._finishReason ?? (this._sawToolCall ? "tool_calls" : "stop");
		const usage = this._usage;
		return {
			event: "message_delta",
			data: {
				type: "message_delta",
				delta: { stop_reason: finishToAnthropic(reason, this._sawToolCall), stop_sequence: null },
				usage: usage === undefined ? { output_tokens: 0 } : anthropicUsage(usage),
			},
		};
	}
}

/**
 * 创建 gemini → messages 的流式翻译器。
 *
 * includeDone 只对 chat 入口有意义（chat 用 [DONE] 收尾），messages 入口永远不补，
 * 这里刻意不读它以保持与旧管线一致。
 * @param context - 模型映射
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => new MessagesStreamConverter(context);
