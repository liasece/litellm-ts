/**
 * responses → messages 的流式翻译。
 *
 * Responses 的 SSE 是「响应对象 + 输出项」的快照式事件流：response.created 给出
 * 响应外壳，response.output_item.added / .delta / .done 围绕输出项推进，最后用
 * response.completed / response.incomplete / response.failed 收尾。Messages 的 SSE
 * 是「一条消息 + 内容块」的事件流：message_start、content_block_start / delta / stop、
 * message_delta、message_stop。所以这里维护两组状态：上游输出项到工具序号的映射，
 * 以及下游当前打开的内容块。
 *
 * 结构上的取舍：正文增量直接落成 text_delta；reasoning 的文本增量落成 thinking_delta，
 * 但 Responses 流里没有独立的签名事件（encrypted_content 只出现在 done 项的完整对象
 * 里），所以下游不会出现 signature_delta；工具调用按 output_index 建立稳定的序号，
 * 即使上游只发 arguments delta 或只发 item done，也要先补一条 content_block_start，
 * 否则参数会落到没有打开的内容块上。上游对同一个工具既可能先发 added 再发 done，
 * 也可能只在 done 里给完整参数，两种都要去重，避免参数重复输出。
 *
 * 结束与用量：Messages 的终止帧要等用量到齐才能写，所以 finish 只关闭内容块，
 * message_delta 与 message_stop 延迟到 flush；response.incomplete 的 max_output_tokens
 * 映射成 max_tokens，content_filter 映射成 refusal；response.failed 与 error 事件转成
 * Messages 的 error 帧并立即终止整条流。Responses 的 input_tokens 含缓存命中，换算时
 * 要扣掉 cached 与 cache_creation，换算规则和非流式响应完全一致。
 *
 * `includeDone` 只对 chat 入口有意义（是否补 `[DONE]`），messages 入口从来不需要，
 * 所以这里不读它，flush 只补 message_stop。
 */

import { numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";

/** 归一化后的结束原因，只保留这一对协议用得到的几种。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

/** 内容块种类；决定 content_block_start 的块形状。 */
type ContentBlockKind = "text" | "thinking";

/** 流式累计的用量；字段含义与 Responses usage 一致，合并时逐项取较大值。 */
interface TokenTally {
	input: number;
	output: number;
	total: number;
	cached?: number;
	cacheCreation?: number;
	reasoning?: number;
}

/**
 * 把 Responses 的 usage 分片读成累计用量。
 * @param usage - Responses usage 对象
 */
function tallyOf(usage: Record<string, unknown>): TokenTally {
	const inputDetails = recordAt(usage, "input_tokens_details", "prompt_tokens_details");
	const outputDetails = recordAt(usage, "output_tokens_details", "completion_tokens_details");
	const input = numberAt(usage, "input_tokens", "prompt_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens", "completion_tokens") ?? 0;
	const cached = numberAt(inputDetails, "cached_tokens");
	const cacheCreation = numberAt(inputDetails, "cache_creation_tokens");
	const reasoning = numberAt(outputDetails, "reasoning_tokens");
	return {
		input: input,
		output: output,
		total: numberAt(usage, "total_tokens") ?? input + output,
		...(cached === undefined ? {} : { cached: cached }),
		...(cacheCreation === undefined ? {} : { cacheCreation: cacheCreation }),
		...(reasoning === undefined ? {} : { reasoning: reasoning }),
	};
}

/**
 * 合并两批用量，逐项取较大值。
 *
 * 上游可能分多次给出累计值（例如先给输入、收尾再给输出），取较大值可以容忍乱序与
 * 重复分片；同时把总数补到不小于输入加输出。
 * @param current - 已累计用量
 * @param next - 新到用量
 */
function mergeTally(current: TokenTally | undefined, next: TokenTally): TokenTally {
	if (current === undefined) {
		return next;
	}
	const input = Math.max(current.input, next.input);
	const output = Math.max(current.output, next.output);
	const cached = current.cached === undefined && next.cached === undefined ? undefined : Math.max(current.cached ?? 0, next.cached ?? 0);
	const cacheCreation =
		current.cacheCreation === undefined && next.cacheCreation === undefined
			? undefined
			: Math.max(current.cacheCreation ?? 0, next.cacheCreation ?? 0);
	const reasoning =
		current.reasoning === undefined && next.reasoning === undefined ? undefined : Math.max(current.reasoning ?? 0, next.reasoning ?? 0);
	return {
		input: input,
		output: output,
		total: Math.max(current.total, next.total, input + output),
		...(cached === undefined ? {} : { cached: cached }),
		...(cacheCreation === undefined ? {} : { cacheCreation: cacheCreation }),
		...(reasoning === undefined ? {} : { reasoning: reasoning }),
	};
}

/**
 * 把累计用量写成 Messages 的 usage。
 *
 * Responses 的输入 token 含缓存命中与缓存写入，Messages 的 input_tokens 只算未命中
 * 部分，所以先扣减再输出；两个缓存计数只在非零时出现。reasoning_tokens 不回写，
 * 因为 Messages 的用量结构里没有对应字段。
 * @param tally - 累计用量
 */
function messagesUsageOf(tally: TokenTally): Record<string, unknown> {
	const cached = tally.cached ?? 0;
	const created = tally.cacheCreation ?? 0;
	return {
		input_tokens: Math.max(0, tally.input - cached - created),
		output_tokens: tally.output,
		...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		...(created > 0 ? { cache_creation_input_tokens: created } : {}),
	};
}

/**
 * 把归一化结束原因写成 Messages 的 stop_reason。
 * @param reason - 归一化原因
 * @param hasToolCalls - 流里是否出现过工具调用
 */
function stopReasonOf(reason: FinishReason, hasToolCalls: boolean): string {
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

/**
 * 创建一条 responses 流对应的 messages 翻译器。
 * @param context - 模型映射；响应里的 model 用 context.model
 */
export const createStreamConverter: StreamTranslatorFactory = (context: TranslationContext): StreamTranslator => {
	/** 本翻译器的全部状态；每条上游流一个实例。 */
	class ResponsesToMessagesStream implements StreamTranslator {
		private readonly _context: TranslationContext;
		private _decoderStarted = false;
		private _decoderFinished = false;
		private _decoderSawToolCall = false;
		private _nextToolIndex = 0;
		private readonly _toolIndexByOutput = new Map<number, number>();
		private readonly _toolArguments = new Map<number, string>();
		private _messageId = "";
		private _messageStarted = false;
		private _terminal = false;
		private _nextBlockIndex = 0;
		private _openBlock: { index: number; kind: ContentBlockKind } | undefined;
		private readonly _blockByToolIndex = new Map<number, number>();
		private _usage: TokenTally | undefined;
		private _encoderSawToolCall = false;
		private _finishReason: FinishReason | undefined;

		constructor(translationContext: TranslationContext) {
			this._context = translationContext;
		}

		/**
		 * 解码一条上游事件并立刻编码成入口事件。
		 * @param event - 上游 SSE 事件
		 */
		push(event: ProtocolEvent): ProtocolEvent[] {
			if (typeof event.data === "string") {
				return [];
			}
			if (this._terminal) {
				return [];
			}
			const payload = event.data;
			const type = stringAt(payload, "type") ?? event.event ?? "";
			switch (type) {
				case "response.created": {
					return this._onCreated(recordAt(payload, "response"));
				}
				case "response.output_item.added": {
					return this._onItemAdded(payload);
				}
				case "response.output_text.delta": {
					const delta = stringAt(payload, "delta");
					return delta === undefined || delta.length === 0 ? [] : this._textFrames(delta);
				}
				case "response.reasoning_summary_text.delta":
				case "response.reasoning_text.delta": {
					const delta = stringAt(payload, "delta");
					return delta === undefined || delta.length === 0 ? [] : this._thinkingFrames(delta);
				}
				case "response.function_call_arguments.delta": {
					return this._onArgumentsDelta(payload);
				}
				case "response.output_item.done": {
					return this._onItemDone(payload);
				}
				case "response.completed":
				case "response.incomplete": {
					return this._onCompleted(payload, type === "response.incomplete");
				}
				case "response.failed": {
					const response = recordAt(payload, "response");
					const error = recordAt(response, "error") ?? recordAt(payload, "error");
					return this._errorFrames(
						stringAt(error, "code", "type") ?? "upstream_error",
						stringAt(error, "message") ?? "上游流式响应失败",
					);
				}
				case "error":
				case "response.error": {
					const error = recordAt(payload, "error") ?? payload;
					return this._errorFrames(
						stringAt(error, "code", "type") ?? "upstream_error",
						stringAt(error, "message") ?? "上游流式响应失败",
					);
				}
				default:
					return [];
			}
		}

		/**
		 * 冲刷终止帧：关闭打开的内容块，补 message_delta 与 message_stop。
		 */
		flush(): ProtocolEvent[] {
			if (this._terminal) {
				return [];
			}
			const frames = [...this._startFrames(), ...this._closeBlock()];
			const reason = this._finishReason ?? (this._encoderSawToolCall ? "tool_calls" : "stop");
			frames.push(this._messageDeltaFrame(reason));
			frames.push({ event: "message_stop", data: { type: "message_stop" } });
			this._terminal = true;
			return frames;
		}

		/**
		 * 处理 response.created；只在第一条上发 message_start。
		 * @param response - 事件里的 response 对象
		 */
		private _onCreated(response: Record<string, unknown> | undefined): ProtocolEvent[] {
			if (this._decoderStarted) {
				return [];
			}
			this._decoderStarted = true;
			this._messageId = stringAt(response, "id") ?? generateId("resp");
			return this._startFrames();
		}

		/**
		 * 处理 response.output_item.added 里的函数调用项。
		 * @param payload - 事件载荷
		 */
		private _onItemAdded(payload: Record<string, unknown>): ProtocolEvent[] {
			const item = recordAt(payload, "item");
			const itemType = stringAt(item, "type");
			if (itemType !== "function_call" && itemType !== "custom_tool_call") {
				return [];
			}
			const outputIndex = numberAt(payload, "output_index") ?? this._nextToolIndex;
			const toolIndex = this._nextToolIndex++;
			this._decoderSawToolCall = true;
			this._toolIndexByOutput.set(outputIndex, toolIndex);
			const initial = stringAt(item, "arguments") ?? stringAt(item, "input") ?? "";
			this._toolArguments.set(toolIndex, initial);
			const frames = this._toolStartFrames(
				toolIndex,
				stringAt(item, "call_id", "id") ?? generateId("call"),
				stringAt(item, "name") ?? "",
			);
			if (initial.length > 0) {
				frames.push(...this._toolDeltaFrames(toolIndex, initial));
			}
			return frames;
		}

		/**
		 * 处理参数增量；缺少前置 added 时先补一条工具块开始事件。
		 * @param payload - 事件载荷
		 */
		private _onArgumentsDelta(payload: Record<string, unknown>): ProtocolEvent[] {
			const outputIndex = numberAt(payload, "output_index") ?? 0;
			let toolIndex = this._toolIndexByOutput.get(outputIndex);
			const frames: ProtocolEvent[] = [];
			if (toolIndex === undefined) {
				toolIndex = this._nextToolIndex++;
				this._toolIndexByOutput.set(outputIndex, toolIndex);
				frames.push(...this._toolStartFrames(toolIndex, generateId("call"), ""));
			}
			const delta = stringAt(payload, "delta");
			if (delta !== undefined && delta.length > 0) {
				this._toolArguments.set(toolIndex, `${this._toolArguments.get(toolIndex) ?? ""}${delta}`);
				frames.push(...this._toolDeltaFrames(toolIndex, delta));
			}
			return frames;
		}

		/**
		 * 处理 response.output_item.done 里的函数调用项。
		 *
		 * 只发 done、不发 added 的兼容上游在这里补工具块；已经通过增量输出过的参数
		 * 不再重复，未输出过的完整参数补一次。
		 * @param payload - 事件载荷
		 */
		private _onItemDone(payload: Record<string, unknown>): ProtocolEvent[] {
			const item = recordAt(payload, "item");
			const itemType = stringAt(item, "type");
			if (itemType !== "function_call" && itemType !== "custom_tool_call") {
				return [];
			}
			const outputIndex = numberAt(payload, "output_index") ?? 0;
			let toolIndex = this._toolIndexByOutput.get(outputIndex);
			const full = stringAt(item, "arguments") ?? stringAt(item, "input");
			const frames: ProtocolEvent[] = [];
			if (toolIndex === undefined) {
				const name = stringAt(item, "name");
				if (name === undefined || name.length === 0) {
					return [];
				}
				toolIndex = this._nextToolIndex++;
				this._decoderSawToolCall = true;
				this._toolIndexByOutput.set(outputIndex, toolIndex);
				this._toolArguments.set(toolIndex, full ?? "");
				frames.push(...this._toolStartFrames(toolIndex, stringAt(item, "call_id", "id") ?? generateId("call"), name));
				if (full !== undefined && full.length > 0) {
					frames.push(...this._toolDeltaFrames(toolIndex, full));
				}
			} else {
				const seen = this._toolArguments.get(toolIndex) ?? "";
				if (seen.length === 0 && full !== undefined && full.length > 0) {
					frames.push(...this._toolDeltaFrames(toolIndex, full));
				}
			}
			frames.push(...this._toolStopFrames(toolIndex));
			this._toolIndexByOutput.delete(outputIndex);
			return frames;
		}

		/**
		 * 处理 response.completed / response.incomplete：合并收尾用量并记下结束原因。
		 * @param payload - 事件载荷
		 * @param incompleteByEvent - 事件名是否表示未完成
		 */
		private _onCompleted(payload: Record<string, unknown>, incompleteByEvent: boolean): ProtocolEvent[] {
			const response = recordAt(payload, "response") ?? payload;
			const usage = recordAt(response, "usage");
			if (usage !== undefined) {
				this._usage = mergeTally(this._usage, tallyOf(usage));
			}
			if (this._decoderFinished) {
				return [];
			}
			this._decoderFinished = true;
			const status = stringAt(response, "status");
			const incomplete = incompleteByEvent || status === "incomplete";
			const incompleteReason = stringAt(recordAt(response, "incomplete_details"), "reason");
			let reason: FinishReason = this._decoderSawToolCall ? "tool_calls" : "stop";
			if (incomplete) {
				reason = incompleteReason === "content_filter" ? "content_filter" : "length";
			}
			return this._finishFrames(reason);
		}

		/**
		 * 记录结束原因并关闭当前内容块；终止帧留到 flush。
		 * @param reason - 归一化原因
		 */
		private _finishFrames(reason: FinishReason): ProtocolEvent[] {
			if (this._finishReason !== undefined) {
				return [];
			}
			this._finishReason = reason;
			return [...this._startFrames(), ...this._closeBlock()];
		}

		/**
		 * 输出错误帧并终止整条流。
		 * @param errorType - 上游错误类型
		 * @param message - 错误信息
		 */
		private _errorFrames(errorType: string, message: string): ProtocolEvent[] {
			if (this._finishReason !== undefined) {
				return [];
			}
			this._terminal = true;
			return [
				...this._startFrames(),
				...this._closeBlock(),
				{ event: "error", data: { type: "error", error: { type: errorType, message: message } } },
			];
		}

		/**
		 * 正文增量帧。
		 * @param text - 增量文本
		 */
		private _textFrames(text: string): ProtocolEvent[] {
			const frames = [...this._startFrames(), ...this._ensureBlock("text")];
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
		 * 思考增量帧。
		 * @param text - 增量文本
		 */
		private _thinkingFrames(text: string): ProtocolEvent[] {
			const frames = [...this._startFrames(), ...this._ensureBlock("thinking")];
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
		 * 工具调用开始帧：先关闭打开的内容块，再开一个 tool_use 块。
		 * @param toolIndex - 逻辑工具序号
		 * @param id - 调用 ID
		 * @param name - 工具名
		 */
		private _toolStartFrames(toolIndex: number, id: string, name: string): ProtocolEvent[] {
			this._encoderSawToolCall = true;
			const frames = [...this._startFrames(), ...this._closeBlock()];
			const index = this._nextBlockIndex++;
			this._blockByToolIndex.set(toolIndex, index);
			frames.push({
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: index,
					content_block: { type: "tool_use", id: id, name: name, input: {} },
				},
			});
			return frames;
		}

		/**
		 * 工具参数增量帧；块还没打开时丢弃，避免参数落到错误的块上。
		 * @param toolIndex - 逻辑工具序号
		 * @param delta - 参数 JSON 片段
		 */
		private _toolDeltaFrames(toolIndex: number, delta: string): ProtocolEvent[] {
			const index = this._blockByToolIndex.get(toolIndex);
			if (index === undefined) {
				return [];
			}
			return [
				{
					event: "content_block_delta",
					data: { type: "content_block_delta", index: index, delta: { type: "input_json_delta", partial_json: delta } },
				},
			];
		}

		/**
		 * 工具块结束帧；重复结束会被忽略。
		 * @param toolIndex - 逻辑工具序号
		 */
		private _toolStopFrames(toolIndex: number): ProtocolEvent[] {
			const index = this._blockByToolIndex.get(toolIndex);
			if (index === undefined) {
				return [];
			}
			this._blockByToolIndex.delete(toolIndex);
			return [{ event: "content_block_stop", data: { type: "content_block_stop", index: index } }];
		}

		/**
		 * message_start 帧；只在第一次真正输出内容时发。
		 */
		private _startFrames(): ProtocolEvent[] {
			if (this._messageStarted) {
				return [];
			}
			this._messageStarted = true;
			if (this._messageId.length === 0) {
				this._messageId = generateId("msg");
			}
			const usage = this._usage;
			return [
				{
					event: "message_start",
					data: {
						type: "message_start",
						message: {
							id: this._messageId,
							type: "message",
							role: "assistant",
							model: this._context.model,
							content: [],
							stop_reason: null,
							stop_sequence: null,
							usage: usage === undefined ? { input_tokens: 0, output_tokens: 0 } : messagesUsageOf(usage),
						},
					},
				},
			];
		}

		/**
		 * 打开指定类型的内容块；同类型已打开时复用。
		 * @param kind - 内容块种类
		 */
		private _ensureBlock(kind: ContentBlockKind): ProtocolEvent[] {
			if (this._openBlock?.kind === kind) {
				return [];
			}
			const frames = this._closeBlock();
			const index = this._nextBlockIndex++;
			this._openBlock = { index: index, kind: kind };
			frames.push({
				event: "content_block_start",
				data: {
					type: "content_block_start",
					index: index,
					content_block: kind === "thinking" ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
				},
			});
			return frames;
		}

		/**
		 * 关闭当前打开的内容块。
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
		 * message_delta 帧，带 stop_reason 与最终用量。
		 * @param reason - 归一化原因
		 */
		private _messageDeltaFrame(reason: FinishReason): ProtocolEvent {
			const usage = this._usage;
			return {
				event: "message_delta",
				data: {
					type: "message_delta",
					delta: { stop_reason: stopReasonOf(reason, this._encoderSawToolCall), stop_sequence: null },
					usage: usage === undefined ? { output_tokens: 0 } : messagesUsageOf(usage),
				},
			};
		}
	}

	return new ResponsesToMessagesStream(context);
};
