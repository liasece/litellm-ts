/**
 * Router 流式响应包装器
 *
 * 从 Router 拆出，专门处理：
 * - provider 不支持 streamResponse 时的一次性回退
 * - 真正的 SSE 流式 TTFT 测量与异常透出
 *
 * 这块逻辑独立于 Router 路由策略与重试链，单独抽出便于测试与降低 Router.ts 行数。
 */

import { ApiError } from "../core/api/ApiError";
import { classifyStreamChunk, RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE } from "../core/stream/StreamSemantics";
import type { ProviderConfig, ProviderResponseProtocol } from "../types/provider";
import { noteUpstreamFirstChunk } from "../observability/RequestTrace";
import { createStreamTranslator } from "../protocol/translate";

/** 包装后的 stream 结果 */
export interface StreamWithTtft {
	/** SSE chunk 异步迭代器 */
	stream: AsyncGenerator<unknown>;
	/** 降级 body（仅当 provider 不支持 streamResponse 时给出，否则 undefined） */
	body: unknown;
	/** TTFT (ms)：第一个 chunk yield 时刻 - fetchStart；未消费时退回总耗时 */
	ttft: number;
}

/**
 * 构建带 TTFT 测量的流式响应。
 *
 * 设计要点：
 * 1. provider.streamResponse 不存在 → 一次性 `response.text()` 单 yield 兜底，
 *    TTFT 取总耗时。
 * 2. provider.streamResponse 存在 → wrap 异步迭代器，在第一个 chunk 时刻
 *    记录 firstChunkAt；TTFT = firstChunkAt - fetchStart。
 * 3. 迭代异常直接交给 Router 处理，保留订阅桥识别出的状态码；不要伪造上游错误帧。
 * @param response - fetch Response
 * @param fetchStart - fetch 调用开始时间（ms epoch）
 * @param provider - ProviderConfig（提供 streamResponse 时走真流路径）
 * @param responseProtocol - 上游响应协议；Responses 使用语义 SSE 解析
 */
export function buildStreamWithTtft(
	response: Response,
	fetchStart: number,
	provider: ProviderConfig,
	responseProtocol: ProviderResponseProtocol = "chat_completions",
): StreamWithTtft {
	if (responseProtocol === "responses") {
		return wrapStreamWithTtft(streamResponsesSse(response), fetchStart);
	}
	if (!provider.streamResponse) {
		// provider 不支持流式 — 回退到一次性 response.text() 并通过 generator yield 一次
		const stream = (async function* () {
			const text = await response.text();
			yield text;
		})();
		return { stream: stream, body: "", ttft: Date.now() - fetchStart };
	}

	return wrapStreamWithTtft(provider.streamResponse(response), fetchStart);
}

function wrapStreamWithTtft(inner: AsyncGenerator<unknown>, fetchStart: number): StreamWithTtft {
	let firstChunkAt: number | null = null;
	const wrapped = (async function* () {
		for await (const chunk of inner) {
			if (firstChunkAt === null) {
				firstChunkAt = Date.now();
				// 上游真正产出首个 chunk 的时刻，用于把「上游慢」与「代理转换慢」分开。
				noteUpstreamFirstChunk();
			}
			yield chunk;
		}
	})();
	// 第一次 yield 时记录精确 TTFT；此刻返回 estimated 值，
	// 若调用方从未消费 stream 也会用整次响应耗时兜底。
	return {
		stream: wrapped,
		body: undefined,
		get ttft() {
			return firstChunkAt !== null ? firstChunkAt - fetchStart : Date.now() - fetchStart;
		},
	};
}

/**
 * 端点已经按首个候选的协议选择了流式读取器。换到另一种协议时仍须给该读取器
 * 同形的事件，否则 Responses 会把备用模型成功返回的 Chat 增量当成坏帧。
 * @param stream - 备用模型的输出流
 * @param target - 已向端点公布的协议
 * @param source - 备用模型的实际协议
 * @param model - 请求模型
 * @param upstreamModel - 备用模型
 * @yields 与端点读取器约定一致的协议帧
 */
export async function* adaptFallbackStream(
	stream: AsyncGenerator<unknown>,
	target: ProviderResponseProtocol,
	source: ProviderResponseProtocol,
	model: string,
	upstreamModel: string,
): AsyncGenerator<unknown> {
	if (target === source) {
		yield* stream;
		return;
	}
	const translator = createStreamTranslator(
		target === "responses" ? "responses" : "chat",
		source === "responses" ? "responses" : "chat",
		{
			model: model,
			upstreamModel: upstreamModel,
			includeDone: false,
		},
	);
	let readable = false;
	for await (const chunk of stream) {
		if (!chunk || typeof chunk !== "object" || Array.isArray(chunk)) {
			continue;
		}
		const payload = chunk as Record<string, unknown>;
		if (source === "chat_completions" && !Array.isArray(payload["choices"]) && !payload["error"]) {
			continue;
		}
		for (const frame of translator.push({ data: payload })) {
			readable = true;
			yield frame.data;
		}
	}
	// flush 会合成完成事件，不能把空流伪装成一次成功的降级。
	if (!readable) {
		throw new Error("Provider fallback stream contained no readable events");
	}
	for (const frame of translator.flush()) {
		yield frame.data;
	}
}

/**
 * 解析 OpenAI Responses 语义 SSE。`event:` 仅用于 framing，真实事件类型以
 * JSON payload 的 `type` 为准；DeepSeek keep-alive 注释会被忽略。
 *
 * 单帧解析失败时丢弃这一帧而不是抛错：上游把心跳、注释或半截 JSON 混进 200 的流里
 * 属于常见现象，而这里抛错会让一次本来还在正常输出的回答整体失败（生产请求 c07e7787 的同类链路）。
 * 但整条流必须出现终态事件：在 EOF 才抛出而不是等中继层收尾，是为了让错误穿过
 * Router 正在消费的那条流，未下发可见答案时仍能触发 fallback 与账号冷却；
 * 到中继层再报错时 Router 已经按成功结束，候选不会再切换（生产请求 0c854768 的链路）。
 * @param response - 上游 fetch Response
 * @yields 解析后的 Responses 语义事件
 */
async function* streamResponsesSse(response: Response): AsyncGenerator<Record<string, unknown>> {
	const reader = response.body?.getReader();
	if (!reader) {
		throw ApiError.unavailable(RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE);
	}
	const decoder = new TextDecoder();
	let buffer = "";
	let sawTerminal = false;

	const parseFrame = (frame: string): Record<string, unknown> | undefined => {
		const dataLines = frame
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart());
		if (dataLines.length === 0) {
			return undefined;
		}
		const payload = dataLines.join("\n").trim();
		if (payload.length === 0 || payload === "[DONE]") {
			return undefined;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(payload) as unknown;
		} catch {
			return undefined;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			return undefined;
		}
		return parsed as Record<string, unknown>;
	};

	try {
		while (true) {
			const { done, value } = await reader.read();
			buffer += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
			let boundary = buffer.indexOf("\n\n");
			while (boundary >= 0) {
				const frame = buffer.slice(0, boundary);
				buffer = buffer.slice(boundary + 2);
				const event = parseFrame(frame);
				if (event) {
					sawTerminal ||= classifyStreamChunk(event).terminal;
					yield event;
				}
				boundary = buffer.indexOf("\n\n");
			}
			if (done) {
				const event = parseFrame(buffer);
				if (event) {
					sawTerminal ||= classifyStreamChunk(event).terminal;
					yield event;
				}
				break;
			}
		}
		if (!sawTerminal) {
			throw ApiError.unavailable(RESPONSES_STREAM_MISSING_TERMINAL_MESSAGE);
		}
	} finally {
		reader.releaseLock();
	}
}
