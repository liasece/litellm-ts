/**
 * Messages 上游 → Responses 入口的流式直转。
 *
 * 两种流的节奏完全不同。Messages 是「内容块生命周期」：message_start 开一条消息，随后按
 * content_block_start / content_block_delta / content_block_stop 推进每个块，块索引由上游给，
 * 最后 message_delta 带 stop_reason 与用量，message_stop 收尾。Responses 是「输出项生命周期」：
 * 先 response.created 与 response.in_progress，再对每个输出项发 output_item.added，正文走
 * output_text.delta、思考走 reasoning_summary_text.delta、函数调用先 added 再
 * function_call_arguments.delta，收尾时逐项 done，最后 response.completed 或 response.incomplete。
 * 所以这里必须维护输出项状态机，把上游的块事件翻译成入口的输出项事件。
 *
 * 消息结构方面，正文与思考各只对应一个输出项：上游可以来多个文本块，Responses 却只有一条
 * message（一个 content part）。旧管线在切换块类型时先关闭当前输出项，再为新的类型开一项，
 * 输出项序号与 ID 里的序号共用同一个计数器，这里必须保持一致，否则客户端按 ID 拼出来的顺序
 * 会和 output 数组对不上。
 *
 * 工具调用方面，Messages 的 tool_use 块在 start 时就带完整 id/name，参数用 input_json_delta
 * 分片；Responses 要求先 output_item.added 声明一项 in_progress，再逐片 delta，最后
 * function_call_arguments.done 与 output_item.done 一起收尾。上游有时不给 content_block_start
 * 而直接给 input_json_delta，这时要现场补一个 tool_call_start，并把调用 ID 生成出来，否则
 * Responses 的 added 帧就没有 call_id 可写。
 *
 * 思考方面，Messages 的 thinking 块用 thinking_delta 传正文、signature_delta 传签名；
 * Responses 的 reasoning 项只有 summary 正文能流式发，签名只能落在最终输出项的
 * encrypted_content 上，所以签名先累计、关闭 reasoning 项时才写出。只有签名没有正文时
 * 仍然要开 reasoning 项，因为那一项本身就是 encrypted_content 的载体。
 *
 * 用量与结束原因方面，Anthropic 在 message_start 给输入 token、在 message_delta 更新累计值，
 * 而 Responses 只在终止帧的 response.usage 里写最终值，因此这里只累计、不发用量的增量帧。
 * stop_reason 只关闭打开的项并记下原因，真正的 response.completed / response.incomplete 要等
 * flush 再发，因为上游可能把 usage 分片放在 message_stop 之后，提前发终止帧会丢用量。
 * 上游的 ping 在 Responses 里没有对应事件；上游的 error 要立刻发 response.failed 并停止，
 * 之后到达的事件一律忽略。
 *
 * 入口是 responses，不需要 chat 的 [DONE] 收尾，所以 includeDone 在这里没有作用；
 * 上游的字符串事件（如裸 [DONE]）也没有可对应的 Responses 事件，直接丢弃。
 */

import type { ProtocolEvent, StreamTranslator, StreamTranslatorFactory, TranslationContext } from "../../types";
import { numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId, toResponsesId } from "../../shared/ids";

/** 归一化后的结束原因；与 Responses 终止帧的分支一一对应。 */
type FinishReason = "stop" | "length" | "tool_calls" | "content_filter" | "error";

/** 正文输出项状态。 */
interface TextItemState {
	/** 输出项 ID。 */
	readonly itemId: string;
	/** 输出位置。 */
	readonly outputIndex: number;
	/** 内容索引。 */
	readonly contentIndex: number;
	/** 已累计文本。 */
	text: string;
}

/** 思考输出项状态。 */
interface ReasoningItemState {
	/** 输出项 ID。 */
	readonly itemId: string;
	/** 输出位置。 */
	readonly outputIndex: number;
	/** 已累计文本。 */
	text: string;
	/** 已累计签名。 */
	signature?: string;
}

/** 函数调用输出项状态。 */
interface ToolItemState {
	/** 输出项 ID。 */
	readonly itemId: string;
	/** 输出位置。 */
	readonly outputIndex: number;
	/** 调用 ID。 */
	readonly callId: string;
	/** 工具名。 */
	readonly name: string;
	/** 已累计参数。 */
	arguments: string;
}

/** 累计用量；与 Responses usage 字段一一对应。 */
interface UsageTotals {
	/** 输入 token 总数，含缓存命中与缓存写入。 */
	inputTokens: number;
	/** 输出 token。 */
	outputTokens: number;
	/** 总 token。 */
	totalTokens: number;
	/** 缓存命中 token。 */
	cachedTokens?: number;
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
 * 读取一条用量分片并并入已有累计值。
 *
 * 字段取较大值而不是覆盖：Anthropic 的 message_start 先给输入 token，message_delta 再给一次
 * 最终值，分片之间还可能缺字段，覆盖会让早到的较大值被后来的 0 冲掉。总 token 同样取最大值，
 * 因为它并不等于「最大输入 + 最大输出」，两个最大值可能来自不同的分片。
 * @param current - 已累计用量
 * @param usage - 本片的 usage 对象
 */
function mergeUsage(current: UsageTotals | undefined, usage: Record<string, unknown> | undefined): UsageTotals | undefined {
	if (usage === undefined) {
		return current;
	}
	const input = numberAt(usage, "input_tokens") ?? 0;
	const output = numberAt(usage, "output_tokens") ?? 0;
	const cached = numberAt(usage, "cache_read_input_tokens");
	const created = numberAt(usage, "cache_creation_input_tokens");
	const next: UsageTotals = {
		inputTokens: input + (cached ?? 0) + (created ?? 0),
		outputTokens: output,
		totalTokens: input + (cached ?? 0) + (created ?? 0) + output,
		...(cached === undefined ? {} : { cachedTokens: cached }),
	};
	if (current === undefined) {
		return next;
	}
	const inputTokens = Math.max(current.inputTokens, next.inputTokens);
	const outputTokens = Math.max(current.outputTokens, next.outputTokens);
	return {
		inputTokens: inputTokens,
		outputTokens: outputTokens,
		totalTokens: Math.max(current.totalTokens, next.totalTokens, inputTokens + outputTokens),
		...(current.cachedTokens === undefined && next.cachedTokens === undefined
			? {}
			: { cachedTokens: Math.max(current.cachedTokens ?? 0, next.cachedTokens ?? 0) }),
	};
}

/**
 * 创建 Messages → Responses 的有状态流式转换器。
 * @param context - 模型映射上下文
 */
export const createStreamConverter: StreamTranslatorFactory = (context: TranslationContext): StreamTranslator => {
	let responseId = "";
	let model = "";
	let createdAt = 0;
	let sequence = 0;
	let started = false;
	let terminal = false;
	let textItem: TextItemState | undefined;
	let reasoningItem: ReasoningItemState | undefined;
	const toolItems = new Map<number, ToolItemState>();
	const closedToolIndexes = new Set<number>();
	const outputItems = new Map<number, Record<string, unknown>>();
	const toolIndexByBlock = new Map<number, number>();
	const blockTypes = new Map<number, "text" | "thinking" | "tool">();
	let usage: UsageTotals | undefined;
	let nextOutputIndex = 0;
	let nextToolIndex = 0;
	let finishReason: FinishReason | undefined;
	let finished = false;
	let sawToolCall = false;

	/**
	 * 补齐响应身份；上游没给 ID 时现场生成，保证后续输出项 ID 都有稳定前缀。
	 */
	const ensureIdentity = (): void => {
		if (responseId.length === 0) {
			responseId = generateId("resp");
		}
		if (model.length === 0) {
			model = context.model;
		}
		if (createdAt === 0) {
			createdAt = Math.floor(Date.now() / 1000);
		}
	};

	/**
	 * 组装一条 Responses SSE 事件，并顺带递增序号。
	 * @param type - 事件名
	 * @param payload - 事件载荷
	 */
	const event = (type: string, payload: Record<string, unknown>): ProtocolEvent => {
		const frame: ProtocolEvent = {
			event: type,
			data: { type: type, sequence_number: sequence++, ...payload },
		};
		return frame;
	};

	/**
	 * 组装响应快照；output 按输出位置升序排列。
	 * @param status - 响应状态
	 * @param error - 错误载荷或 null
	 */
	const responseObject = (status: string, error: Record<string, unknown> | null): Record<string, unknown> => {
		const output = [...outputItems.entries()].sort(([left], [right]) => left - right).map(([, item]) => item);
		return {
			id: responseId,
			object: "response",
			created_at: createdAt,
			completed_at: status === "completed" ? Math.floor(Date.now() / 1000) : null,
			status: status,
			error: error,
			incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null,
			instructions: null,
			model: model,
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
			usage:
				usage === undefined
					? null
					: {
							input_tokens: usage.inputTokens,
							input_tokens_details: { cached_tokens: usage.cachedTokens ?? 0 },
							output_tokens: usage.outputTokens,
							output_tokens_details: { reasoning_tokens: 0 },
							total_tokens: usage.totalTokens,
						},
			user: null,
			metadata: {},
		};
	};

	/**
	 * 发开场的两帧；只在第一次需要时发一次，保证所有分支的起点一致。
	 */
	const startFrames = (): ProtocolEvent[] => {
		if (started) {
			return [];
		}
		started = true;
		ensureIdentity();
		return [
			event("response.created", { response: responseObject("in_progress", null) }),
			event("response.in_progress", { response: responseObject("in_progress", null) }),
		];
	};

	/**
	 * 确保正文输出项存在，返回需要补发的 added 帧。
	 */
	const ensureTextItem = (): ProtocolEvent[] => {
		if (textItem !== undefined) {
			return [];
		}
		const outputIndex = nextOutputIndex++;
		const itemId = `${responseId}_message_${outputIndex}`;
		textItem = { itemId: itemId, outputIndex: outputIndex, contentIndex: 0, text: "" };
		outputItems.set(outputIndex, {
			id: itemId,
			type: "message",
			status: "in_progress",
			role: "assistant",
			content: [],
		});
		return [
			event("response.output_item.added", {
				output_index: outputIndex,
				item: { id: itemId, type: "message", status: "in_progress", role: "assistant", content: [] },
			}),
			event("response.content_part.added", {
				item_id: itemId,
				output_index: outputIndex,
				content_index: 0,
				part: { type: "output_text", annotations: [], logprobs: [], text: "" },
			}),
		];
	};

	/**
	 * 关闭正文输出项；正文在 Responses 里只有一个 content part，所以 done 帧一次性写全量文本。
	 */
	const closeTextItem = (): ProtocolEvent[] => {
		const item = textItem;
		if (item === undefined) {
			return [];
		}
		textItem = undefined;
		const content = [{ type: "output_text", annotations: [], logprobs: [], text: item.text }];
		outputItems.set(item.outputIndex, {
			id: item.itemId,
			type: "message",
			status: "completed",
			role: "assistant",
			content: content,
		});
		return [
			event("response.output_text.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				content_index: item.contentIndex,
				text: item.text,
				logprobs: [],
			}),
			event("response.content_part.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				content_index: item.contentIndex,
				part: { type: "output_text", annotations: [], logprobs: [], text: item.text },
			}),
			event("response.output_item.done", {
				output_index: item.outputIndex,
				item: {
					id: item.itemId,
					type: "message",
					status: "completed",
					role: "assistant",
					content: content,
				},
			}),
		];
	};

	/**
	 * 确保思考输出项存在，返回需要补发的 added 帧。
	 */
	const ensureReasoningItem = (): ProtocolEvent[] => {
		if (reasoningItem !== undefined) {
			return [];
		}
		const outputIndex = nextOutputIndex++;
		const itemId = `${responseId}_reasoning_${outputIndex}`;
		reasoningItem = { itemId: itemId, outputIndex: outputIndex, text: "" };
		outputItems.set(outputIndex, { id: itemId, type: "reasoning", status: "in_progress", summary: [] });
		return [
			event("response.output_item.added", {
				output_index: outputIndex,
				item: { id: itemId, type: "reasoning", status: "in_progress", summary: [] },
			}),
			event("response.reasoning_summary_part.added", {
				item_id: itemId,
				output_index: outputIndex,
				summary_index: 0,
				part: { type: "summary_text", text: "" },
			}),
		];
	};

	/**
	 * 关闭思考输出项，把累计签名写成 encrypted_content。
	 */
	const closeReasoningItem = (): ProtocolEvent[] => {
		const item = reasoningItem;
		if (item === undefined) {
			return [];
		}
		reasoningItem = undefined;
		const summary = [{ type: "summary_text", text: item.text }];
		const signature = item.signature === undefined ? {} : { encrypted_content: item.signature };
		outputItems.set(item.outputIndex, {
			id: item.itemId,
			type: "reasoning",
			status: "completed",
			summary: summary,
			...signature,
		});
		return [
			event("response.reasoning_summary_text.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				summary_index: 0,
				text: item.text,
			}),
			event("response.reasoning_summary_part.done", {
				item_id: item.itemId,
				output_index: item.outputIndex,
				summary_index: 0,
				part: { type: "summary_text", text: item.text },
			}),
			event("response.output_item.done", {
				output_index: item.outputIndex,
				item: {
					id: item.itemId,
					type: "reasoning",
					status: "completed",
					summary: summary,
					...signature,
				},
			}),
		];
	};

	/**
	 * 关闭一个函数调用输出项；重复关闭直接返回空。
	 * @param index - 工具序号
	 */
	const closeToolItem = (index: number): ProtocolEvent[] => {
		const state = toolItems.get(index);
		if (state === undefined || closedToolIndexes.has(index)) {
			return [];
		}
		closedToolIndexes.add(index);
		const item = {
			id: state.itemId,
			type: "function_call",
			status: "completed",
			call_id: state.callId,
			name: state.name,
			arguments: state.arguments,
		};
		outputItems.set(state.outputIndex, item);
		return [
			event("response.function_call_arguments.done", {
				item_id: state.itemId,
				output_index: state.outputIndex,
				arguments: state.arguments,
			}),
			event("response.output_item.done", { output_index: state.outputIndex, item: item }),
		];
	};

	/**
	 * 关闭当前所有打开的输出项，保证 done 帧顺序稳定。
	 */
	const closeAll = (): ProtocolEvent[] => [
		...closeReasoningItem(),
		...closeTextItem(),
		...[...toolItems.keys()].flatMap((index) => closeToolItem(index)),
	];

	/**
	 * 发终止帧；reason 决定 completed 还是 incomplete。
	 * @param reason - 结束原因
	 */
	const terminalFrame = (reason: FinishReason): ProtocolEvent => {
		ensureIdentity();
		const status = reason === "length" || reason === "content_filter" ? "incomplete" : "completed";
		return event(status === "incomplete" ? "response.incomplete" : "response.completed", {
			response: responseObject(status, null),
		});
	};

	/**
	 * 开一个函数调用输出项。
	 * @param toolIndex - 工具序号
	 * @param id - 调用 ID
	 * @param name - 工具名
	 */
	const openToolItem = (toolIndex: number, id: string, name: string): ProtocolEvent[] => {
		const frames = [...startFrames(), ...closeReasoningItem(), ...closeTextItem()];
		const outputIndex = nextOutputIndex++;
		const itemId = `${responseId}_function_${outputIndex}`;
		toolItems.set(toolIndex, { itemId: itemId, outputIndex: outputIndex, callId: id, name: name, arguments: "" });
		outputItems.set(outputIndex, {
			id: itemId,
			type: "function_call",
			status: "in_progress",
			call_id: id,
			name: name,
			arguments: "",
		});
		frames.push(
			event("response.output_item.added", {
				output_index: outputIndex,
				item: { id: itemId, type: "function_call", status: "in_progress", call_id: id, name: name, arguments: "" },
			}),
		);
		return frames;
	};

	/**
	 * 解码一条上游事件并编码成入口事件。
	 * @param upstream - 上游事件
	 */
	const push = (upstream: ProtocolEvent): ProtocolEvent[] => {
		if (terminal || typeof upstream.data === "string") {
			return [];
		}
		const payload = upstream.data;
		const type = stringAt(payload, "type") ?? upstream.event ?? "";
		const frames: ProtocolEvent[] = [];
		switch (type) {
			case "message_start": {
				if (started) {
					break;
				}
				const message = recordAt(payload, "message");
				responseId = toResponsesId(stringAt(message, "id") ?? generateId("msg"));
				model = context.model;
				createdAt = Math.floor(Date.now() / 1000);
				usage = mergeUsage(usage, recordAt(message, "usage"));
				frames.push(...startFrames());
				break;
			}
			case "content_block_start": {
				const index = numberAt(payload, "index") ?? 0;
				const block = recordAt(payload, "content_block") ?? {};
				const blockType = stringAt(block, "type");
				if (blockType === "tool_use") {
					sawToolCall = true;
					const toolIndex = nextToolIndex++;
					toolIndexByBlock.set(index, toolIndex);
					blockTypes.set(index, "tool");
					frames.push(...openToolItem(toolIndex, stringAt(block, "id") ?? generateId("toolu"), stringAt(block, "name") ?? ""));
					const input = block["input"];
					if (input !== null && typeof input === "object" && Object.keys(input).length > 0) {
						const state = toolItems.get(toolIndex);
						if (state !== undefined) {
							const delta = JSON.stringify(input);
							state.arguments += delta;
							frames.push(
								event("response.function_call_arguments.delta", {
									item_id: state.itemId,
									output_index: state.outputIndex,
									delta: delta,
								}),
							);
						}
					}
					break;
				}
				const startText = stringAt(block, "text");
				if (startText !== undefined && startText.length > 0) {
					blockTypes.set(index, "text");
					frames.push(...startFrames(), ...ensureTextItem());
					textItem!.text += startText;
					frames.push(
						event("response.output_text.delta", {
							item_id: textItem!.itemId,
							output_index: textItem!.outputIndex,
							content_index: textItem!.contentIndex,
							delta: startText,
							logprobs: [],
						}),
					);
					break;
				}
				if (blockType === "thinking") {
					blockTypes.set(index, "thinking");
					const thinking = stringAt(block, "thinking");
					const signature = stringAt(block, "signature");
					if ((thinking !== undefined && thinking.length > 0) || (signature !== undefined && signature.length > 0)) {
						frames.push(...startFrames(), ...ensureReasoningItem());
						if (thinking !== undefined && thinking.length > 0) {
							reasoningItem!.text += thinking;
							frames.push(
								event("response.reasoning_summary_text.delta", {
									item_id: reasoningItem!.itemId,
									output_index: reasoningItem!.outputIndex,
									summary_index: 0,
									delta: thinking,
								}),
							);
						}
						if (signature !== undefined && signature.length > 0) {
							reasoningItem!.signature = `${reasoningItem!.signature ?? ""}${signature}`;
						}
					}
					break;
				}
				blockTypes.set(index, "text");
				break;
			}
			case "content_block_delta": {
				const index = numberAt(payload, "index") ?? 0;
				const delta = recordAt(payload, "delta") ?? {};
				switch (stringAt(delta, "type")) {
					case "text_delta": {
						const text = stringAt(delta, "text");
						if (text !== undefined && text.length > 0) {
							frames.push(...startFrames(), ...ensureTextItem());
							textItem!.text += text;
							frames.push(
								event("response.output_text.delta", {
									item_id: textItem!.itemId,
									output_index: textItem!.outputIndex,
									content_index: textItem!.contentIndex,
									delta: text,
									logprobs: [],
								}),
							);
						}
						break;
					}
					case "thinking_delta": {
						const thinking = stringAt(delta, "thinking");
						if (thinking !== undefined && thinking.length > 0) {
							frames.push(...startFrames(), ...ensureReasoningItem());
							reasoningItem!.text += thinking;
							frames.push(
								event("response.reasoning_summary_text.delta", {
									item_id: reasoningItem!.itemId,
									output_index: reasoningItem!.outputIndex,
									summary_index: 0,
									delta: thinking,
								}),
							);
						}
						break;
					}
					case "signature_delta": {
						const signature = stringAt(delta, "signature");
						if (signature !== undefined && signature.length > 0) {
							frames.push(...startFrames(), ...ensureReasoningItem());
							reasoningItem!.signature = `${reasoningItem!.signature ?? ""}${signature}`;
						}
						break;
					}
					case "input_json_delta": {
						let toolIndex = toolIndexByBlock.get(index);
						if (toolIndex === undefined) {
							// 上游跳过 content_block_start 直接给参数时，补一个带新 ID 的调用项。
							sawToolCall = true;
							toolIndex = nextToolIndex++;
							toolIndexByBlock.set(index, toolIndex);
							blockTypes.set(index, "tool");
							frames.push(...openToolItem(toolIndex, generateId("toolu"), ""));
						}
						const partial = stringAt(delta, "partial_json");
						const state = toolItems.get(toolIndex);
						if (partial !== undefined && partial.length > 0 && state !== undefined) {
							state.arguments += partial;
							frames.push(
								event("response.function_call_arguments.delta", {
									item_id: state.itemId,
									output_index: state.outputIndex,
									delta: partial,
								}),
							);
						}
						break;
					}
					default:
						break;
				}
				break;
			}
			case "content_block_stop": {
				const index = numberAt(payload, "index") ?? 0;
				if (blockTypes.get(index) === "tool") {
					const toolIndex = toolIndexByBlock.get(index);
					if (toolIndex !== undefined) {
						frames.push(...closeToolItem(toolIndex));
					}
				}
				blockTypes.delete(index);
				break;
			}
			case "message_delta": {
				usage = mergeUsage(usage, recordAt(payload, "usage"));
				const delta = recordAt(payload, "delta");
				const stopReason = stringAt(delta, "stop_reason");
				if (stopReason !== undefined && !finished) {
					finished = true;
					const mapped = finishFromAnthropic(stopReason);
					// 有工具调用时结束原因升级为 tool_calls，但截断与安全拒绝优先。
					finishReason = sawToolCall && mapped !== "length" && mapped !== "content_filter" ? "tool_calls" : mapped;
					frames.push(...startFrames(), ...closeAll());
				}
				break;
			}
			case "message_stop": {
				if (!finished) {
					finished = true;
					finishReason = "stop";
					frames.push(...startFrames(), ...closeAll());
				}
				break;
			}
			case "ping":
				break;
			case "error": {
				const error = recordAt(payload, "error");
				frames.push(...startFrames(), ...closeReasoningItem(), ...closeTextItem());
				frames.push(
					event("response.failed", {
						response: responseObject("failed", {
							code: stringAt(error, "type") ?? "api_error",
							message: stringAt(error, "message") ?? "上游流式响应失败",
						}),
					}),
				);
				terminal = true;
				break;
			}
			default:
				break;
		}
		return frames;
	};

	/**
	 * 冲刷终止帧。
	 *
	 * 上游结束后必须补一条 response.completed 或 response.incomplete，否则客户端会一直等；
	 * 这里顺带关闭可能残留的输出项（比如上游没发 content_block_stop 就结束了）。
	 */
	const flush = (): ProtocolEvent[] => {
		if (terminal) {
			return [];
		}
		const frames = [...startFrames(), ...closeAll(), terminalFrame(finishReason ?? "stop")];
		terminal = true;
		return frames;
	};

	return { push: push, flush: flush };
};
