import { ApiError } from "../core/api/ApiError";
import type { Deployment } from "../types/router";
import { resolveDeploymentProvider } from "./RouterSpendInfo";

const WINDOW = 2048;
const GRAM = 6;

function enabled(deployment: Deployment): boolean {
	return resolveDeploymentProvider(deployment) === "vllm" && /^(?:openai\/|vllm\/)?qwen4-35b-a3b$/.test(deployment.litellm_params.model);
}

// 短语会换序，连续相同的 token 串不一定出现。要求多段持续重复，给正常的列举和演算留出空间。
function diversity(text: string): number {
	const distinct = new Set<string>();
	const count = text.length - GRAM + 1;
	for (let i = 0; i < count; i++) {
		distinct.add(text.slice(i, i + GRAM));
		if (distinct.size >= count * 0.2) {
			break;
		}
	}
	return distinct.size / count;
}

class ReasoningWindow {
	private _pending = "";
	private _lowDiversity = 0;
	private _veryLowDiversity = 0;

	push(text: unknown): boolean {
		if (typeof text !== "string") {
			return false;
		}
		this._pending += text;
		while (this._pending.length >= WINDOW) {
			const ratio = diversity(this._pending.slice(0, WINDOW));
			// 工具调用前的长演算也会暂时出现约 15% 的多样性，只有极低时才提前中止。
			this._lowDiversity = ratio < 0.2 ? this._lowDiversity + 1 : 0;
			this._veryLowDiversity = ratio < 0.1 ? this._veryLowDiversity + 1 : 0;
			this._pending = this._pending.slice(WINDOW);
			if (this._veryLowDiversity >= 4 || this._lowDiversity >= 10) {
				return true;
			}
		}
		return false;
	}
}

function failure(): ApiError {
	return Object.assign(new ApiError(502, "repetition_detected: 上游模型持续重复思考", "repetition_detected"), { num_retries: 0 });
}

interface ReasoningContent {
	reasoning_content?: string;
	reasoning?: string;
}

interface ReasoningFrame {
	type?: string;
	delta?: string | { thinking?: string };
	choices?: { index?: number; delta?: ReasoningContent; message?: ReasoningContent }[];
	output?: { type?: string; content?: { text?: string }[] }[];
	content?: { type?: string; thinking?: string }[];
}

// 每个候选独立计数。只读增量，不重复统计 done 和 completed 帧中的全文。
function observe(frame: ReasoningFrame, windows: Map<number, ReasoningWindow>): boolean {
	const push = (index: number, text: unknown): boolean => {
		if (typeof text !== "string" || !text) {
			return false;
		}
		let window = windows.get(index);
		if (!window) {
			window = new ReasoningWindow();
			windows.set(index, window);
		}
		return window.push(text);
	};
	if (frame.type === "response.reasoning_text.delta") {
		return push(0, frame.delta);
	}
	if (frame.type === "content_block_delta" && typeof frame.delta === "object") {
		return push(0, frame.delta?.thinking);
	}
	return (
		Array.isArray(frame.choices) &&
		frame.choices.some(({ index, delta, message }) => {
			const part = delta ?? message;
			return push(index ?? 0, part?.reasoning_content || part?.reasoning);
		})
	);
}

/**
 * 先让协议解析器释放 reader，再取消本次上游连接。共享的客户端信号要留给后续候选。
 * @template T - 上游帧类型
 * @param stream - 已解码的上游流
 * @param response - 本次上游响应
 * @param deployment - 实际部署
 * @param decode - 需要还原成事件对象的帧
 */
export function guardReasoningStream<T>(
	stream: AsyncGenerator<T>,
	response: Response,
	deployment: Deployment,
	decode?: (chunk: T) => unknown,
): AsyncGenerator<T> {
	if (!enabled(deployment)) {
		return stream;
	}
	return (async function* () {
		const windows = new Map<number, ReasoningWindow>();
		let detected = false;
		for await (const chunk of stream) {
			const frame = decode ? decode(chunk) : chunk;
			if (frame && observe(frame as ReasoningFrame, windows)) {
				detected = true;
				break;
			}
			yield chunk;
		}
		if (detected) {
			await response.body?.cancel().catch(() => undefined);
			throw failure();
		}
	})();
}

/**
 * 非流式上游只能在完整结果到达后检查，避免把空转的思考作为成功答案交回客户端。
 * @param deployment - 实际部署
 * @param body - 上游 JSON
 * @throws {ApiError} 思考内容连续重复时拒绝本次结果。
 */
export function checkReasoningResponse(deployment: Deployment, body: unknown): void {
	if (!enabled(deployment) || !body || typeof body !== "object") {
		return;
	}
	const frame = body as ReasoningFrame;
	if (observe(frame, new Map())) {
		throw failure();
	}
	if (Array.isArray(frame.output)) {
		for (const item of frame.output) {
			if (item.type !== "reasoning" || !Array.isArray(item.content)) {
				continue;
			}
			const window = new ReasoningWindow();
			if (item.content.some((part) => window.push(part.text))) {
				throw failure();
			}
		}
	}
	if (
		Array.isArray(frame.content) &&
		frame.content.some((part) => part.type === "thinking" && new ReasoningWindow().push(part.thinking))
	) {
		throw failure();
	}
}
