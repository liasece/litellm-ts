/**
 * Anthropic SSE 事件 -> OpenAI stream chunk
 *
 * 把单个 SSE 事件按其 type 映射成若干 OpenAI chunk，并维护跨事件的流式
 * 累积状态（工具参数、思考、引用、用量、容器）。解析只依赖传入的 event
 * 与 state，与连接读取无关，所以读取循环仍留在 Provider，解析搬到这里。
 */

import { RESPONSE_FORMAT_TOOL_NAME } from "./constants";
import type { StreamInternal, StreamState } from "./types";

/**
 * 把单个 Anthropic SSE 事件映射成若干 OpenAI stream chunk。
 * @param event - 已解析的 SSE 事件
 * @param state - 跨事件累积状态，会被就地更新
 */
export function parseAnthropicSSE(event: Record<string, unknown>, state: StreamState): StreamInternal[] {
	const type = event.type as string;

	if (type === "message_start") {
		const msg = event.message as Record<string, unknown> | undefined;
		if (!msg) {
			return [];
		}
		const rawUsage = (msg.usage as Record<string, unknown> | undefined) ?? {};
		const inputTokens = typeof rawUsage["input_tokens"] === "number" ? rawUsage["input_tokens"] : 0;
		const cacheCreation = typeof rawUsage["cache_creation_input_tokens"] === "number" ? rawUsage["cache_creation_input_tokens"] : 0;
		const cacheRead = typeof rawUsage["cache_read_input_tokens"] === "number" ? rawUsage["cache_read_input_tokens"] : 0;
		// PY transformation.py:1587-1611：Anthropic input_tokens 不含 cache，
		// 折叠 cache_creation + cache_read 计入 prompt_tokens，与非流式 _extractUsage 一致。
		const promptTokens = inputTokens + cacheCreation + cacheRead;
		state.streamUsage = {
			prompt_tokens: promptTokens,
			completion_tokens: 0,
			total_tokens: promptTokens,
			cache_creation_input_tokens: cacheCreation,
			cache_read_input_tokens: cacheRead,
		};
		return [
			{
				// PY：流式 chunk id 用 iterator 预生成的 chatcmpl-<uuid>，不取上游 msg.id
				id: state.responseId,
				object: "chat.completion.chunk",
				created: Math.floor(Date.now() / 1000),
				model: (msg.model as string) ?? "",
				choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
				usage: { ...state.streamUsage },
			},
		];
	}

	if (type === "content_block_start") {
		const index = event.index as number;
		const block = event.content_block as Record<string, unknown> | undefined;
		if (!block) {
			return [];
		}
		const blockType = block.type as string;

		if (blockType === "text") {
			const citations = block.citations as Array<Record<string, unknown>> | undefined;
			// DIFF-ANTH-01: 对齐 PY handler.py:1156-1172 — content_block_start 带 citations 时
			// 流式 yield provider_specific_fields.citations_delta 携带完整 citation 对象。
			if (citations && citations.length > 0) {
				return [
					{
						id: state.responseId,
						object: "chat.completion.chunk",
						created: state.created,
						model: state.responseModel,
						choices: [{ index: 0, delta: { content: (block.text as string) ?? "" }, finish_reason: null }],

						provider_specific_fields: { citations_delta: citations },
					},
				];
			}
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [{ index: 0, delta: { content: (block.text as string) ?? "" }, finish_reason: null }],
				},
			];
		}
		// PY: compaction block (handler.py:827-839)
		if (blockType === "compaction") {
			state.compactionBlocks.push(block);
			const contentText = (block.content as string) ?? "";
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								content: contentText,
								provider_specific_fields: { compaction_blocks: [...state.compactionBlocks] },
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		// PY: tool_result blocks (handler.py:841-876)
		if (typeof blockType === "string" && blockType.endsWith("_tool_result")) {
			const psf: Record<string, unknown> = {};
			if (blockType === "web_search_tool_result" || blockType === "web_fetch_tool_result") {
				state.webSearchResults.push(block);
				psf.web_search_results = [...state.webSearchResults];
			} else if (blockType !== "tool_search_tool_result") {
				state.toolResults.push(block);
				psf.tool_results = [...state.toolResults];
				psf.code_interpreter_results = buildCodeInterpreterResultsForStream(state);
			}
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [{ index: 0, delta: { provider_specific_fields: psf }, finish_reason: null }],
				},
			];
		}
		if (blockType === "tool_use" || blockType === "server_tool_use") {
			if (state.toolUseIndexOffset === 0 && index > 0) {
				state.toolUseIndexOffset = index;
			}
			const toolIndex = index - state.toolUseIndexOffset;
			state.jsonFragments[toolIndex] = "";
			// PY: populate serverToolInputs for code_interpreter_results (handler.py:717-726)
			if (blockType === "server_tool_use" && block.id) {
				state.serverToolInputs[block.id as string] = (block.input as Record<string, unknown>) ?? {};
			}
			// PY: json mode streaming (handler.py:1031-1036)
			const toolName = (block.name as string) ?? "";
			if (toolName === RESPONSE_FORMAT_TOOL_NAME) {
				state.isResponseFormatTool = true;
				state.jsonMode = true;
				return [
					{
						id: state.responseId,
						object: "chat.completion.chunk",
						created: state.created,
						model: state.responseModel,
						choices: [{ index: 0, delta: { content: "" }, finish_reason: null }],
					},
				];
			}
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								content: null,
								tool_calls: [
									{
										index: toolIndex,
										id: (block.id as string) ?? "",
										function: { name: (block.name as string) ?? "", arguments: "" },
									},
								],
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		if (blockType === "thinking" || blockType === "redacted_thinking") {
			const thinkingText = (block.thinking as string) ?? "";
			const signature = (block.signature as string) ?? "";
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								reasoning_content: thinkingText,
								thinking_blocks: [
									{
										type: blockType as "thinking" | "redacted_thinking",
										thinking: thinkingText,
										signature: signature,
									},
								],
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		return [];
	}

	if (type === "content_block_delta") {
		const index = event.index as number;
		const delta = event.delta as Record<string, unknown> | undefined;
		if (!delta) {
			return [];
		}
		const deltaType = delta.type as string;

		if (deltaType === "text_delta") {
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [{ index: 0, delta: { content: (delta.text as string) ?? "" }, finish_reason: null }],
				},
			];
		}
		if (deltaType === "input_json_delta") {
			const toolIndex = index - state.toolUseIndexOffset;
			const partial = (delta.partial_json as string) ?? "";
			if (state.jsonFragments[toolIndex] !== undefined) {
				state.jsonFragments[toolIndex] += partial;
			} else {
				state.jsonFragments[toolIndex] = partial;
			}
			// PY: json mode streaming (handler.py:1038-1049)
			if (state.isResponseFormatTool) {
				return [
					{
						id: state.responseId,
						object: "chat.completion.chunk",
						created: state.created,
						model: state.responseModel,
						choices: [{ index: 0, delta: { content: partial }, finish_reason: null }],
					},
				];
			}
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								content: null,
								tool_calls: [{ index: toolIndex, function: { arguments: partial } }],
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		if (deltaType === "thinking_delta") {
			const thinkingText = (delta.thinking as string) ?? "";
			// PY 对齐（handler.py _content_block_delta_helper + Delta 序列化）：
			// thinking chunk 的 delta 恒含 content:""、reasoning_content、thinking_blocks，
			// 且 provider_specific_fields.thinking_blocks 与 thinking_blocks 内容一致。
			const thinkingBlocks = [{ type: "thinking" as const, thinking: thinkingText, signature: "" }];
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								content: "",
								reasoning_content: thinkingText,
								thinking_blocks: thinkingBlocks,
								provider_specific_fields: { thinking_blocks: thinkingBlocks },
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		if (deltaType === "signature_delta") {
			const sigText = (delta.signature as string) ?? "";
			// PY 对齐：signature chunk 的 delta 结构与 thinking chunk 一致
			// （content:""、reasoning_content:""、thinking_blocks、provider_specific_fields）。
			const thinkingBlocks = [{ type: "thinking" as const, thinking: "", signature: sigText }];
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								content: "",
								reasoning_content: "",
								thinking_blocks: thinkingBlocks,
								provider_specific_fields: { thinking_blocks: thinkingBlocks },
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		if (deltaType === "citation_delta") {
			// DIFF-ANTH-01: 对齐 PY handler.py:1156-1172 — 流式 yield citations_delta
			// 携带完整 citation 对象（title/url/type 等），挂到 provider_specific_fields。
			const citationObj = delta as Record<string, unknown>;
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [{ index: 0, delta: { content: "" }, finish_reason: null }],

					provider_specific_fields: { citations_delta: [citationObj] },
				},
			];
		}
		if (deltaType === "compaction_delta") {
			const deltaContent = (delta.content as string) ?? "";
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								content: "",
								provider_specific_fields: { "compaction_delta": { type: "compaction_delta", content: deltaContent } },
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		return [];
	}

	if (type === "content_block_stop") {
		// Check for empty tool call args
		const index = event.index as number;
		const toolIndex = index - state.toolUseIndexOffset;
		const accumulated = state.jsonFragments[toolIndex];
		if (accumulated === "" && state.jsonFragments[toolIndex] !== undefined) {
			state.jsonFragments[toolIndex] = "{}";
			return [
				{
					id: state.responseId,
					object: "chat.completion.chunk",
					created: state.created,
					model: state.responseModel,
					choices: [
						{
							index: 0,
							delta: {
								content: null,
								tool_calls: [{ index: toolIndex, function: { arguments: "{}" } }],
							},
							finish_reason: null,
						},
					],
				},
			];
		}
		// PY: reset response_format tool tracking on block stop (handler.py:913-914)
		state.isResponseFormatTool = false;
		return [];
	}
	if (type === "message_stop" || type === "ping") {
		return [];
	}

	if (type === "message_delta") {
		const msgDelta = event.delta as Record<string, unknown> | undefined;
		const usageInfo = event.usage as Record<string, number> | undefined;
		const stopReason = msgDelta?.stop_reason as string | undefined;
		const container = msgDelta?.container as Record<string, unknown> | undefined;
		const mapped: string | null =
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
										: (stopReason ?? null);

		if (stopReason) {
			state.stopReason = stopReason;
		}
		// PY: container handling (handler.py:923-935)
		if (container) {
			const containerId = (container.id as string) ?? null;
			if (containerId && state.toolResults.length > 0) {
				state.containerId = containerId;
			}
		}

		const messageUsage = (event.message as Record<string, unknown> | undefined)?.usage as Record<string, unknown> | undefined;
		if (typeof messageUsage?.["input_tokens"] === "number") {
			// Anthropic input_tokens 不含 cache，需折叠 cache_creation + cache_read（同 message_start）
			const deltaCacheCreation =
				typeof messageUsage["cache_creation_input_tokens"] === "number" ? messageUsage["cache_creation_input_tokens"] : 0;
			const deltaCacheRead =
				typeof messageUsage["cache_read_input_tokens"] === "number" ? messageUsage["cache_read_input_tokens"] : 0;
			state.streamUsage.prompt_tokens = messageUsage["input_tokens"] + deltaCacheCreation + deltaCacheRead;
		}
		if (typeof messageUsage?.["cache_creation_input_tokens"] === "number") {
			state.streamUsage.cache_creation_input_tokens = messageUsage["cache_creation_input_tokens"];
		}
		if (typeof messageUsage?.["cache_read_input_tokens"] === "number") {
			state.streamUsage.cache_read_input_tokens = messageUsage["cache_read_input_tokens"];
		}
		if (typeof usageInfo?.output_tokens === "number") {
			state.streamUsage.completion_tokens = usageInfo.output_tokens;
		}
		state.streamUsage.total_tokens = state.streamUsage.prompt_tokens + state.streamUsage.completion_tokens;

		return [
			{
				id: state.responseId,
				object: "chat.completion.chunk",
				created: state.created,
				model: state.responseModel,
				choices: [{ index: 0, delta: {}, finish_reason: mapped }],
				usage: { ...state.streamUsage },
			},
		];
	}

	// Silently skip reasoning events that should not propagate to the user
	if (
		type === "reasoning_text.done" ||
		type === "reasoning_part.done" ||
		type === "reasoning_summary_text.done" ||
		type === "reasoning_summary.done"
	) {
		return [];
	}

	return [];
}

/**
 * PY: Build code_interpreter_results for streaming (handler.py:695-726, 868-876)
 * @param state
 */
function buildCodeInterpreterResultsForStream(state: StreamState): Record<string, unknown>[] {
	const results: Record<string, unknown>[] = [];
	for (const tr of state.toolResults) {
		if ((tr.type as string) !== "bash_code_execution_tool_result") {
			continue;
		}
		const callId = (tr.tool_use_id as string) ?? "";
		const contentBlock = tr.content as Record<string, unknown> | undefined;
		const toolInput = state.serverToolInputs[callId] ?? {};
		const code = typeof toolInput === "object" ? ((toolInput.command as string) ?? "") : "";
		const logOutputs = buildCodeInterpreterLogOutputs(contentBlock ?? {});
		results.push({
			type: "code_interpreter_call",
			id: callId,
			code: code,
			container_id: state.containerId,
			status: "completed",
			outputs: logOutputs,
		});
	}
	return results;
}

/**
 * Build code interpreter log outputs from tool result content (PY: responses/main.py:70+)
 * @param content
 */
function buildCodeInterpreterLogOutputs(content: Record<string, unknown>): Record<string, unknown>[] {
	const outputs: Record<string, unknown>[] = [];
	const contentList = Array.isArray(content.content) ? content.content : [];
	for (const c of contentList as Record<string, unknown>[]) {
		const cType = c.type as string;
		if (cType === "tool_use") {
			const innerBlocks = Array.isArray(c.content) ? c.content : [];
			for (const inner of innerBlocks as Record<string, unknown>[]) {
				if (inner.type === "tool_result") {
					const textContent = typeof inner.content === "string" ? inner.content : "";
					if (textContent) {
						outputs.push({ type: "text", text: textContent });
					}
				}
			}
		} else if (cType === "text" || cType === "image") {
			const textContent = typeof c.text === "string" ? c.text : "";
			if (textContent || c.source) {
				outputs.push({ type: cType, text: textContent, ...(c.source ? { source: c.source } : {}) });
			}
		}
	}
	return outputs.length > 0 ? outputs : [{ type: "text", text: "" }];
}
