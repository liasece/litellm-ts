import { performance } from "node:perf_hooks";
import { classifyStreamChunk, type StreamFrame } from "../core/stream/StreamSemantics";
import { round1, diff1 } from "./Timing";

/**
 * Messages 将签名也分类为推理事件；只有带思考正文的帧才能用于估算生成跨度。
 * @param frame - 统一事件语义
 * @param payload - 当前帧，不跨帧保存
 */
function isThinking(frame: StreamFrame | undefined, payload: unknown): boolean {
	if (frame?.kind !== "reasoning" || !frame.semanticOutput || !payload || typeof payload !== "object") {
		return false;
	}
	// Responses 会把已发过的思考正文再次附在 done 事件中，只计产生增量的帧。
	if (frame.eventType?.startsWith("response.")) {
		return frame.eventType.endsWith(".delta");
	}
	if (frame.eventType !== "content_block_delta" && frame.eventType !== "content_block_start") {
		return true;
	}
	const part = "delta" in payload ? payload.delta : "content_block" in payload ? payload.content_block : undefined;
	return part !== null && typeof part === "object" && "thinking" in part && typeof part.thinking === "string" && part.thinking.length > 0;
}

/**
 * 仅保留时间和计数。订阅桥在独立的 ReadableStream 中预读，上游读取与端点消费可能并行，
 * 因此两组数据只用于交叉核对。可相加的区间只有端点等待、处理和写出。
 */
export class MessagesStreamTiming {
	private _sourceFirst?: number;
	private _sourceAnswer?: number;
	private _sourceFirstThinking?: number;
	private _sourceLastThinking?: number;
	private _sourceThinkingFrames = 0;
	private _readMs?: number;
	private _first?: number;
	private _firstThinking?: number;
	private _lastThinking?: number;
	private _thinkingFrames = 0;
	private _buffered = 0;
	private _resume?: number;
	private _wait = 0;
	private _maxWait = 0;
	private _answer?: number;
	private _writing?: number;
	private _written?: number;

	/**
	 * @param _start - 请求到达时的单调时钟
	 * @param attempt - 本请求第几次尝试打开 Messages 流
	 */
	constructor(
		private readonly _start: number,
		readonly attempt: number,
	) {}

	/**
	 * 上游首事件到可见答案之间实际挂在 reader.read 上的时间，不含首事件前的建连和排队。
	 * @param durationMs - 单次读取等待（毫秒）
	 */
	readonly onRead = (durationMs: number): void => {
		if (this._sourceAnswer === undefined) {
			this._readMs = (this._readMs ?? 0) + (this._sourceFirst === undefined ? 0 : durationMs);
		}
	};

	/**
	 * 在协议转换前观察，区分上游已经给出答案与转换器尚未交付。
	 * @param payload - 已解析的上游事件，不保留正文
	 */
	source(payload: unknown): void {
		if (this._written !== undefined || this._sourceAnswer !== undefined || !payload || typeof payload !== "object") {
			return;
		}
		const now = performance.now();
		this._sourceFirst ??= now;
		const frame = classifyStreamChunk(payload);
		if (isThinking(frame, payload)) {
			this._sourceFirstThinking ??= now;
			this._sourceLastThinking = now;
			this._sourceThinkingFrames++;
		}
		// Responses 自身允许在工具声明后重试，但翻译到 Messages 时声明已生成 tool_use。
		// 此处仅标记该上游事件到达时刻，不改变两种协议各自的重播边界。
		const item = frame.eventType === "response.output_item.added" && "item" in payload ? payload.item : undefined;
		const toolDeclaration =
			typeof item === "object" &&
			item !== null &&
			"type" in item &&
			(item.type === "function_call" || item.type === "custom_tool_call");
		if (frame.visibleAnswer || toolDeclaration) {
			this._sourceAnswer = now;
		}
	}

	/**
	 * @param received - 迭代器交出当前帧的时刻，早于解析和日志累积
	 * @param frame - 复用端点的提交判定
	 * @param payload - 仅用于排除签名与空思考块
	 */
	frame(received: number, frame: StreamFrame | undefined, payload: Record<string, unknown> | undefined): void {
		this._first ??= received;
		if (this._resume !== undefined) {
			const wait = received - this._resume;
			this._wait += wait;
			this._maxWait = Math.max(this._maxWait, wait);
			this._resume = undefined;
		}
		if (frame?.visibleAnswer) {
			this._answer = received;
		}
		if (isThinking(frame, payload)) {
			this._firstThinking ??= received;
			this._lastThinking = received;
			this._thinkingFrames++;
		}
	}

	/** 帧已处理并暂存，即将等待下一帧。 */
	buffered(): void {
		this._buffered++;
		this._resume = performance.now();
	}

	/** 即将批量写出当前尝试的暂存帧与首个答案。 */
	writing(): void {
		this._writing = performance.now();
	}

	/** 已交给下游响应对象，未等待客户端接收。 */
	written(): void {
		this._written = performance.now();
	}

	/** 各时刻相对请求到达。无答案、未写出等缺口留空，不能记成零耗时。 */
	snapshot() {
		if (this._first === undefined) {
			return undefined;
		}
		const offset = (at: number | undefined) => diff1(at, this._start);
		return {
			attempt: this.attempt,
			source_first_ms: offset(this._sourceFirst),
			source_answer_ms: offset(this._sourceAnswer),
			source_first_thinking_ms: offset(this._sourceFirstThinking),
			source_last_thinking_ms: offset(this._sourceLastThinking),
			source_thinking_frames: this._sourceFirst === undefined ? undefined : this._sourceThinkingFrames,
			source_read_ms: this._sourceAnswer === undefined || this._readMs === undefined ? undefined : round1(this._readMs),
			first_frame_ms: offset(this._first),
			first_thinking_ms: offset(this._firstThinking),
			last_thinking_ms: offset(this._lastThinking),
			thinking_span_ms: diff1(this._lastThinking, this._firstThinking),
			thinking_frames: this._thinkingFrames,
			buffered_frames: this._buffered,
			answer_ms: offset(this._answer),
			wait_ms: this._answer === undefined ? undefined : round1(this._wait),
			max_wait_ms: this._answer === undefined ? undefined : round1(this._maxWait),
			handling_ms: this._writing === undefined ? undefined : round1(Math.max(0, this._writing - this._first - this._wait)),
			flush_ms: diff1(this._written, this._writing),
		};
	}
}
