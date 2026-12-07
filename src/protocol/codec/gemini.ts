/**
 * Google Gemini `generateContent` 的字段读写。
 *
 * Gemini 的差异集中在三处：结束原因是 `STOP`/`MAX_TOKENS`/`SAFETY` 这类大写枚举；
 * 用量把思考 token 单独放在 `thoughtsTokenCount`，而计费时它算输出；媒体既可以是
 * `inlineData`（base64）也可以是 `fileData`（URI）。这里收编这三类字段的读写。
 */

import { recordAt, stringAt, numberAt } from "../shared/access";
import type { FinishReason } from "../shared/finish";
import type { ProtocolUsage } from "../shared/usage";
import { inlineDataOf } from "../shared/media";

/**
 * Gemini 的 `finishReason` 归一化成通用结束原因。
 *
 * 安全相关的五种终止原因（`SAFETY`、`RECITATION`、`BLOCKLIST`、`PROHIBITED_CONTENT`、
 * `SPII`）都归到内容过滤，因为客户端能做的处理是一样的：换提示或换模型。
 * @param reason - 上游 `finishReason`
 */
export function readGeminiFinish(reason: string | undefined): FinishReason {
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
 * 通用结束原因写成 Gemini 的 `finishReason`。
 *
 * Gemini 没有「以工具调用结束」这个值：工具调用与正常结束都写 `STOP`，客户端靠响应里
 * 有没有 `functionCall` 自己判断。内容过滤写 `SAFETY`，长度截断写 `MAX_TOKENS`。
 * @param reason - 归一化结束原因
 */
export function writeGeminiFinish(reason: FinishReason): "STOP" | "MAX_TOKENS" | "SAFETY" {
	switch (reason) {
		case "length":
			return "MAX_TOKENS";
		case "content_filter":
			return "SAFETY";
		default:
			return "STOP";
	}
}

/**
 * 读取 Gemini 的 `usageMetadata`。
 *
 * 思考 token 计入输出，因为 Gemini 对它收费；`candidatesTokenCount` 不含思考，
 * 所以要把 `thoughtsTokenCount` 加到输出上再记一份 `reasoningTokens` 明细。
 * @param usage - 上游 `usageMetadata`
 */
export function decodeGeminiUsage(usage: Record<string, unknown> | undefined): ProtocolUsage {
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
 * 把媒体地址写成 Gemini 的 part。
 *
 * data URL 写成 `inlineData`，其余可被 Gemini 接受的 URI（http、https、gs、files）
 * 写成 `fileData`。不认识的协议返回 undefined，让调用方降级成文本说明，
 * 因为 Gemini 对非法 `fileUri` 会整条请求失败。
 * @param url - 媒体地址
 */
export function geminiFilePart(url: string): Record<string, unknown> | undefined {
	const inline = inlineDataOf(url);
	if (inline !== undefined) {
		return { inlineData: { mimeType: inline.mimeType, data: inline.data } };
	}
	if (url.startsWith("http://") || url.startsWith("https://") || url.startsWith("gs://") || url.startsWith("files/")) {
		return { fileData: { fileUri: url } };
	}
	return undefined;
}

/**
 * 判断 part 是否已经带媒体。
 * @param part - Gemini part
 */
export function hasGeminiMedia(part: Record<string, unknown>): boolean {
	if (recordAt(part, "inlineData") !== undefined) {
		return true;
	}
	const fileData = recordAt(part, "fileData");
	return fileData !== undefined && stringAt(fileData, "fileUri") !== undefined;
}

/**
 * 把抽象的工具选择写成 Gemini 的 `toolConfig`。
 *
 * 三种模式落在 Gemini 的 `functionCallingConfig.mode` 上：`none` 对应 `NONE`，
 * `required` 与指定了工具的 `tool` 对应 `ANY`（后者再用 `allowedFunctionNames`
 * 收窄），其余是 `AUTO`。允许名单为空等于禁止调用，这里按 `NONE` 处理，
 * 免得把空数组写出去被上游当成「没有限制」。
 * @param choice - 已归一的工具选择
 */
export function geminiToolConfig(
	choice:
		| {
				/** 模式。 */
				readonly mode: "auto" | "none" | "required" | "tool";
				/** tool 模式下的工具名。 */
				readonly name?: string;
				/** auto 模式下允许的工具名。 */
				readonly allowedNames?: readonly string[];
		  }
		| undefined,
): Record<string, unknown> | undefined {
	if (choice === undefined) {
		return undefined;
	}
	if (choice.mode === "none") {
		return { functionCallingConfig: { mode: "NONE" } };
	}
	if (choice.mode === "required" || choice.mode === "tool") {
		const allowed =
			choice.mode === "tool" && choice.name !== undefined
				? [choice.name]
				: choice.allowedNames === undefined
					? undefined
					: [...choice.allowedNames];
		return {
			functionCallingConfig: {
				mode: "ANY",
				...(allowed === undefined || allowed.length === 0 ? {} : { allowedFunctionNames: allowed }),
			},
		};
	}
	if (choice.allowedNames !== undefined && choice.allowedNames.length === 0) {
		return { functionCallingConfig: { mode: "NONE" } };
	}
	return { functionCallingConfig: { mode: "AUTO" } };
}

/**
 * 把 Responses 形状的用量写成 Gemini 的 `usageMetadata`。
 *
 * Gemini 把思考 token 单独放在 `thoughtsTokenCount` 并且不算进
 * `candidatesTokenCount`，而 Responses 的 `output_tokens` 已经包含思考，所以候选
 * token 要减去思考（下限 0，防止上游数字自相矛盾时写出负数）。缓存命中同理只在
 * 有值时出现，缺字段比写 0 更能表达「上游没报」。
 * @param usage - Responses 或 chat 形状的 usage
 */
export function geminiUsageFromResponsesUsage(usage: Record<string, unknown> | undefined): Record<string, unknown> {
	const inputDetails = recordAt(usage, "input_tokens_details", "prompt_tokens_details");
	const outputDetails = recordAt(usage, "output_tokens_details", "completion_tokens_details");
	const inputTokens = numberAt(usage, "input_tokens", "prompt_tokens") ?? 0;
	const outputTokens = numberAt(usage, "output_tokens", "completion_tokens") ?? 0;
	const cachedTokens = numberAt(inputDetails, "cached_tokens");
	const reasoningTokens = numberAt(outputDetails, "reasoning_tokens");
	return {
		promptTokenCount: inputTokens,
		candidatesTokenCount: Math.max(0, outputTokens - (reasoningTokens ?? 0)),
		totalTokenCount: numberAt(usage, "total_tokens") ?? inputTokens + outputTokens,
		...(cachedTokens === undefined ? {} : { cachedContentTokenCount: cachedTokens }),
		...(reasoningTokens === undefined ? {} : { thoughtsTokenCount: reasoningTokens }),
	};
}
