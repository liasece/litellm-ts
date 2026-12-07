/**
 * Gemini 上游 → Responses 入口的非流式响应直转。
 *
 * Gemini 的一次响应只有 candidates[0].content.parts 与 usageMetadata，而 Responses 要把
 * 同一批内容摊成 output 数组并给每个输出项编 ID：思考聚成一个 reasoning 项、正文与拒答
 * 合成一个 message 项、每个函数调用各成一个 function_call 项。因此这里不再经过中间的
 * 内容片段列表，而是边读 Gemini parts 边决定每个输出项要写什么，最后按固定顺序组装，
 * 保证输出项 ID 中的序号与旧管线一致。
 *
 * 工具调用方面，Gemini 的 functionCall 只有 name/args，没有调用 ID 的概念，responseId
 * 也常常缺失；这里对缺失的调用 ID 现场生成 `call_` 前缀 ID，并把 Gemini 的
 * thoughtSignature 随调用一起读入，但 Responses 的 function_call 没有签名字段，所以签名
 * 在输出时被丢弃，下一轮请求只能靠 encrypted_content 之类的外部信息回放。
 *
 * 思考内容方面，Gemini 用 thought:true 的 part 表达思考，签名挂在该 part 的
 * thoughtSignature 上。Responses 只有一个 reasoning summary 与一个 encrypted_content，
 * 所以多条思考文本会拼进 summary，第一个带签名的签名提升为 encrypted_content；只有签名
 * 没有正文的思考不会单独产生 reasoning 项，这是旧管线在信息不足时的取舍。
 *
 * 用量方面，Gemini 的 candidatesTokenCount 不含思考，thoughtsTokenCount 要加进输出 token，
 * 同时单独写进 output_tokens_details.reasoning_tokens；totalTokenCount 缺失时按输入加输出
 * 兜底。结束原因方面，STOP 在有函数调用时升级为工具调用，MAX_TOKENS 映射成
 * incomplete/max_output_tokens，SAFETY 一类安全原因映射成
 * incomplete/content_filter，其余按 completed 处理。图片与文件片段在 Responses 的输出项
 * 里没有承载位置，非流式响应会直接丢弃，这是两种协议表达能力不对称的结果。
 */

import type { ResponseTranslator } from "../../types";
import { asRecord, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, toResponsesId } from "../../shared/ids";
import { stringifyArguments } from "../../shared/json";

/** 归一化后的结束原因；与入口 Responses 的分支一一对应。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

/** Gemini 思考片段。 */
interface GeminiThinking {
	/** 思考文本。 */
	readonly text: string;
	/** 上游签名。 */
	readonly signature?: string;
}

/** Gemini 函数调用片段。 */
interface GeminiToolCall {
	/** 调用 ID。 */
	readonly id: string;
	/** 工具名。 */
	readonly name: string;
	/** 参数 JSON 字符串。 */
	readonly arguments: string;
}

/**
 * 判断响应体是否为错误载荷。
 *
 * 上游可能用顶层 type=error，也可能直接给 error 字符串或对象；两者都按错误翻译，
 * 不再尝试解出候选内容。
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
 * 把 Gemini 错误载荷翻译成 Responses 错误结构。
 *
 * Responses 只在 error.code 里保留原始错误类型，Google 的状态码（如 RESOURCE_EXHAUSTED）
 * 原样外发，交给客户端自己识别；这与旧管线一致，不在这里擅自换成 OpenAI 错误类型。
 * @param body - 错误载荷
 */
function translateError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { error: { code: type, message: message, param: null } };
}

/**
 * 把 Gemini finishReason 归一化为入口结束原因。
 * @param reason - Gemini finishReason
 */
function finishFromGemini(reason: string): FinishReason {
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
 * 判断 part 是否承载 Gemini 媒体，媒体在 Responses 输出里没有位置。
 * @param part - Gemini part
 */
function hasMedia(part: Record<string, unknown>): boolean {
	if (recordAt(part, "inlineData") !== undefined) {
		return true;
	}
	const fileData = recordAt(part, "fileData");
	return fileData !== undefined && stringAt(fileData, "fileUri") !== undefined;
}

/**
 * 读取 Gemini parts，同时收集思考、正文、拒答与函数调用。
 *
 * 判定顺序与旧管线一致：先看 text，再看媒体，最后看 functionCall/functionResponse；
 * 因为同一 part 同时带媒体和函数调用时，旧管线只保留媒体，这里保持同样的优先级。
 * @param value - candidates[0].content.parts
 * @param thinking - 思考收集器
 * @param texts - 正文收集器
 * @param toolCalls - 函数调用收集器
 */
function collectParts(value: unknown, thinking: GeminiThinking[], texts: string[], toolCalls: GeminiToolCall[]): void {
	if (!Array.isArray(value)) {
		return;
	}
	for (const raw of value) {
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		const text = stringAt(part, "text");
		if (text !== undefined) {
			if (booleanAt(part, "thought") === true) {
				const signature = stringAt(part, "thoughtSignature");
				if (text.length > 0 || signature !== undefined) {
					thinking.push({
						text: text,
						...(signature === undefined ? {} : { signature: signature }),
					});
				}
			} else if (text.length > 0) {
				texts.push(text);
			}
			continue;
		}
		if (hasMedia(part)) {
			continue;
		}
		const functionCall = recordAt(part, "functionCall");
		if (functionCall !== undefined) {
			const name = stringAt(functionCall, "name") ?? "";
			if (name.length > 0) {
				toolCalls.push({
					id: stringAt(functionCall, "id") ?? generateId("call"),
					name: name,
					arguments: stringifyArguments(functionCall["args"]),
				});
			}
			continue;
		}
		// functionResponse 在非流式响应里没有对应输出项；executableCode 等内建能力同理忽略。
	}
}

/**
 * 把思考片段聚合成 Responses 的 reasoning 项。
 * @param responseId - 已归一化的响应 ID
 * @param index - 输出项序号
 * @param thinking - 思考片段
 */
function reasoningOutput(responseId: string, index: number, thinking: readonly GeminiThinking[]): Record<string, unknown> | undefined {
	const texts: string[] = [];
	for (const item of thinking) {
		if (item.text.length > 0) {
			texts.push(item.text);
		}
	}
	if (texts.length === 0) {
		return undefined;
	}
	const signed = thinking.find((item) => item.signature !== undefined);
	return {
		id: `${responseId}_reasoning_${index}`,
		type: "reasoning",
		status: "completed",
		summary: [{ type: "summary_text", text: texts.join("") }],
		...(signed === undefined || signed.signature === undefined ? {} : { encrypted_content: signed.signature }),
	};
}

/**
 * 把正文聚合成 Responses 的 message 项；Gemini 没有拒答片段，只处理文本。
 * @param responseId - 已归一化的响应 ID
 * @param index - 输出项序号
 * @param texts - 正文片段
 */
function messageOutput(responseId: string, index: number, texts: readonly string[]): Record<string, unknown> | undefined {
	const text = texts.join("");
	if (text.length === 0) {
		return undefined;
	}
	return {
		id: `${responseId}_message_${index}`,
		type: "message",
		status: "completed",
		role: "assistant",
		content: [{ type: "output_text", annotations: [], logprobs: [], text: text }],
	};
}

/**
 * 把 Gemini usageMetadata 换算成 Responses 的 usage 结构。
 * @param usage - usageMetadata
 */
function responsesUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> {
	const input = numberAt(usage, "promptTokenCount") ?? 0;
	const thoughts = numberAt(usage, "thoughtsTokenCount");
	const output = (numberAt(usage, "candidatesTokenCount") ?? 0) + (thoughts ?? 0);
	const total = numberAt(usage, "totalTokenCount") ?? input + output;
	return {
		input_tokens: input,
		input_tokens_details: { cached_tokens: numberAt(usage, "cachedContentTokenCount") ?? 0 },
		output_tokens: output,
		output_tokens_details: { reasoning_tokens: thoughts ?? 0 },
		total_tokens: total,
	};
}

/**
 * 把 Gemini 非流式响应体翻译成 Responses 响应体。
 * @param body - Gemini 响应体
 * @param context - 模型映射
 */
export const convertResponse: ResponseTranslator = (body, context) => {
	if (isErrorBody(body)) {
		return translateError(body);
	}
	// Gemini 一次返回多个候选，旧管线只消费第一个；其余候选没有跨协议表达方式。
	const candidates = Array.isArray(body["candidates"]) ? body["candidates"] : [];
	const candidate = asRecord(candidates[0]);
	const content = recordAt(candidate, "content");
	const thinking: GeminiThinking[] = [];
	const texts: string[] = [];
	const toolCalls: GeminiToolCall[] = [];
	collectParts(content?.["parts"], thinking, texts, toolCalls);

	const hasToolCalls = toolCalls.length > 0;
	const finishReasonRaw = stringAt(candidate, "finishReason");
	let finishReason: FinishReason;
	if (finishReasonRaw === undefined) {
		// 没有候选时，promptFeedback 的拦截原因是唯一能表达结束原因的信息。
		const blockReason = stringAt(recordAt(body, "promptFeedback"), "blockReason");
		finishReason = blockReason !== undefined ? "content_filter" : hasToolCalls ? "tool_calls" : "stop";
	} else if (hasToolCalls && finishReasonRaw === "STOP") {
		finishReason = "tool_calls";
	} else {
		finishReason = finishFromGemini(finishReasonRaw);
	}

	const responseId = toResponsesId(stringAt(body, "responseId") ?? generateId("gemini"));
	const createdAt = Math.floor(Date.now() / 1000);
	const output: Record<string, unknown>[] = [];
	let index = 0;
	const reasoning = reasoningOutput(responseId, index, thinking);
	if (reasoning !== undefined) {
		output.push(reasoning);
		index++;
	}
	const message = messageOutput(responseId, index, texts);
	if (message !== undefined) {
		output.push(message);
		index++;
	}
	for (const call of toolCalls) {
		output.push({
			id: `${responseId}_function_${index}`,
			type: "function_call",
			status: "completed",
			call_id: call.id,
			name: call.name,
			arguments: call.arguments,
		});
		index++;
	}

	const status =
		finishReason === "length" || finishReason === "content_filter" ? "incomplete" : finishReason === "error" ? "failed" : "completed";
	return {
		id: responseId,
		object: "response",
		created_at: createdAt,
		completed_at: status === "completed" ? Math.floor(Date.now() / 1000) : null,
		status: status,
		error: status === "failed" ? { code: "upstream_error", message: "上游返回失败状态" } : null,
		incomplete_details:
			status === "incomplete" ? { reason: finishReason === "content_filter" ? "content_filter" : "max_output_tokens" } : null,
		instructions: null,
		model: context.model,
		output: output,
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
		usage: responsesUsage(recordAt(body, "usageMetadata")),
		user: null,
		metadata: {},
	};
};
