/**
 * Anthropic message -> OpenAI chat completion（非流式）
 *
 * 负责从上游响应里抽出正文、思考、工具调用、引用与用量，并组装成 OpenAI
 * 的 chat.completion。这是纯读取 + 组装，不需要 Provider 实例，所以从类里
 * 拆出来；类上的 transformResponse 只剩一个入口转发。
 */

import { cleanSurrogates } from "../../core/utils/text";
import type { AnthropicContentBlock } from "../../types/anthropic";
import type { ModelResponse, PromptTokenDetails, TokenDetails, Usage } from "../../types/openai";
import { generateChatCompletionId } from "../../types/openai";
import { RESPONSE_FORMAT_TOOL_NAME } from "./constants";

/**
 * @param model
 * @param rawResponse
 * @param usage
 */
export function transformResponse(
	model: string,
	rawResponse: unknown,
	usage?: {
		prompt_tokens: number;
		completion_tokens: number;
		total_tokens: number;
	},
): ModelResponse {
	const raw = rawResponse as Record<string, unknown>;
	// PY anthropic 路径丢弃上游 msg_ 前缀 id，始终重新生成 "chatcmpl-<uuid>"
	// （transform_parsed_response 不写 model_response.id，保留 ModelResponse() 构造时
	// _generate_id() 的缺省值，litellm/llms/anthropic/chat/transformation.py）
	const id = generateChatCompletionId();
	const respModel = (raw.model as string) ?? model;

	const contentBlocks = (raw.content as AnthropicContentBlock[]) ?? [];
	let textContent = extractTextWithPrefix(contentBlocks);
	if (textContent) {
		textContent = cleanSurrogates(textContent);
	}
	const toolCalls = extractToolCalls(contentBlocks);
	const thinkingBlocks = extractThinkingBlocks(contentBlocks);
	let reasoningContent = thinkingBlocks.length > 0 ? thinkingBlocks.map((b) => b.thinking ?? "").join("") : undefined;
	if (reasoningContent) {
		reasoningContent = cleanSurrogates(reasoningContent);
	}

	const stopReason = (raw.stop_reason as string) ?? "end_turn";
	const mappedStopReason =
		stopReason === "end_turn"
			? "stop"
			: stopReason === "tool_use"
				? "tool_calls"
				: stopReason === "max_tokens"
					? "length"
					: stopReason === "stop_sequence"
						? "stop"
						: stopReason === "refusal"
							? "content_filter"
							: stopReason === "content_filtered"
								? "content_filter"
								: stopReason === "compaction"
									? "length"
									: stopReason;

	const citations = extractCitations(contentBlocks);

	const providerSpecificFields: Record<string, unknown> = {};
	if (citations.length > 0) {
		providerSpecificFields.citations = citations;
	}
	if (thinkingBlocks.length > 0) {
		providerSpecificFields.thinking_blocks = thinkingBlocks;
	}
	// PY: container and code_interpreter_results (transformation.py:1691-1729,1764-1770)
	const containerBlocks = extractContainerContent(contentBlocks);
	if (containerBlocks.length > 0) {
		providerSpecificFields.container_content = containerBlocks;
	}
	const codeInterpreterResults = extractCodeInterpreterResults(contentBlocks);
	if (codeInterpreterResults.length > 0) {
		providerSpecificFields.code_interpreter_results = codeInterpreterResults;
	}
	// PY: extract compaction blocks (transformation.py:1543-1546,1776-1777)
	const compactionBlocks = extractCompactionBlocks(contentBlocks);
	if (compactionBlocks.length > 0) {
		providerSpecificFields.compaction_blocks = compactionBlocks;
	}
	// PY: extract top-level container field (transformation.py:1772-1775)
	const rawContainer = (raw as Record<string, unknown>).container;
	if (rawContainer !== undefined) {
		providerSpecificFields.container = rawContainer as Record<string, unknown>;
	}
	// PY: context_management field passthrough (transformation.py:1063-1072)
	if ((raw as Record<string, unknown>).context_management !== undefined) {
		providerSpecificFields.context_management = (raw as Record<string, unknown>).context_management;
	}

	// PY _build_provider_specific_fields（transformation.py:1731-1778）挂到 message 上：
	// citations/thinking_blocks 恒存在（无内容时为 null，实测序列化为 "citations":null），
	// 其余字段按存在补充。
	const messageProviderSpecificFields: Record<string, unknown> = {
		citations: citations.length > 0 ? citations : null,
		thinking_blocks: thinkingBlocks.length > 0 ? thinkingBlocks : null,
	};
	if ((raw as Record<string, unknown>).context_management !== undefined) {
		messageProviderSpecificFields.context_management = (raw as Record<string, unknown>).context_management;
	}
	if (compactionBlocks.length > 0) {
		messageProviderSpecificFields.compaction_blocks = compactionBlocks;
	}
	if (codeInterpreterResults.length > 0) {
		messageProviderSpecificFields.code_interpreter_results = codeInterpreterResults;
	}
	if (rawContainer !== undefined) {
		messageProviderSpecificFields.container = rawContainer;
	}

	const jsonMode = (raw as Record<string, unknown>).json_mode as boolean | undefined;
	let messageContent: string | null = textContent;
	const isJsonTool = toolCalls.length === 1 && toolCalls[0]!.function.name === RESPONSE_FORMAT_TOOL_NAME;
	if (jsonMode && isJsonTool) {
		const converted = convertToolResponseToMessage(toolCalls);
		if (converted !== null) {
			messageContent = converted;
			toolCalls.length = 0;
		}
	}

	const extractedUsage = extractUsage(raw);

	// TypeScript: ensure the usage object always has required fields
	const resolvedUsage: Record<string, unknown> =
		usage !== undefined
			? { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens, total_tokens: usage.total_tokens }
			: ({
					prompt_tokens: extractedUsage.prompt_tokens,
					completion_tokens: extractedUsage.completion_tokens,
					total_tokens: extractedUsage.total_tokens,
				} as Record<string, unknown>);
	const hasExtraUsageFields =
		extractedUsage.cache_creation_input_tokens > 0 ||
		extractedUsage.cache_read_input_tokens > 0 ||
		(extractedUsage.completion_tokens_details?.reasoning_tokens ?? 0) > 0 ||
		extractedUsage.web_search_requests > 0 ||
		extractedUsage.tool_search_requests > 0;
	if (hasExtraUsageFields) {
		const extra: Record<string, unknown> = {
			completion_tokens_details: extractedUsage.completion_tokens_details,
			prompt_tokens_details: extractedUsage.prompt_tokens_details,
			cache_creation_input_tokens: extractedUsage.cache_creation_input_tokens,
			cache_read_input_tokens: extractedUsage.cache_read_input_tokens,
		};
		// PY: server_tool_use info (transformation.py:1596-1625,1676-1684)
		if (extractedUsage.web_search_requests > 0) {
			extra.web_search_requests = extractedUsage.web_search_requests;
		}
		// PY: tool_search_requests fallback (transformation.py:1627-1637)
		let toolSearchRequestsVal = extractedUsage.tool_search_requests;
		if (toolSearchRequestsVal === 0) {
			toolSearchRequestsVal = contentBlocks.filter((b) => b.type === "server_tool_use" && b.name?.includes("tool_search")).length;
		}
		if (toolSearchRequestsVal > 0) {
			extra.tool_search_requests = toolSearchRequestsVal;
		}
		if (extractedUsage.inference_geo !== undefined) {
			extra.inference_geo = extractedUsage.inference_geo;
		}
		if (extractedUsage.speed !== undefined) {
			extra.speed = extractedUsage.speed;
		}
		// PY: cache_creation_token_details — ephemeral durations (transformation.py:1639-1647)
		if (extractedUsage.cache_creation_token_details) {
			extra.cache_creation_token_details = extractedUsage.cache_creation_token_details;
		}
		Object.assign(resolvedUsage, extra);
	}

	return {
		id: id,
		created: Math.floor(Date.now() / 1000),
		model: respModel,
		object: "chat.completion",
		choices: [
			{
				finish_reason: mappedStopReason,
				index: 0,
				message: {
					content: messageContent,
					role: "assistant",
					...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
					...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
					...(thinkingBlocks.length > 0 ? { thinking_blocks: thinkingBlocks } : {}),
					provider_specific_fields: messageProviderSpecificFields,
				},
			},
		],
		usage: resolvedUsage as unknown as Usage,
		_hidden_params: {
			provider_specific_fields: providerSpecificFields,
		},
	};
}

/**
 * PY: prefix_prompt support - prepend prefix content to text (transformation.py:1813-1818)
 * @param blocks
 */
function extractTextWithPrefix(blocks: AnthropicContentBlock[]): string | null {
	const prefixBlocks = blocks.filter((b) => b.type === "text" && (b as unknown as Record<string, unknown>).prefix === true);
	const prefixText = prefixBlocks.map((b) => b.text ?? "").join("");
	const remainingText = extractText(blocks);
	const combined = prefixText + (remainingText ?? "");
	return combined.length > 0 ? combined : null;
}

function extractText(blocks: AnthropicContentBlock[]): string | null {
	const texts = blocks
		.filter((b) => b.type === "text")
		.map((b) => b.text ?? "")
		.join("");
	return texts.length > 0 ? texts : null;
}

// PY: extract container content blocks (transformation.py:1691-1729)
/**
 * DIFF-ANTH-COMPACTION-01: 提取 compaction blocks，对齐 PY `transformation.py:1543-1546`。
 * PY 处理 compaction block 时会提取 `compaction.input` / `compaction.content` 子字段并合并到顶层。
 * TS 之前 push 整 block 导致 sub-field 未标准化。
 * @param blocks
 */
function extractCompactionBlocks(blocks: AnthropicContentBlock[]): Record<string, unknown>[] {
	return (blocks.filter((b) => b.type === "compaction") as unknown as Record<string, unknown>[]).map((b) => {
		const input = b["input"] as Record<string, unknown> | undefined;
		const content = b["content"] as unknown[] | undefined;
		// 标准化：把 compaction.input / compaction.content 提升到顶层（与 PY 行为一致）
		return {
			...b,
			...(input ? { input: input } : {}),
			...(Array.isArray(content) ? { content: content } : {}),
		};
	});
}

/**
 * PY: extract container content blocks (transformation.py:1691-1729)
 * @param blocks
 */
function extractContainerContent(blocks: AnthropicContentBlock[]): Record<string, unknown>[] {
	return blocks
		.filter((b) => b.type === "container" || b.type === "container_upload")
		.map((b) => ({ ...(b as unknown as Record<string, unknown>), id: b.id ?? "", type: b.type }));
}

// PY: extract code_interpreter_results (transformation.py:1764-1770)
function extractCodeInterpreterResults(blocks: AnthropicContentBlock[]): Record<string, unknown>[] {
	return blocks.filter((b) => b.type === "code_interpreter_results").map((b) => ({ ...b, type: "code_interpreter_results" }));
}

function extractToolCalls(blocks: AnthropicContentBlock[]): Array<{
	id: string;

	type: "function";

	function: {
		name: string;
		arguments: string;
	};
	caller?: Record<string, unknown>;
}> {
	return blocks
		.filter((b) => b.type === "tool_use" || b.type === "server_tool_use")
		.map((b) => {
			const tc: {
				id: string;
				type: "function";
				function: { name: string; arguments: string };
				caller?: Record<string, unknown>;
			} = {
				id: b.id ?? "",
				type: "function" as const,
				function: { name: b.name ?? "", arguments: JSON.stringify(b.input ?? {}) },
			};
			// PY: Include caller information if present (transformation.py:174)
			if (b.caller) {
				tc.caller = b.caller;
			}
			return tc;
		});
}

function extractThinkingBlocks(blocks: AnthropicContentBlock[]): Array<{
	type: "thinking" | "redacted_thinking";

	thinking: string;

	signature: string;
}> {
	return blocks
		.filter((b) => b.type === "thinking" || b.type === "redacted_thinking")
		.map((b) => ({
			type: b.type as "thinking" | "redacted_thinking",
			thinking: b.thinking ?? "",
			signature: b.signature ?? "",
		}));
}

// PY: citations is a nested list List[List[Dict]], each group has shared supported_text (transformation.py:1549-1560)
function extractCitations(blocks: AnthropicContentBlock[]): Array<Array<Record<string, unknown>>> {
	const citations: Array<Array<Record<string, unknown>>> = [];
	for (const block of blocks) {
		if (block.citations && Array.isArray(block.citations)) {
			const blockText = block.text ?? "";
			const group = block.citations.map((citation) => ({ ...citation, supported_text: blockText }));
			citations.push(group);
		}
	}
	return citations;
}

function extractUsage(raw: Record<string, unknown>): {
	prompt_tokens: number;

	completion_tokens: number;

	total_tokens: number;

	cache_creation_input_tokens: number;

	cache_read_input_tokens: number;

	completion_tokens_details?: TokenDetails;

	prompt_tokens_details?: PromptTokenDetails;

	// PY: server_tool_use info (transformation.py:1596-1625,1676-1684)
	web_search_requests: number;
	tool_search_requests: number;
	inference_geo?: string;
	speed?: string;

	// PY: cache_creation_token_details — ephemeral durations (transformation.py:1639-1647)
	cache_creation_token_details?: Record<string, number>;
} {
	const u = raw.usage as Record<string, number> | undefined;
	if (!u) {
		return {
			prompt_tokens: 0,
			completion_tokens: 0,
			total_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 0,
			web_search_requests: 0,
			tool_search_requests: 0,
		};
	}
	const inputTokens = u.input_tokens ?? 0;
	const outputTokens = u.output_tokens ?? 0;
	const cacheCreationInputTokens = u.cache_creation_input_tokens ?? 0;
	const cacheReadInputTokens = u.cache_read_input_tokens ?? 0;
	const promptTokens = inputTokens + cacheCreationInputTokens + cacheReadInputTokens;
	const completionTokens = outputTokens;
	const totalTokens = promptTokens + completionTokens;

	const contentBlocks = raw.content as AnthropicContentBlock[] | undefined;
	let reasoningContent: string | undefined;
	if (contentBlocks) {
		const texts = contentBlocks.filter((b) => b.type === "thinking" || b.type === "redacted_thinking").map((b) => b.thinking ?? "");
		if (texts.length > 0) {
			reasoningContent = texts.join("");
		}
	}
	// PY: use exact reasoning_tokens from raw usage if available, fall back to approximation
	const rawCompletionDetails = (u as Record<string, unknown>)["completion_tokens_details"] as Record<string, unknown> | undefined;
	const exactReasoningTokens = rawCompletionDetails?.["reasoning_tokens"] as number | undefined;
	const reasoningTokens = exactReasoningTokens ?? (reasoningContent ? Math.max(1, Math.ceil(reasoningContent.length / 4)) : 0);
	const textTokens = reasoningTokens > 0 ? completionTokens - reasoningTokens : completionTokens;

	// PY: Extract server_tool_use info (transformation.py:1596-1625)
	const webSearchRequests = (u as Record<string, number>)["web_search_requests"] ?? 0;
	const toolSearchRequests = (u as Record<string, number>)["tool_search_requests"] ?? 0;

	// PY: Extract inference_geo and speed (transformation.py:1676-1684)
	const inferenceGeo = raw.inference_geo as string | undefined;
	const speed = raw.speed as string | undefined;

	// PY: Extract cache_creation_token_details (transformation.py:1639-1647)
	let cacheCreationTokenDetails: Record<string, number> | undefined;
	const cacheCreation = (raw.usage as Record<string, unknown>)?.cache_creation as Record<string, number> | undefined;
	if (cacheCreation) {
		cacheCreationTokenDetails = {};
		if (cacheCreation["ephemeral_5m_input_tokens"] !== undefined) {
			cacheCreationTokenDetails["ephemeral_5m_input_tokens"] = cacheCreation["ephemeral_5m_input_tokens"];
		}
		if (cacheCreation["ephemeral_1h_input_tokens"] !== undefined) {
			cacheCreationTokenDetails["ephemeral_1h_input_tokens"] = cacheCreation["ephemeral_1h_input_tokens"];
		}
	}

	return {
		prompt_tokens: promptTokens,
		completion_tokens: completionTokens,
		total_tokens: totalTokens,
		cache_creation_input_tokens: cacheCreationInputTokens,
		cache_read_input_tokens: cacheReadInputTokens,
		completion_tokens_details: {
			reasoning_tokens: reasoningTokens > 0 ? reasoningTokens : 0,
			text_tokens: textTokens > 0 ? textTokens : completionTokens,
		},
		prompt_tokens_details: {
			cached_tokens: cacheReadInputTokens || undefined,
			cache_creation_tokens: cacheCreationInputTokens || undefined,
		},
		web_search_requests: webSearchRequests,
		tool_search_requests: toolSearchRequests,
		inference_geo: inferenceGeo,
		speed: speed,
		cache_creation_token_details: cacheCreationTokenDetails,
	};
}

function convertToolResponseToMessage(
	toolCalls: Array<{
		id: string;
		type: "function";
		function: {
			name: string;

			arguments: string;
		};
	}>,
): string | null {
	if (toolCalls.length !== 1) {
		return null;
	}
	const argsStr = toolCalls[0]!.function.arguments;
	try {
		const args = JSON.parse(argsStr) as Record<string, unknown>;
		return args.values !== undefined ? JSON.stringify(args.values) : JSON.stringify(args);
	} catch {
		return argsStr;
	}
}
