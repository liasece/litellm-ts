/**
 * Messages 上游 → Responses 入口的非流式响应直转。
 *
 * 这是整套协议里方向最不对称的一对：Messages 返回一条 assistant 消息，正文、思考、工具调用
 * 全是 content 数组里平级的块；Responses 要把同一批内容摊成 output 数组，并且每个输出项都
 * 有自己的 type、id 与 status，客户端靠 output 项的类型来区分正文、推理与函数调用。因此这里
 * 不经过中间形态，直接扫一遍 content 的块，按目标协议的固定顺序组装输出项。
 *
 * 输出项的顺序是刚性的：先 reasoning，再 message，最后逐个 function_call，而且三者的
 * 序号共用同一个计数器，所以 ID 形如 resp_x_reasoning_0、resp_x_message_1、resp_x_function_2。
 * 这个顺序和编号来自旧管线，客户端已经按它做过断言，不能改成各类型独立计数。
 *
 * 思考内容方面，Messages 可以有多个 thinking 块，Responses 只留一个 reasoning 项：所有非
 * redacted 的思考文本按出现顺序拼进 summary[0].text，第一个带签名的块把签名提升为
 * encrypted_content。redacted_thinking 没有文本，正常情况下不产生 reasoning 项；但如果它是
 * 唯一的思考块且带签名（空字符串也算带），旧管线仍会因为签名存在而写出 encrypted_content，
 * 这里保留同样行为，避免上游的「已加密」标记被悄悄抹掉。
 *
 * 工具调用方面，Messages 的 tool_use 已有 id/name/input，Responses 的 function_call 要
 * call_id/name/arguments，input 必须序列化成 JSON 字符串，因为 Responses 的参数是流式
 * 拼出来的文本。调用 ID 原样保留，不做 sanitize：响应方向客户端会把它带回下一轮请求，
 * 换掉就配不上历史了。
 *
 * 用量方面，Anthropic 把缓存命中与缓存写入单独计，而 Responses 的 input_tokens 是总量，
 * 所以缓存那两项要加回输入，再单独写进 input_tokens_details.cached_tokens；思考 token 在
 * Anthropic 的响应里没有独立字段，output_tokens_details.reasoning_tokens 只能是 0。
 * 结束原因方面，只有截断与安全拒绝映射成 incomplete，其余都是 completed；有工具调用时结束
 * 原因会升级为 tool_calls，但它不改变状态，因为 Responses 用 output 里有没有 function_call
 * 项来表达工具调用，不需要再借状态说明一遍。
 *
 * 媒体是唯一会被丢掉的内容：图片与文档块在 Responses 的输出项里没有承载位置，非流式响应
 * 直接丢弃，这是两种协议表达能力不对称的结果，不是本模块的选择。
 */

import type { ResponseTranslator } from "../../types";
import { asRecord, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, toResponsesId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";

/** 归一化后的结束原因；与 Responses 状态字段的分支一一对应。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

/** 从 Messages 内容块解出的片段；只保留 Responses 输出项能承载的几类。 */
type Piece =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "thinking"; readonly text: string; readonly signature?: string; readonly redacted?: boolean }
	| { readonly kind: "tool_call"; readonly id: string; readonly name: string; readonly arguments: string };

/** 归一化后的 token 用量；与 Responses usage 字段一一对应。 */
interface UsageTotals {
	/** 输入 token 总数，含缓存命中与缓存写入。 */
	readonly inputTokens: number;
	/** 输出 token。 */
	readonly outputTokens: number;
	/** 缓存命中 token。 */
	readonly cachedTokens?: number;
}

/**
 * 判断响应体是否为错误载荷。
 *
 * 上游可能用顶层 type=error，也可能直接给 error 字符串或对象；两者都按错误翻译，
 * 不再尝试解出内容块，否则错误文本会被当成正常助手正文返回给客户端。
 * @param body - 上游响应体
 */
function isErrorBody(body: Record<string, unknown>): boolean {
	if (stringAt(body, "type") === "error") {
		return true;
	}
	const error = body["error"];
	if (error === undefined || error === null) {
		return false;
	}
	return typeof error === "string" || asRecord(error) !== undefined;
}

/**
 * 把 Messages 错误载荷翻译成 Responses 错误结构。
 *
 * Responses 只在 error.code 里保留原始错误类型，不做 OpenAI 那套类型归一化，所以
 * Anthropic 的 overloaded_error 一类会原样外发，交给客户端自己识别。
 * @param body - 错误载荷
 */
function translateError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	return {
		error: {
			code: stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error",
			message: stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败",
			param: null,
		},
	};
}

/**
 * 把 Anthropic 结束原因归一化为 Responses 用的结束原因。
 * @param reason - stop_reason 字段
 */
function finishFromAnthropic(reason: string | undefined): FinishReason {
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
 * 解码 Messages 的 content 数组。
 *
 * 空文本块只有在带 cache_control 时才保留，因为那种块是显式的缓存断点；但响应方向没有
 * 缓存语义，空文本拼进正文也没有意义，所以这里仍按「非空才收」处理。未知块类型直接忽略，
 * 因为 Responses 的输出项没有通用兜底槽位。
 * @param content - content 字段
 */
function decodeContent(content: unknown): Piece[] {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [{ kind: "text", text: content }];
	}
	if (!Array.isArray(content)) {
		return [];
	}
	const pieces: Piece[] = [];
	for (const raw of content) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				pieces.push({ kind: "text", text: raw });
			}
			continue;
		}
		const block = asRecord(raw);
		if (block === undefined) {
			continue;
		}
		switch (stringAt(block, "type") ?? "text") {
			case "text": {
				const text = stringAt(block, "text") ?? "";
				if (text.length > 0) {
					pieces.push({ kind: "text", text: text });
				}
				break;
			}
			case "thinking": {
				const signature = stringAt(block, "signature");
				pieces.push({
					kind: "thinking",
					text: stringAt(block, "thinking") ?? "",
					...(signature === undefined ? {} : { signature: signature }),
				});
				break;
			}
			case "redacted_thinking": {
				pieces.push({ kind: "thinking", text: "", signature: stringAt(block, "data") ?? "", redacted: true });
				break;
			}
			case "tool_use": {
				pieces.push({
					kind: "tool_call",
					id: stringAt(block, "id") ?? generateId("toolu"),
					name: stringAt(block, "name") ?? "",
					arguments: stringifyArguments(block["input"]),
				});
				break;
			}
			default:
				// 图片、文档与工具结果在 Responses 的输出项里没有位置，直接丢弃。
				break;
		}
	}
	return pieces;
}

/**
 * 把 Anthropic usage 归一化为输入输出总量。
 *
 * 缓存命中与缓存写入在 Anthropic 是输入之外的附加项，Responses 要求 input_tokens 是包含
 * 缓存的总量，所以两者都要加回输入；缓存命中另外单独保留，写进 input_tokens_details。
 * @param usage - usage 字段
 */
function decodeUsage(usage: Record<string, unknown> | undefined): UsageTotals {
	const input = numberAt(usage, "input_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens") ?? 0;
	const cached = numberAt(usage, "cache_read_input_tokens");
	const created = numberAt(usage, "cache_creation_input_tokens");
	return {
		inputTokens: input + (cached ?? 0) + (created ?? 0),
		outputTokens: output,
		...(cached === undefined ? {} : { cachedTokens: cached }),
	};
}

/**
 * 把用量落成 Responses 的 usage 对象。
 *
 * total_tokens 必须自己算：Anthropic 不给总数，而 Responses 客户端会直接读它。
 * reasoning_tokens 固定为 0，因为 Anthropic 不区分思考与正文的输出 token。
 * @param usage - 归一化用量
 */
function encodeUsage(usage: UsageTotals): Record<string, unknown> {
	return {
		input_tokens: usage.inputTokens,
		input_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
		output_tokens: usage.outputTokens,
		output_tokens_details: { reasoning_tokens: 0 },
		total_tokens: usage.inputTokens + usage.outputTokens,
	};
}

/**
 * 把内容片段摊成 Responses 的 output 项。
 *
 * 同一类内容只出一项：所有正文并进一个 message，所有思考并进一个 reasoning。序号由上一次
 * 输出决定，所以这个函数是纯函数的唯一原因就是序号必须与旧管线完全一致。
 * @param pieces - 已解码片段
 * @param responseId - 归一化后的响应 ID
 */
function encodeOutput(pieces: readonly Piece[], responseId: string): Record<string, unknown>[] {
	const output: Record<string, unknown>[] = [];
	let index = 0;
	const reasoningTexts = pieces
		.filter((piece) => piece.kind === "thinking" && piece.redacted !== true)
		.map((piece) => (piece.kind === "thinking" ? piece.text : ""))
		.filter((text) => text.length > 0);
	if (reasoningTexts.length > 0) {
		const signed = pieces.find((piece) => piece.kind === "thinking" && piece.signature !== undefined);
		output.push({
			id: `${responseId}_reasoning_${index}`,
			type: "reasoning",
			status: "completed",
			summary: [{ type: "summary_text", text: reasoningTexts.join("") }],
			...(signed !== undefined && signed.kind === "thinking" ? { encrypted_content: signed.signature } : {}),
		});
		index++;
	}
	// Anthropic 用 stop_reason 表达拒绝，正文里没有独立的拒答块，所以 message 项只装正文。
	const text = pieces
		.filter((piece) => piece.kind === "text")
		.map((piece) => (piece.kind === "text" ? piece.text : ""))
		.join("");
	if (text.length > 0) {
		output.push({
			id: `${responseId}_message_${index}`,
			type: "message",
			status: "completed",
			role: "assistant",
			content: [{ type: "output_text", annotations: [], logprobs: [], text: text }],
		});
		index++;
	}
	for (const piece of pieces) {
		if (piece.kind !== "tool_call") {
			continue;
		}
		output.push({
			id: `${responseId}_function_${index}`,
			type: "function_call",
			status: "completed",
			call_id: piece.id,
			name: piece.name,
			arguments: piece.arguments,
		});
		index++;
	}
	return output;
}

/**
 * 把 Messages 非流式响应体翻译成 Responses 响应体。
 * @param body - Messages 响应体
 * @param context - 模型映射上下文
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isErrorBody(body)) {
		return translateError(body);
	}
	const pieces = decodeContent(body["content"]);
	const hasToolCalls = pieces.some((piece) => piece.kind === "tool_call");
	const baseFinish = finishFromAnthropic(stringAt(body, "stop_reason"));
	// 有工具调用时结束原因升级为 tool_calls，但 length 与 content_filter 优先级更高：
	// 上下文截断或安全拒绝即使带着 tool_use 块，也不该被描述成正常的工具调用结束。
	const finishReason: FinishReason =
		baseFinish === "length" || baseFinish === "content_filter" ? baseFinish : hasToolCalls ? "tool_calls" : baseFinish;
	const responseId = toResponsesId(stringAt(body, "id") ?? generateId("msg"));
	const status = finishReason === "length" || finishReason === "content_filter" ? "incomplete" : "completed";
	return {
		id: responseId,
		object: "response",
		created_at: Math.floor(Date.now() / 1000),
		completed_at: status === "completed" ? Math.floor(Date.now() / 1000) : null,
		status: status,
		error: null,
		incomplete_details:
			status === "incomplete" ? { reason: finishReason === "content_filter" ? "content_filter" : "max_output_tokens" } : null,
		instructions: null,
		model: context.model,
		output: encodeOutput(pieces, responseId),
		parallel_tool_calls: true,
		previous_response_id: null,
		reasoning: { effort: null, summary: null },
		store: false,
		temperature: 1,
		text: { format: { type: "text" } },
		tool_choice: "auto",
		tools: [],
		top_p: 1,
		truncation: "disabled",
		usage: encodeUsage(decodeUsage(recordAt(body, "usage"))),
		user: null,
		metadata: {},
	};
};
