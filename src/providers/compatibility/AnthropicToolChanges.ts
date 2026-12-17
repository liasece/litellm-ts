/**
 * Anthropic Messages「对话中途工具变更」的上游兼容降级。
 *
 * 原生 Anthropic 支持 `tool_addition`（内联 `tool_definition` 或引用已有工具的
 * `tool_reference`）与 `tool_removal`。已知缺口：
 * - DeepSeek Anthropic 端点只接受引用顶层 tools 的 `tool_addition.tool_reference`，
 *   内联 `tool_definition` 返回 422；`tool_removal` 不受支持。2026-12-17 生产请求
 *   7ad8bf47 的 422 即 `unknown variant tool_definition, expected tool_reference`。
 * - MiniMax Anthropic 端点完全不认识 `tool_addition`，2026-12-17 同一请求返回
 *   400 `unsupported content type 'tool_addition'`。
 *
 * 降级只用于声明了相应能力的出口（见 providers/DeepSeekProvider.ts 与
 * providers/MiniMaxProvider.ts）。两种降级都把内联定义移到顶层 tools：原本在
 * 会话中途才出现的工具会提前可用，这是有损的部分。没有能力声明的出口原样返回。
 */

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as JsonRecord) : undefined;
}

function toolNameOf(value: unknown): string | undefined {
	const record = asRecord(value);
	const name = record?.["name"];
	return typeof name === "string" && name.length > 0 ? name : undefined;
}

/** 降级方式；`reference` 保留引用语义，`strip` 适合完全不接受这两个块的出口。 */
export type AnthropicToolChangesCompatibility = "reference" | "strip";

/**
 * 把内联工具定义移到顶层 tools，并按兼容方式改写或删除块。
 *
 * - `reference`（DeepSeek）：补到顶层且带 `defer_loading: true`，把
 *   `tool_addition.tool_definition` 改成 `tool_addition.tool_reference`。
 * - `strip`（MiniMax）：补到顶层但不延迟加载；删除所有 tool_addition/tool_removal。
 *
 * 顶层已有同名工具时不再追加，避免重复定义；引用仍指向已有的那个。删除后为空的
 * system 消息一并删除。不做深层拷贝：未变更的块保持原对象，未命中的请求返回原 body。
 * @param body - Anthropic Messages 请求体
 * @param mode - 该上游的降级方式
 */
export function applyAnthropicToolChangeCompatibility(
	body: Record<string, unknown>,
	mode: AnthropicToolChangesCompatibility,
): Record<string, unknown> {
	const messages = body["messages"];
	if (!Array.isArray(messages)) {
		return body;
	}

	let tools: unknown[] | undefined = Array.isArray(body["tools"]) ? [...(body["tools"] as unknown[])] : undefined;
	const declaredNames = new Set<string>();
	for (const tool of tools ?? []) {
		const name = toolNameOf(tool);
		if (name !== undefined) {
			declaredNames.add(name);
		}
	}

	const addedToolIndexes: number[] = [];
	let toolsChanged = false;
	let changed = false;

	const addTool = (tool: unknown): void => {
		if (tools === undefined) {
			tools = [];
		}
		tools.push(tool);
		addedToolIndexes.push(tools.length - 1);
		toolsChanged = true;
		changed = true;
	};

	if (mode === "strip" && tools !== undefined) {
		// 删掉 tool_addition 之后，顶层被延迟加载的工具没有加载时机；让它们一开始就可用。
		for (let index = 0; index < tools.length; index++) {
			const tool = asRecord(tools[index]);
			if (tool === undefined || !("defer_loading" in tool)) {
				continue;
			}
			const copy = { ...tool };
			delete copy["defer_loading"];
			tools[index] = copy;
			toolsChanged = true;
			changed = true;
		}
	}

	const nextMessages: unknown[] = [];
	for (const rawMessage of messages) {
		const message = asRecord(rawMessage);
		const content = message?.["content"];
		if (message === undefined || message["role"] !== "system" || !Array.isArray(content)) {
			nextMessages.push(rawMessage);
			continue;
		}

		let messageChanged = false;
		const nextContent: unknown[] = [];
		for (const rawBlock of content) {
			const block = asRecord(rawBlock);
			const type = block?.["type"];

			if (type === "tool_addition" && mode === "reference") {
				const tool = asRecord(block?.["tool"]);
				const definition = asRecord(tool?.["definition"]);
				const name = definition === undefined ? undefined : toolNameOf(definition);
				if (tool?.["type"] === "tool_definition" && definition !== undefined && name !== undefined) {
					if (!declaredNames.has(name)) {
						const hoisted: JsonRecord = { ...definition, defer_loading: true };
						// 延迟加载的工具定义不能再带 cache_control；DeepSeek 也不使用该字段。
						delete hoisted["cache_control"];
						addTool(hoisted);
						declaredNames.add(name);
					}
					nextContent.push({ type: "tool_addition", tool: { type: "tool_reference", name: name } });
					messageChanged = true;
					changed = true;
					continue;
				}
				nextContent.push(rawBlock);
				continue;
			}

			if (type === "tool_addition" && mode === "strip") {
				const tool = asRecord(block?.["tool"]);
				const definition = asRecord(tool?.["definition"]);
				const name = definition === undefined ? undefined : toolNameOf(definition);
				if (tool?.["type"] === "tool_definition" && definition !== undefined && name !== undefined) {
					if (!declaredNames.has(name)) {
						const hoisted: JsonRecord = { ...definition };
						delete hoisted["defer_loading"];
						addTool(hoisted);
						declaredNames.add(name);
					}
				}
				messageChanged = true;
				changed = true;
				continue;
			}

			if (type === "tool_removal") {
				// 两个目标上游都不支持移除语义；没有等价字段可降级，只能丢弃。
				messageChanged = true;
				changed = true;
				continue;
			}

			nextContent.push(rawBlock);
		}

		if (!messageChanged) {
			nextMessages.push(rawMessage);
			continue;
		}
		if (nextContent.length > 0) {
			nextMessages.push({ ...message, content: nextContent });
		}
	}

	if (!changed) {
		return body;
	}

	if (mode === "reference" && tools !== undefined && addedToolIndexes.length > 0) {
		// DeepSeek 要求请求里至少有一个非延迟加载的工具；只在本来全都没有时才改第一个补入项。
		const allDeferred = tools.every((tool) => asRecord(tool)?.["defer_loading"] === true);
		if (allDeferred) {
			const firstIndex = addedToolIndexes[0];
			if (firstIndex !== undefined) {
				const firstAdded = asRecord(tools[firstIndex]);
				if (firstAdded !== undefined) {
					const copy = { ...firstAdded };
					delete copy["defer_loading"];
					tools[firstIndex] = copy;
					toolsChanged = true;
				}
			}
		}
	}

	const result: Record<string, unknown> = { ...body, messages: nextMessages };
	if (toolsChanged) {
		result["tools"] = tools;
	}
	return result;
}
