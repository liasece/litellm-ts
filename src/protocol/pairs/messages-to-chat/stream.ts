/**
 * chat → messages 流式直转。
 *
 * chat 的 SSE 是「一个 chunk 里若干 delta」，messages 是「带事件名和索引的块生命周期」。
 * 两者对不齐的地方集中在三处，这里都按既有行为处理：
 *
 * 一、正文和思考都要先开块再发增量。chat 的 `delta.content` 是纯文本增量，可以直接映射到
 * text 块的 `text_delta`；思考则是 `reasoning_content`，对应 thinking 块的 `thinking_delta`。
 * 两种块不能交错打开，所以维护一个当前打开的块，类型变了就先发 `content_block_stop`。
 * chat 的 `refusal` 增量没有对应块类型，只能当成正文送出。
 *
 * 二、工具调用在 chat 里是「按 index 累积的散片」：名字可能后到，参数可能先到，ID 末尾还可能
 * 带着 Gemini 的 thoughtSignature。messages 要求先有 `content_block_start` 声明 tool_use，
 * 再逐段发 `input_json_delta`，最后 `content_block_stop`；所以这里要按 index 缓冲名字到达前
 * 的参数，并在名字到达时一次性补发，结束帧之前还要把没收到 finish_reason 的调用补开。
 *
 * 三、用量与结束原因要等到收尾才定。chat 的 usage 分片通常跟在正文后面，messages 的
 * `message_delta` 只出现一次，因此终止帧推迟到 flush 时按最后一次用量和结束原因发出；
 * chat 的 `tool_calls` 映射到 `tool_use`，`length` 映射到 `max_tokens`。
 *
 * `includeDone` 只对入口是 chat 的流有意义（补 `[DONE]`），这一对入口是 messages，终止帧就是
 * `message_stop`，所以即使传了 includeDone 也不额外补 `[DONE]`，保持与旧管线一致。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory } from "../../types";
import { arrayAt, asRecord, asRecordArray, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { splitThoughtSignature } from "../../shared/thoughtSignature";

/** chat 工具调用分片的累积状态；一个 index 对应一个逻辑调用。 */
interface ChatToolState {
	/** 调用 ID（已剥掉签名后缀）。 */
	id: string;
	/** 工具名。 */
	name: string;
	/** 名字到达前先攒下的参数片段。 */
	buffered: string;
	/** 是否已经发出 tool_use 块。 */
	started: boolean;
}

/** 归一化后的用量；messages 只关心输入、输出与两个缓存口径。 */
interface StreamUsage {
	/** 输入 token，包含缓存命中与写入。 */
	input: number;
	/** 输出 token。 */
	output: number;
	/** 缓存命中 token。 */
	cached?: number;
	/** 缓存写入 token。 */
	created?: number;
}

/** 已打开的正文块；工具块用索引映射单独记账。 */
interface OpenBlock {
	/** messages 的块索引。 */
	index: number;
	/** 块类型。 */
	type: "text" | "thinking";
}

/**
 * 从 chat 内容数组里取出文本增量；图片、文件与音频增量在这一对协议里没有落点。
 * @param content - chat 内容数组
 */
function chatArrayTexts(content: readonly unknown[]): string[] {
	const texts: string[] = [];
	for (const element of content) {
		if (typeof element === "string") {
			if (element.length > 0) {
				texts.push(element);
			}
			continue;
		}
		const part = asRecord(element);
		if (part === undefined) {
			continue;
		}
		const type = stringAt(part, "type");
		if (
			type === "refusal" ||
			type === "input_audio" ||
			type === "audio" ||
			type === "image_url" ||
			type === "image" ||
			type === "file"
		) {
			continue;
		}
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	return texts;
}

/**
 * 读取思考增量：chat 有 reasoning_content 与 reasoning_details 两种写法。
 * @param delta - chat 增量内容
 */
function reasoningText(delta: Record<string, unknown>): string {
	const direct = stringAt(delta, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		return direct;
	}
	const details = arrayAt(delta, "reasoning_details");
	if (details === undefined) {
		return "";
	}
	const texts: string[] = [];
	for (const item of details) {
		const text = stringAt(asRecord(item), "text", "content");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	return texts.join("");
}

/**
 * chat usage → 归一化用量。
 * @param usage - chat 用量
 */
function usageFromChat(usage: Record<string, unknown>): StreamUsage {
	const prompt = recordAt(usage, "prompt_tokens_details", "input_tokens_details");
	const cached = numberAt(prompt, "cached_tokens") ?? numberAt(usage, "cache_read_input_tokens");
	const created = numberAt(prompt, "cache_creation_tokens", "cache_write_tokens") ?? numberAt(usage, "cache_creation_input_tokens");
	return {
		input: numberAt(usage, "prompt_tokens", "input_tokens") ?? 0,
		output: numberAt(usage, "completion_tokens", "output_tokens") ?? 0,
		...(cached === undefined ? {} : { cached: cached }),
		...(created === undefined ? {} : { created: created }),
	};
}

/**
 * 合并两次用量；流式分片可能重复上报，取较大值。
 * @param current - 已有用量
 * @param next - 新到的用量
 */
function mergeUsage(current: StreamUsage | undefined, next: StreamUsage): StreamUsage {
	if (current === undefined) {
		return next;
	}
	return {
		input: Math.max(current.input, next.input),
		output: Math.max(current.output, next.output),
		...(current.cached === undefined && next.cached === undefined ? {} : { cached: Math.max(current.cached ?? 0, next.cached ?? 0) }),
		...(current.created === undefined && next.created === undefined
			? {}
			: { created: Math.max(current.created ?? 0, next.created ?? 0) }),
	};
}

/**
 * 归一化用量 → Anthropic usage；输入要扣掉缓存命中与写入。
 * @param usage - chat 用量
 */
function anthropicUsage(usage: StreamUsage): Record<string, unknown> {
	const cached = usage.cached ?? 0;
	const created = usage.created ?? 0;
	return {
		input_tokens: Math.max(0, usage.input - cached - created),
		output_tokens: usage.output,
		...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		...(created > 0 ? { cache_creation_input_tokens: created } : {}),
	};
}

/**
 * 归一化结束原因 → Anthropic stop_reason。
 * @param reason - 结束原因
 * @param hasToolCalls - 是否出现工具调用
 */
function finishToAnthropic(reason: string, hasToolCalls: boolean): string {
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
 * chat finish_reason → 归一化结束原因。
 * @param reason - 结束原因
 */
function finishReasonOf(reason: string): string {
	switch (reason) {
		case "length":
			return "length";
		case "tool_calls":
		case "function_call":
			return "tool_calls";
		case "content_filter":
			return "content_filter";
		default:
			return "stop";
	}
}

/**
 * 一条 chat 流对应的 messages 流翻译器。
 *
 * 解码侧与编码侧的状态放在同一个实例里：chat 的分片语义（按 index 累积的参数、迟到的名字）
 * 必须和 messages 的块开合（块索引、当前块类型）一起判断，拆成两个对象反而要在两边同步状态。
 */
class ChatToMessagesStream implements StreamTranslator {
	private readonly _model: string;
	private readonly _tools = new Map<number, ChatToolState>();
	private readonly _toolBlockByIndex = new Map<number, number>();
	private _decoderStarted = false;
	private _decoderFinished = false;
	private _id = "";
	private _started = false;
	private _finished = false;
	private _terminal = false;
	private _nextBlockIndex = 0;
	private _openBlock: OpenBlock | undefined;
	private _usage: StreamUsage | undefined;
	private _sawToolCall = false;
	private _finishReason: string | undefined;

	constructor(model: string) {
		this._model = model;
	}

	/**
	 * 翻译一条 chat SSE 事件。
	 * @param event - chat 事件
	 */
	push(event: ProtocolEvent): ProtocolEvent[] {
		if (typeof event.data === "string") {
			return [];
		}
		const payload = event.data;
		const frames: ProtocolEvent[] = [];
		if (payload["error"] !== undefined) {
			this._error(payload["error"], frames);
			return frames;
		}
		if (!this._decoderStarted) {
			this._decoderStarted = true;
			this._start(stringAt(payload, "id") ?? generateId("chatcmpl"), frames);
		}
		const usage = recordAt(payload, "usage");
		if (usage !== undefined) {
			this._mergeUsage(usageFromChat(usage));
		}
		for (const choice of asRecordArray(payload["choices"])) {
			const delta = recordAt(choice, "delta") ?? {};
			const content = delta["content"];
			if (typeof content === "string") {
				if (content.length > 0) {
					this._text(content, frames);
				}
			} else if (Array.isArray(content)) {
				for (const text of chatArrayTexts(content)) {
					this._text(text, frames);
				}
			}
			const reasoning = reasoningText(delta);
			if (reasoning.length > 0) {
				this._thinking(reasoning, frames);
			}
			const refusal = stringAt(delta, "refusal");
			if (refusal !== undefined && refusal.length > 0) {
				this._text(refusal, frames);
			}
			for (const rawCall of asRecordArray(delta["tool_calls"])) {
				this._toolDelta(rawCall, frames);
			}
			const finish = stringAt(choice, "finish_reason");
			if (finish !== undefined && finish.length > 0 && !this._decoderFinished) {
				this._closeTools(frames);
				this._decoderFinished = true;
				this._finish(finishReasonOf(finish), frames);
			}
		}
		return frames;
	}

	/** 上游结束后补齐终止帧。 */
	flush(): ProtocolEvent[] {
		if (this._terminal) {
			return [];
		}
		const frames = [...this._startFrames(), ...this._closeBlock()];
		const reason = this._finishReason ?? (this._sawToolCall ? "tool_calls" : "stop");
		frames.push(this._messageDelta(reason));
		frames.push({ event: "message_stop", data: { type: "message_stop" } });
		this._finished = true;
		this._terminal = true;
		return frames;
	}

	/** 输出 message_start 帧；整个流只发一次。 */
	private _startFrames(): ProtocolEvent[] {
		if (this._started) {
			return [];
		}
		this._started = true;
		if (this._id.length === 0) {
			this._id = generateId("msg");
		}
		const usage = this._usage;
		return [
			{
				event: "message_start",
				data: {
					type: "message_start",
					message: {
						id: this._id,
						type: "message",
						role: "assistant",
						model: this._model,
						content: [],
						stop_reason: null,
						stop_sequence: null,
						usage: usage === undefined ? { input_tokens: 0, output_tokens: 0 } : anthropicUsage(usage),
					},
				},
			},
		];
	}

	/**
	 * 打开指定类型的正文块，类型变化时先关旧块。
	 * @param type - 块类型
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

	/** 关闭当前正文块。 */
	private _closeBlock(): ProtocolEvent[] {
		const block = this._openBlock;
		if (block === undefined) {
			return [];
		}
		this._openBlock = undefined;
		return [{ event: "content_block_stop", data: { type: "content_block_stop", index: block.index } }];
	}

	/**
	 * 写入文本增量。
	 * @param text - 文本片段
	 * @param frames - 待追加的输出事件
	 */
	private _text(text: string, frames: ProtocolEvent[]): void {
		if (this._terminal) {
			return;
		}
		frames.push(...this._startFrames(), ...this._ensureBlock("text"));
		const block = this._openBlock;
		if (block !== undefined) {
			frames.push({
				event: "content_block_delta",
				data: { type: "content_block_delta", index: block.index, delta: { type: "text_delta", text: text } },
			});
		}
	}

	/**
	 * 写入思考增量。
	 * @param text - 文本片段
	 * @param frames - 待追加的输出事件
	 */
	private _thinking(text: string, frames: ProtocolEvent[]): void {
		if (this._terminal) {
			return;
		}
		frames.push(...this._startFrames(), ...this._ensureBlock("thinking"));
		const block = this._openBlock;
		if (block !== undefined) {
			frames.push({
				event: "content_block_delta",
				data: { type: "content_block_delta", index: block.index, delta: { type: "thinking_delta", thinking: text } },
			});
		}
	}

	/**
	 * 声明一个工具调用块。
	 * @param index - chat 侧工具调用索引
	 * @param id - 调用 ID
	 * @param name - 工具名
	 * @param frames - 待追加的输出事件
	 */
	private _toolStart(index: number, id: string, name: string, frames: ProtocolEvent[]): void {
		if (this._terminal) {
			return;
		}
		this._sawToolCall = true;
		frames.push(...this._startFrames(), ...this._closeBlock());
		const blockIndex = this._nextBlockIndex++;
		this._toolBlockByIndex.set(index, blockIndex);
		frames.push({
			event: "content_block_start",
			data: {
				type: "content_block_start",
				index: blockIndex,
				content_block: { type: "tool_use", id: id, name: name, input: {} },
			},
		});
	}

	/**
	 * 写入工具参数增量。
	 * @param index - chat 侧工具调用索引
	 * @param delta - chat 增量内容
	 * @param frames - 待追加的输出事件
	 */
	private _toolArguments(index: number, delta: string, frames: ProtocolEvent[]): void {
		if (this._terminal) {
			return;
		}
		const blockIndex = this._toolBlockByIndex.get(index);
		if (blockIndex === undefined) {
			return;
		}
		frames.push({
			event: "content_block_delta",
			data: { type: "content_block_delta", index: blockIndex, delta: { type: "input_json_delta", partial_json: delta } },
		});
	}

	/**
	 * 关闭一个工具调用块。
	 * @param index - chat 侧工具调用索引
	 * @param frames - 待追加的输出事件
	 */
	private _toolStop(index: number, frames: ProtocolEvent[]): void {
		if (this._terminal) {
			return;
		}
		const blockIndex = this._toolBlockByIndex.get(index);
		if (blockIndex === undefined) {
			return;
		}
		this._toolBlockByIndex.delete(index);
		frames.push({ event: "content_block_stop", data: { type: "content_block_stop", index: blockIndex } });
	}

	/**
	 * 处理 chat 工具调用增量；名字到达时才发块，之前的参数先攒着。
	 * @param rawCall - chat 工具调用分片
	 * @param frames - 待追加的输出事件
	 */
	private _toolDelta(rawCall: Record<string, unknown>, frames: ProtocolEvent[]): void {
		const index = numberAt(rawCall, "index") ?? 0;
		const fn = recordAt(rawCall, "function");
		const state = this._tools.get(index) ?? { id: "", name: "", buffered: "", started: false };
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
				this._toolArguments(index, args, frames);
			} else {
				state.buffered += args;
			}
		}
		if (!state.started && state.name.length > 0) {
			state.started = true;
			this._toolStart(index, state.id.length > 0 ? state.id : generateId("call"), state.name, frames);
			if (state.buffered.length > 0) {
				this._toolArguments(index, state.buffered, frames);
				state.buffered = "";
			}
		}
		this._tools.set(index, state);
	}

	/**
	 * 结束前把还没声明过的调用补上，并关闭全部工具块。
	 * @param frames - 待追加的输出事件
	 */
	private _closeTools(frames: ProtocolEvent[]): void {
		for (const [index, state] of [...this._tools.entries()].sort(([left], [right]) => left - right)) {
			if (!state.started) {
				state.started = true;
				this._toolStart(index, state.id.length > 0 ? state.id : generateId("call"), state.name, frames);
				if (state.buffered.length > 0) {
					this._toolArguments(index, state.buffered, frames);
					state.buffered = "";
				}
			}
			this._toolStop(index, frames);
		}
	}

	/**
	 * 记录流开始；模型名固定用入口模型名，客户端只认识自己请求的那个。
	 * @param id - 调用 ID
	 * @param frames - 待追加的输出事件
	 */
	private _start(id: string, frames: ProtocolEvent[]): void {
		if (this._terminal) {
			return;
		}
		this._id = id;
		frames.push(...this._startFrames());
	}

	/**
	 * 合并用量分片。
	 * @param usage - chat 用量
	 */
	private _mergeUsage(usage: StreamUsage): void {
		if (this._terminal) {
			return;
		}
		this._usage = mergeUsage(this._usage, usage);
	}

	/**
	 * 记录结束原因；终止帧留到 flush 再发，等待可能紧随其后的用量分片。
	 * @param reason - 结束原因
	 * @param frames - 待追加的输出事件
	 */
	private _finish(reason: string, frames: ProtocolEvent[]): void {
		if (this._terminal || this._finished) {
			return;
		}
		this._finished = true;
		this._finishReason = reason;
		frames.push(...this._startFrames(), ...this._closeBlock());
	}

	/**
	 * 把上游错误转成 messages 的错误事件，并结束这条流。
	 * @param error - 上游错误载荷
	 * @param frames - 待追加的输出事件
	 */
	private _error(error: unknown, frames: ProtocolEvent[]): void {
		if (this._terminal || this._finished) {
			return;
		}
		this._finished = true;
		this._terminal = true;
		const record = asRecord(error);
		frames.push(...this._startFrames(), ...this._closeBlock(), {
			event: "error",
			data: {
				type: "error",
				error: {
					type: stringAt(record, "type", "code") ?? "upstream_error",
					message: stringAt(record, "message") ?? "上游流式响应失败",
				},
			},
		});
	}

	/**
	 * 组装唯一的 message_delta 帧。
	 * @param reason - 结束原因
	 */
	private _messageDelta(reason: string): ProtocolEvent {
		if (this._id.length === 0) {
			this._id = generateId("msg");
		}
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
 * 创建 chat → messages 的流式翻译器。
 * @param context - 模型映射上下文
 */
export const createStreamConverter: StreamTranslatorFactory = (context) => new ChatToMessagesStream(context.model);
