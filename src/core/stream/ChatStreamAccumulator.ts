import type { ModelResponse, ModelResponseStream, ThinkingBlock, ToolCall, Usage } from "../../types/openai";
/** 流式 tool_call 增量累积状态，按 index 合并分片参数。 */
interface ToolCallAccumulator {
	id: string;
	type: "function";
	name: string;
	arguments: string;
}

/** 单个 choice 的流式累积状态，含推理内容与 provider 私有字段。 */
interface ChoiceAccumulator {
	index: number;
	role: string;
	content: string;
	reasoningContent: string;
	thinkingBlocks: ThinkingBlock[];
	providerSpecificFields: Record<string, unknown>;
	finishReason: string | null;
	toolCalls: Map<number, ToolCallAccumulator>;
}

/** 跨 chunk 复用同一个 accumulator，最后统一生成 usage 与结束事件。 */
export interface ChatStreamAccumulator {
	/** 上游返回的 completion id */
	id?: string;
	/** 上游返回的创建时间戳（秒） */
	created?: number;
	/** 上游回报的模型名 */
	model?: string;
	/** 按 index 累积的 choice 分片 */
	choices: Map<number, ChoiceAccumulator>;
	/** 上游给出的 usage；缺失时按估算补齐 */
	usage?: Usage;
	/** 上游未给 usage 时用于估算的 completion token 数 */
	estimatedCompletionTokens: number;
}

function mergeProviderSpecificFields(target: Record<string, unknown>, source: Record<string, unknown> | undefined): void {
	if (!source) {
		return;
	}
	for (const [key, value] of Object.entries(source)) {
		const current = target[key];
		if (Array.isArray(current) && Array.isArray(value)) {
			target[key] = [...current, ...value];
		} else {
			target[key] = value;
		}
	}
}

/**
 * 把一个上游 chunk 累加进流式状态。
 *
 * 只做纯累加、不做任何 I/O，便于在流式转发前同步判断是否需要额外事件（如 usage 块）。
 * @param state - 本次流的累积状态，会被就地修改
 * @param chunk - 上游返回的单个 chunk
 */
export function accumulateChatChunk(state: ChatStreamAccumulator, chunk: ModelResponseStream): void {
	state.id ??= chunk.id;
	state.created ??= chunk.created;
	state.model ??= chunk.model;
	const internalUsage = chunk._usage ?? chunk.usage ?? undefined;
	if (internalUsage) {
		state.usage = { ...internalUsage };
	}
	for (const choice of chunk.choices ?? []) {
		let accumulated = state.choices.get(choice.index);
		if (!accumulated) {
			accumulated = {
				index: choice.index,
				role: "assistant",
				content: "",
				reasoningContent: "",
				thinkingBlocks: [],
				providerSpecificFields: {},
				finishReason: null,
				toolCalls: new Map<number, ToolCallAccumulator>(),
			};
			state.choices.set(choice.index, accumulated);
		}
		const delta = choice.delta;
		if (typeof delta?.role === "string") {
			accumulated.role = delta.role;
		}
		if (typeof delta?.content === "string") {
			accumulated.content += delta.content;
			state.estimatedCompletionTokens += Math.ceil(delta.content.length / 4);
		}
		if (typeof delta?.reasoning_content === "string") {
			accumulated.reasoningContent += delta.reasoning_content;
		}
		if (delta?.thinking_blocks) {
			accumulated.thinkingBlocks.push(...delta.thinking_blocks);
		}
		mergeProviderSpecificFields(accumulated.providerSpecificFields, delta?.provider_specific_fields);
		for (const toolCallDelta of delta?.tool_calls ?? []) {
			const existing = accumulated.toolCalls.get(toolCallDelta.index) ?? {
				id: "",
				type: "function" as const,
				name: "",
				arguments: "",
			};
			if (toolCallDelta.id) {
				existing.id += toolCallDelta.id;
			}
			if (toolCallDelta.function?.name) {
				existing.name += toolCallDelta.function.name;
			}
			if (toolCallDelta.function?.arguments) {
				existing.arguments += toolCallDelta.function.arguments;
			}
			accumulated.toolCalls.set(toolCallDelta.index, existing);
		}
		if (choice.finish_reason !== null) {
			accumulated.finishReason = choice.finish_reason;
		}
	}
}

/**
 * @param state
 * @param fallbackModel
 */
export function buildAggregatedChatResponse(state: ChatStreamAccumulator, fallbackModel: string): ModelResponse | undefined {
	if (!state.id && state.choices.size === 0) {
		return undefined;
	}
	return {
		id: state.id ?? "",
		object: "chat.completion",
		created: state.created ?? Math.floor(Date.now() / 1000),
		model: state.model ?? fallbackModel,
		choices: [...state.choices.values()]
			.sort((left, right) => left.index - right.index)
			.map((choice) => {
				const toolCalls: ToolCall[] = [...choice.toolCalls.entries()]
					.sort(([left], [right]) => left - right)
					.map(([, toolCall]) => ({
						id: toolCall.id,
						type: toolCall.type,
						function: { name: toolCall.name, arguments: toolCall.arguments },
					}));
				return {
					index: choice.index,
					finish_reason: choice.finishReason ?? "",
					message: {
						role: choice.role,
						content: choice.content || toolCalls.length === 0 ? choice.content : null,
						...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
						...(choice.reasoningContent ? { reasoning_content: choice.reasoningContent } : {}),
						...(choice.thinkingBlocks.length > 0 ? { thinking_blocks: choice.thinkingBlocks } : {}),
						...(Object.keys(choice.providerSpecificFields).length > 0
							? { provider_specific_fields: choice.providerSpecificFields }
							: {}),
					},
				};
			}),
		...(state.usage ? { usage: state.usage } : {}),
	};
}

/**
 * 流式累积后构造完整响应，并为「上游流式未提供 usage」的场景补 estimatedCompletionTokens
 * 估算，保证非流式下游拿到的响应与非流式 completion 等价（含 usage）。
 * @param state
 * @param fallbackModel
 * @param streamResult
 */
export function finalizeStreamedCompletion(
	state: ChatStreamAccumulator,
	fallbackModel: string,
	streamResult: Record<string, unknown>,
): Record<string, unknown> {
	const response = buildAggregatedChatResponse(state, fallbackModel);
	if (response === undefined) {
		return streamResult;
	}
	if (!response.usage && state.estimatedCompletionTokens > 0) {
		response.usage = {
			prompt_tokens: 0,
			completion_tokens: state.estimatedCompletionTokens,
			total_tokens: state.estimatedCompletionTokens,
		};
	}
	const result = response as unknown as Record<string, unknown>;
	// 合并流式返回里的内部字段（_fallbackDepth/_spendInfo/_providerHeaders 等），保证 agent loop / 下游
	// 拿到和非流式 completion 等价的结果（含计费与追踪元数据，而非流式包装字段）。
	for (const [key, value] of Object.entries(streamResult)) {
		if (key.startsWith("_")) {
			result[key] = value;
		}
	}
	return result;
}
