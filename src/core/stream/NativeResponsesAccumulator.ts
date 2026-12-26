/**
 * 原生 Responses 协议流的中间响应累积器。
 *
 * 透传端点与兼容端点共用同一份累积逻辑：只有这样才能保证"进行中看到的形状"与
 * "最终落库的形状"一致，日志详情页不必为两条路径各写一套渲染。
 */

import { hasSemanticStreamOutput } from "./StreamSemantics";

/**
 * 判断值是否为非数组对象。
 * @param value - 任意待判定值
 */
export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Some providers send a complete item without deltas. Its content is observable on the
 * wire just like a delta; an empty item, lifecycle event or usage summary has no TTFT.
 * 分类语义统一由 `StreamSemantics` 提供，这里不维护第二份事件名单。
 * @param event - Responses event written to an HTTP or WebSocket client
 */
export function hasNativeResponsesContent(event: Record<string, unknown>): boolean {
	return hasSemanticStreamOutput(event);
}

/**
 * 累积标准 output item 结构，供流式进行中的 checkpoint 产出可展示的部分 response。
 *
 * 对齐 CLIProxy `extractNativeResponse` 的 partial 思路，但事件级累积不依赖整段原始
 * SSE（长流会被截断），因此进行中与终态都能拿到同一套 output item。
 */
export class NativeResponsesAccumulator {
	private _id?: string;
	private _model?: string;
	private readonly _output = new Map<number, Record<string, unknown>>();
	private _usage: Record<string, unknown> | undefined;
	/** 上游终态事件里的完整响应；审计行按它保存真实上游响应，而不是下游映射结果。 */
	private _finalResponse: Record<string, unknown> | undefined;

	/**
	 * 吃进一条 Responses SSE 事件。
	 * @param event - 已解析的事件负载
	 */
	accumulate(event: Record<string, unknown>): void {
		const type = typeof event["type"] === "string" ? event["type"] : "";
		if (type === "response.created" || type === "response.in_progress") {
			const response = asResponseRecord(event["response"]);
			if (response) {
				this._id ??= typeof response["id"] === "string" ? response["id"] : undefined;
				this._model ??= typeof response["model"] === "string" ? response["model"] : undefined;
				if (Array.isArray(response["output"])) {
					response["output"].forEach((item, index) => {
						if (isRecord(item)) {
							mergeOutputItem(this._output, structuredClone(item), index);
						}
					});
				}
			}
		} else if (type === "response.output_item.done") {
			const item = asResponseRecord(event["item"]);
			if (item) {
				mergeOutputItem(this._output, structuredClone(item), event["output_index"]);
			}
		} else if (type === "response.output_text.delta" || type === "response.output_text.done") {
			this._accumulateText(event, "output_text");
		} else if (type === "response.reasoning_text.delta" || type === "response.reasoning_text.done") {
			this._accumulateText(event, "reasoning_text");
		} else if (type === "response.reasoning_summary_text.delta" || type === "response.reasoning_summary_text.done") {
			this._accumulateText(event, "summary_text");
		} else if (type === "response.completed" || type === "response.incomplete" || type === "response.failed") {
			const response = asResponseRecord(event["response"]);
			if (response) {
				// 失败帧常常只带占位项。流中实际输出独立保留，供失败详情与终态合并。
				this._finalResponse = structuredClone(response);
				this._id = typeof response["id"] === "string" ? response["id"] : this._id;
				this._model = typeof response["model"] === "string" ? response["model"] : this._model;
				const usage = asResponseRecord(response["usage"]);
				if (usage) {
					this._usage = structuredClone(usage);
				}
			}
		}
	}

	/**
	 * 同一条流可以先后输出多段推理与正文。按 item 和分段定位，不让先完成的项掩盖后续增量。
	 * @param event - 增量或对应的完成事件
	 * @param partType - Responses 输出分段类型
	 */
	private _accumulateText(event: Record<string, unknown>, partType: "output_text" | "reasoning_text" | "summary_text"): void {
		const text = event["delta"] ?? event["text"];
		if (typeof text !== "string" || !text) {
			return;
		}
		const type = partType === "output_text" ? "message" : "reasoning";
		const id = event["item_id"];
		const index = outputIndex(this._output, type, id, event["output_index"]);
		const item = this._output.get(index) ?? {
			type: type,
			status: "in_progress",
			...(typeof id === "string" ? { id: id } : {}),
			...(type === "message" ? { role: "assistant" } : {}),
		};
		const field = partType === "summary_text" ? "summary" : "content";
		const parts = Array.isArray(item[field]) ? [...item[field]] : [];
		const position = event[partType === "summary_text" ? "summary_index" : "content_index"];
		const partIndex =
			typeof position === "number" && Number.isSafeInteger(position) && position >= 0 ? Math.min(position, parts.length) : 0;
		const part = asResponseRecord(parts[partIndex]);
		const previous = typeof part?.["text"] === "string" ? part["text"] : "";
		parts[partIndex] = { ...part, type: partType, text: event["delta"] === undefined ? text : previous + text };
		this._output.set(index, { ...item, [field]: parts });
	}

	/**
	 * 失败详情同时保留终态错误和流里已写出的内容。原始终态单独留给审计。
	 * @param terminal - 上游失败终态或网关为中断生成的失败响应
	 */
	failureSnapshot(terminal: Record<string, unknown>): Record<string, unknown> {
		if (this._output.size === 0) {
			return terminal;
		}
		const output = new Map(this._output);
		if (Array.isArray(terminal["output"])) {
			terminal["output"].forEach((item, index) => {
				if (isRecord(item)) {
					mergeOutputItem(output, item, index);
				}
			});
		}
		return { ...terminal, output: orderedItems(output) };
	}

	/**
	 * 上游终态事件携带的完整响应对象。
	 *
	 * 用于把「实际收到的上游响应」写进内部调用的审计行；映射成 chat 的 `snapshot()`
	 * 是网关内部视图，不能当作上游响应保存。
	 */
	finalResponse(): Record<string, unknown> | undefined {
		return this._finalResponse === undefined ? undefined : structuredClone(this._finalResponse);
	}

	/**
	 * 产出当前可展示的部分响应；尚无任何内容时返回 null。
	 */
	snapshot(): Record<string, unknown> | null {
		const terminalOutput = this._finalResponse?.["output"];
		let items = this._output;
		if (Array.isArray(terminalOutput)) {
			// 此快照还供能力循环执行工具。终态只允许补回文字，不能补回已被上游省略的工具。
			const completed = terminalOutput.filter(isRecord).map((item) => structuredClone(item));
			items = new Map(completed.entries());
			for (const [index, item] of this._output) {
				if (item["type"] === "message" || item["type"] === "reasoning") {
					const position = outputIndex(items, item["type"], item["id"], index);
					const terminal = items.get(position);
					items.set(position, terminal ? mergeParts(item, terminal) : item);
				}
			}
		}
		if (this._id === undefined && this._model === undefined && items.size === 0) {
			return null;
		}
		return {
			id: this._id ?? "",
			object: "response",
			status: "in_progress",
			model: this._model,
			output: orderedItems(items),
			usage: this._usage ?? null,
		};
	}
}

/**
 * 没有增量的输出项可能在其他项之后完成。按协议下标排序，避免给跳号的增量填空项。
 * @param output - 已接收的输出
 */
function orderedItems(output: Map<number, Record<string, unknown>>): Record<string, unknown>[] {
	return [...output].sort(([a], [b]) => a - b).map(([, item]) => item);
}

/**
 * 有的失败终态仅包含最后一项，数组下标可能变化，优先匹配稳定的 item id。
 * @param output - 已接收的输出
 * @param type - 输出类型
 * @param id - 输出标识
 * @param index - 协议中的位置
 */
function outputIndex(output: Map<number, Record<string, unknown>>, type: unknown, id: unknown, index: unknown): number {
	const position = typeof index === "number" && Number.isSafeInteger(index) && index >= 0 ? index : undefined;
	const current = position === undefined ? undefined : output.get(position);
	if (position !== undefined && current && current["type"] === type && (id === undefined || current["id"] === id)) {
		return position;
	}
	let next = 0;
	for (const [key, item] of output) {
		if (typeof id === "string" && item["id"] === id) {
			return key;
		}
		if (
			position === undefined &&
			item["type"] === type &&
			item["status"] === "in_progress" &&
			(id === undefined || item["id"] === undefined)
		) {
			return key;
		}
		next = Math.max(next, key + 1);
	}
	if (position !== undefined && (!current || (current["type"] === type && current["id"] === undefined))) {
		return position;
	}
	return next;
}

/**
 * @param output - 已接收的输出
 * @param item - 完成事件或终态中的输出项
 * @param index - 协议中的位置
 */
function mergeOutputItem(output: Map<number, Record<string, unknown>>, item: Record<string, unknown>, index: unknown): void {
	const position = outputIndex(output, item["type"], item["id"], index);
	const previous = output.get(position);
	output.set(position, previous ? mergeParts(previous, item) : item);
}

/**
 * 完成事件可能只有部分分段，空占位或较短的文本前缀不能覆盖已经观察到的增量。
 * @param previous - 已接收的输出项
 * @param item - 完成事件或终态中的输出项
 */
function mergeParts(previous: Record<string, unknown>, item: Record<string, unknown>): Record<string, unknown> {
	const merged = { ...previous, ...item };
	for (const field of ["content", "summary"]) {
		const before = previous[field];
		const after = item[field];
		if (!Array.isArray(before)) {
			continue;
		}
		if (!Array.isArray(after)) {
			merged[field] = before;
			continue;
		}
		const parts = [...before];
		after.forEach((part, i) => {
			const prior = asResponseRecord(before[i]);
			const text = prior?.["text"];
			if (typeof text === "string" && isRecord(part) && (typeof part["text"] !== "string" || text.startsWith(part["text"]))) {
				parts[i] = { ...part, text: text };
			} else {
				parts[i] = part;
			}
		});
		merged[field] = parts;
	}
	return merged;
}

/**
 * 把任意值收窄为对象记录。
 * @param value - 任意待收窄值
 */
export function asResponseRecord(value: unknown): Record<string, unknown> | undefined {
	return isRecord(value) ? value : undefined;
}
