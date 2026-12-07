/**
 * chat → responses 请求转换。
 *
 * 两边对「一次对话」的组织方式不同，这是本文件全部复杂度的来源。chat 用一条消息一个
 * role 的扁平数组表达历史，工具结果还是 tool 角色消息，系统提示可以是任意一条消息；
 * responses 把系统提示提到顶层 instructions，把历史摊平成 input 项数组，函数调用和函数
 * 结果各自成为 function_call / function_call_output 项。因此转换不是逐条消息搬字段，而是
 * 「一条 chat 消息可能展开成多个 input 项」：assistant 的思考先变成 reasoning 项，正文、
 * 图片、文件各自变成独立的 message 项，工具调用最后变成 function_call 项。system/developer
 * 消息只保留文本并并入 instructions，因为 responses 的系统提示只有文本形态，塞图片进去
 * 上游也不会接受，这个丢弃是旧管线就有的取舍。
 *
 * 工具调用方面，chat 的 tool_calls[].id 里可能内嵌 Gemini thoughtSignature（走网关时被附加
 * 在 ID 末尾），responses 的 function_call 没有签名字段，所以这里按分隔符拆掉后缀只保留
 * 裸 ID；函数结果按 chat 的 tool_call_id 对应回 function_call_output，找不到对应调用的结果
 * 会被上游拒绝，只能降级成 user 消息，这也是沿用旧行为。工具定义两边都是 JSON Schema，
 * 差异只在包装层级（chat 包在 function 里）和 responses 必须有 parameters，缺省时补空对象。
 *
 * 思考方面，chat 入口只有 reasoning_content / reasoning_details / thinking_blocks 这类
 * 自由文本，responses 的 reasoning 项还带 encrypted_content 签名；入口没有签名可带，所以
 * 只写 summary 文本，不回放加密内容。
 *
 * 用量与结束原因只出现在响应方向，请求侧不涉及；请求侧需要取舍的是 chat 的一批 OpenAI
 * 专有采样参数（stop、n、seed、presence/frequency penalty、logit_bias、top_k、logprobs 等）
 * 在 responses 里没有对应字段，只能丢弃。反过来 responses 的 store / truncation / include /
 * text.verbosity 在 chat 里没有来源，因此不会出现。这些丢弃与新增都和旧管线一致。
 */

import { arrayAt, asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { isStrictJsonSchemaCompatible, stringifyArguments, truncateOpenAIUser } from "../../shared/json";
import { splitThoughtSignature } from "../../shared/thoughtSignature";
import type { RequestTranslator, TranslationContext } from "../../types";

/** Responses 结构化输出缺名时补的稳定名称；上游要求 text.format.name 必填。 */
const DEFAULT_RESPONSES_FORMAT_NAME = "structured_output";

/**
 * 把 Anthropic 风格的思考 token 预算换算成 responses 的 effort 档位。
 *
 * 旧管线在规范化层做这个映射，这里直接内联同样的阈值，保证换算结果不变。
 * @param budget - 思考 token 预算
 */
function budgetToEffort(budget: number): string {
	if (budget <= 1024) {
		return "minimal";
	}
	if (budget <= 2048) {
		return "low";
	}
	if (budget <= 8192) {
		return "medium";
	}
	return "high";
}

/**
 * 把 chat 的 content 字段翻译成 responses 的用户侧内容项。
 *
 * 返回值同时给出文本拼接结果，因为 tool 消息的 function_call_output 在只有单段文本时
 * 要用字符串而不是内容数组。
 * @param content - 消息的 content 字段
 */
function convertContent(content: unknown): { items: Record<string, unknown>[]; text: string } {
	const items: Record<string, unknown>[] = [];
	let text = "";
	const appendText = (value: string): void => {
		items.push({ type: "input_text", text: value });
		text += value;
	};
	if (typeof content === "string") {
		if (content.length > 0) {
			appendText(content);
		}
		return { items: items, text: text };
	}
	if (!Array.isArray(content)) {
		return { items: items, text: text };
	}
	for (const raw of content) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				appendText(raw);
			}
			continue;
		}
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		switch (stringAt(part, "type")) {
			case "text":
			case "input_text":
			case "output_text": {
				const value = stringAt(part, "text");
				if (value !== undefined && value.length > 0) {
					appendText(value);
				}
				break;
			}
			case "image_url":
			case "image": {
				const imageUrl = part["image_url"];
				const image = asRecord(imageUrl);
				const url = typeof imageUrl === "string" ? imageUrl : (stringAt(image, "url") ?? stringAt(part, "url"));
				if (url !== undefined && url.length > 0) {
					const detail = stringAt(image, "detail") ?? stringAt(part, "detail");
					items.push({
						type: "input_image",
						image_url: url,
						...(detail === undefined ? {} : { detail: detail }),
					});
				}
				break;
			}
			case "file": {
				const file = recordAt(part, "file") ?? part;
				const data = stringAt(file, "file_data", "data");
				const fileId = stringAt(file, "file_id");
				const filename = stringAt(file, "filename", "name");
				if (data !== undefined) {
					items.push({ type: "input_file", file_data: data, ...(filename === undefined ? {} : { filename: filename }) });
				} else if (fileId !== undefined) {
					items.push({ type: "input_file", file_id: fileId, ...(filename === undefined ? {} : { filename: filename }) });
				}
				break;
			}
			case "refusal": {
				const value = stringAt(part, "refusal", "text");
				if (value !== undefined && value.length > 0) {
					// responses 没有独立的拒答内容类型，用户侧只能当普通输入文本送上去。
					items.push({ type: "input_text", text: value });
				}
				break;
			}
			case "input_audio":
			case "audio":
				break;
			default: {
				const value = stringAt(part, "text");
				if (value !== undefined && value.length > 0) {
					appendText(value);
				}
			}
		}
	}
	return { items: items, text: text };
}

/**
 * 收集 system/developer 消息里能进 instructions 的文本片段。
 *
 * responses 的 instructions 只有字符串形态，所以图片、文件和拒答片段都丢掉。
 * @param content - 消息的 content 字段
 * @param texts - 收集文本的输出数组
 */
function appendSystemTexts(content: unknown, texts: string[]): void {
	if (typeof content === "string") {
		if (content.length > 0) {
			texts.push(content);
		}
		return;
	}
	if (!Array.isArray(content)) {
		return;
	}
	for (const raw of content) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				texts.push(raw);
			}
			continue;
		}
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		switch (stringAt(part, "type")) {
			case "image_url":
			case "image":
			case "file":
			case "refusal":
			case "input_audio":
			case "audio":
				break;
			default: {
				const value = stringAt(part, "text");
				if (value !== undefined && value.length > 0) {
					texts.push(value);
				}
			}
		}
	}
}

/**
 * 把 assistant 消息里的思考文本翻译成 reasoning 项。
 *
 * chat 有 reasoning_content、reasoning_details 与 thinking_blocks 三种来源，其中后两者
 * 可以同时出现；旧管线按「直接字段优先、details 次之、blocks 去重追加」的顺序合并成
 * thinking 片段，这里保持同样的优先级与顺序。
 * @param message - assistant 消息
 * @param input - 目标 input 项数组
 */
function appendAssistantReasoning(message: Record<string, unknown>, input: Record<string, unknown>[]): void {
	const texts: string[] = [];
	const direct = stringAt(message, "reasoning_content", "reasoning", "thinking");
	if (direct !== undefined && direct.length > 0) {
		texts.push(direct);
	} else {
		const details = arrayAt(message, "reasoning_details");
		if (details !== undefined) {
			const detailTexts: string[] = [];
			for (const item of details) {
				const record = asRecord(item);
				const value = stringAt(record, "text", "content");
				if (value !== undefined && value.length > 0) {
					detailTexts.push(value);
				}
			}
			if (detailTexts.length > 0) {
				texts.push(detailTexts.join(""));
			}
		}
	}
	for (const block of asRecordArray(message["thinking_blocks"])) {
		const value = stringAt(block, "thinking", "text");
		if (value === undefined || value.length === 0) {
			continue;
		}
		if (!texts.includes(value)) {
			texts.push(value);
		}
	}
	for (const value of texts) {
		input.push({ type: "reasoning", summary: [{ type: "summary_text", text: value }] });
	}
}

/**
 * 把 assistant 消息的正文内容翻译成 responses 的 assistant message 项。
 *
 * 相邻文本片段先合并再落成一个 message 项，图片和文件各自成为独立项；这与旧管线
 * 先合并相邻文本、再按片段逐项输出的结果一致。只带文本的 document 片段在 chat 入口
 * 不会出现，因此这里不处理它的文本降级分支。
 * @param content - 消息的 content 字段
 * @param input - 目标 input 项数组
 */
function appendAssistantContent(content: unknown, input: Record<string, unknown>[]): void {
	let pending = "";
	const flush = (): void => {
		if (pending.length === 0) {
			return;
		}
		input.push({ type: "message", role: "assistant", content: [{ type: "output_text", text: pending }] });
		pending = "";
	};
	const emit = (items: Record<string, unknown>[]): void => {
		flush();
		input.push({ type: "message", role: "assistant", content: items });
	};
	if (typeof content === "string") {
		if (content.length > 0) {
			pending += content;
		}
		flush();
		return;
	}
	if (!Array.isArray(content)) {
		flush();
		return;
	}
	for (const raw of content) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				pending += raw;
			}
			continue;
		}
		const part = asRecord(raw);
		if (part === undefined) {
			continue;
		}
		switch (stringAt(part, "type")) {
			case "text":
			case "input_text":
			case "output_text": {
				const value = stringAt(part, "text");
				if (value !== undefined && value.length > 0) {
					pending += value;
				}
				break;
			}
			case "image_url":
			case "image": {
				const imageUrl = part["image_url"];
				const image = asRecord(imageUrl);
				const url = typeof imageUrl === "string" ? imageUrl : (stringAt(image, "url") ?? stringAt(part, "url"));
				if (url !== undefined && url.length > 0) {
					const detail = stringAt(image, "detail") ?? stringAt(part, "detail");
					emit([
						{
							type: "input_image",
							image_url: url,
							...(detail === undefined ? {} : { detail: detail }),
						},
					]);
				}
				break;
			}
			case "file": {
				const file = recordAt(part, "file") ?? part;
				const data = stringAt(file, "file_data", "data");
				const fileId = stringAt(file, "file_id");
				const filename = stringAt(file, "filename", "name");
				if (data !== undefined) {
					emit([{ type: "input_file", file_data: data, ...(filename === undefined ? {} : { filename: filename }) }]);
				} else if (fileId !== undefined) {
					emit([{ type: "input_file", file_id: fileId, ...(filename === undefined ? {} : { filename: filename }) }]);
				}
				break;
			}
			case "refusal": {
				const value = stringAt(part, "refusal", "text");
				if (value !== undefined && value.length > 0) {
					emit([{ type: "output_text", text: value }]);
				}
				break;
			}
			case "input_audio":
			case "audio":
				break;
			default: {
				const value = stringAt(part, "text");
				if (value !== undefined && value.length > 0) {
					pending += value;
				}
			}
		}
	}
	flush();
}

/**
 * 追加一条 assistant 消息：思考、正文、工具调用按旧管线的顺序展开。
 * @param message - assistant 消息
 * @param input - 目标 input 项数组
 * @param seenCallIds - 已出现过的工具调用 ID，用于判断函数结果能否写成 function_call_output
 */
function appendAssistantMessage(message: Record<string, unknown>, input: Record<string, unknown>[], seenCallIds: Set<string>): void {
	appendAssistantReasoning(message, input);
	appendAssistantContent(message["content"], input);
	for (const raw of asRecordArray(message["tool_calls"])) {
		const fn = recordAt(raw, "function");
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		// 调用 ID 末尾可能挂着 Gemini thoughtSignature；responses 没有签名字段，只保留裸 ID。
		const callId = splitThoughtSignature(stringAt(raw, "id") ?? generateId("call")).id;
		seenCallIds.add(callId);
		input.push({
			type: "function_call",
			call_id: callId,
			name: name,
			arguments: stringifyArguments(fn?.["arguments"]),
		});
	}
}

/**
 * 追加一条 tool 消息对应的 function_call_output。
 *
 * 只有之前出现过同名调用 ID，或者请求带了 previous_response_id 时才能写成
 * function_call_output；否则 responses 会拒绝孤立的结果，只能降级成 user 消息。
 * @param message - tool 消息
 * @param input - 目标 input 项数组
 * @param seenCallIds - 已出现过的工具调用 ID
 * @param hasPreviousResponse - 请求是否带 previous_response_id
 */
function appendToolMessage(
	message: Record<string, unknown>,
	input: Record<string, unknown>[],
	seenCallIds: Set<string>,
	hasPreviousResponse: boolean,
): void {
	const converted = convertContent(message["content"]);
	// chat 的空工具结果在旧管线里会被补成一段空文本，输出因此是空字符串而不是空数组。
	const items = converted.items.length === 0 ? [{ type: "input_text", text: "" }] : converted.items;
	const output = items.length === 1 && items[0]?.["type"] === "input_text" ? converted.text : items;
	const callId = splitThoughtSignature(stringAt(message, "tool_call_id") ?? "").id;
	if (hasPreviousResponse || seenCallIds.has(callId)) {
		input.push({ type: "function_call_output", call_id: callId, output: output });
		return;
	}
	input.push({ type: "message", role: "user", content: items });
}

/**
 * 把 chat 的 tools 字段翻译成 responses 的工具定义。
 *
 * chat 把定义包在 function 里，responses 摊平到工具对象；responses 不接受缺 parameters
 * 的函数工具，所以缺省补空对象 schema，与旧管线的兜底一致。
 * @param value - tools 字段
 */
function convertTools(value: unknown): Record<string, unknown>[] {
	const tools: Record<string, unknown>[] = [];
	for (const raw of asRecordArray(value)) {
		const type = stringAt(raw, "type");
		if (type !== undefined && type !== "function") {
			continue;
		}
		const fn = recordAt(raw, "function") ?? raw;
		const name = stringAt(fn, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const parameters = recordAt(fn, "parameters", "parametersJsonSchema", "input_schema");
		const description = stringAt(fn, "description");
		const strict = booleanAt(fn, "strict") ?? booleanAt(raw, "strict");
		tools.push({
			type: "function",
			name: name,
			...(description === undefined ? {} : { description: description }),
			parameters: parameters ?? { type: "object", properties: {} },
			...(strict === undefined ? {} : { strict: strict }),
		});
	}
	return tools;
}

/**
 * 把 chat 的 tool_choice 翻译成 responses 的 tool_choice。
 *
 * responses 的 allowed_tools 与 chat 同形，但空名单在两边都表达成 "none"；函数指定
 * 在 chat 里包了一层 function，responses 直接写 name。
 * @param value - tool_choice 字段
 */
function convertToolChoice(value: unknown): unknown {
	if (typeof value === "string") {
		switch (value) {
			case "auto":
			case "none":
			case "required":
				return value;
			default:
				return undefined;
		}
	}
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	switch (stringAt(record, "type")) {
		case "auto":
			return "auto";
		case "none":
			return "none";
		case "required":
		case "any":
			return "required";
		case "function":
		case "tool": {
			const name = stringAt(recordAt(record, "function"), "name") ?? stringAt(record, "name");
			return name === undefined ? undefined : { type: "function", name: name };
		}
		case "allowed_tools": {
			const allowed = recordAt(record, "allowed_tools") ?? record;
			const names: string[] = [];
			for (const tool of asRecordArray(arrayAt(allowed, "tools"))) {
				const name = stringAt(recordAt(tool, "function"), "name") ?? stringAt(tool, "name");
				if (name !== undefined) {
					names.push(name);
				}
			}
			const mode = stringAt(allowed, "mode");
			if (names.length === 0) {
				return "none";
			}
			return {
				type: "allowed_tools",
				allowed_tools: {
					mode: mode === "required" || mode === "any" ? "required" : "auto",
					tools: names.map((name) => ({ type: "function", name: name })),
				},
			};
		}
		default:
			return undefined;
	}
}

/**
 * 把 chat 的思考配置翻译成 responses 的 reasoning 字段。
 *
 * chat 用 reasoning_effort 或 thinking.budget_tokens 表达档位，responses 只认 effort；
 * 只写 thinking.type 时两边都无法表达档位，因此不产生 reasoning 字段，这与旧管线一致。
 * @param body - chat 请求体
 */
function convertReasoning(body: Record<string, unknown>): Record<string, unknown> | undefined {
	const explicit = stringAt(body, "reasoning_effort") ?? stringAt(recordAt(body, "reasoning"), "effort");
	const budget = numberAt(recordAt(body, "thinking"), "budget_tokens");
	const effort = explicit !== undefined ? explicit.toLowerCase() : budget === undefined ? undefined : budgetToEffort(budget);
	return effort === undefined ? undefined : { effort: effort };
}

/**
 * 把 chat 的 response_format 翻译成 responses 的 text 字段。
 *
 * responses 的 text.format.name 必填，chat 允许不写，所以缺名时补稳定名称；strict 缺省
 * 时由 schema 形态决定，避免上游按严格模式校验一个不满足全量 required 的 schema。
 * @param value - response_format 字段
 */
function convertTextConfig(value: unknown): Record<string, unknown> | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	const type = stringAt(record, "type");
	if (type === "json_object") {
		return { format: { type: "json_object" } };
	}
	if (type !== "json_schema") {
		return undefined;
	}
	const nested = recordAt(record, "json_schema") ?? record;
	const name = stringAt(nested, "name");
	const strict = booleanAt(nested, "strict");
	const schema = nested["schema"];
	const effectiveStrict = strict ?? (schema === undefined ? undefined : isStrictJsonSchemaCompatible(schema));
	return {
		format: {
			type: "json_schema",
			name: name ?? DEFAULT_RESPONSES_FORMAT_NAME,
			...(schema === undefined ? {} : { schema: schema }),
			...(effectiveStrict === undefined ? {} : { strict: effectiveStrict }),
		},
	};
}

/**
 * 把 chat 请求体翻译成 responses 请求体。
 * @param body - chat 请求体
 * @param context - 模型映射
 */
function convert(body: Record<string, unknown>, context: TranslationContext): Record<string, unknown> {
	const previousResponseId = stringAt(body, "previous_response_id");
	const systemTexts: string[] = [];
	const instructions = stringAt(body, "instructions");
	if (instructions !== undefined && instructions.length > 0) {
		systemTexts.push(instructions);
	}
	const input: Record<string, unknown>[] = [];
	const seenCallIds = new Set<string>();
	for (const message of asRecordArray(body["messages"])) {
		const role = stringAt(message, "role") ?? "user";
		if (role === "system" || role === "developer") {
			appendSystemTexts(message["content"], systemTexts);
			continue;
		}
		if (role === "tool") {
			appendToolMessage(message, input, seenCallIds, previousResponseId !== undefined);
			continue;
		}
		if (role === "assistant") {
			appendAssistantMessage(message, input, seenCallIds);
			continue;
		}
		if (role !== "user") {
			continue;
		}
		const converted = convertContent(message["content"]);
		if (converted.items.length > 0) {
			input.push({ type: "message", role: "user", content: converted.items });
		}
	}
	const result: Record<string, unknown> = { model: context.upstreamModel };
	if (systemTexts.length > 0) {
		result["instructions"] = systemTexts.join("\n\n");
	}
	if (input.length > 0) {
		result["input"] = input;
	} else if (previousResponseId === undefined) {
		// responses 不接受空 input；没有历史也没有上一轮时，只能用一条空用户消息占位。
		result["input"] = [{ type: "message", role: "user", content: [{ type: "input_text", text: "" }] }];
	}
	const tools = convertTools(body["tools"]);
	if (tools.length > 0) {
		result["tools"] = tools;
	}
	const toolChoice = convertToolChoice(body["tool_choice"]);
	if (toolChoice !== undefined) {
		result["tool_choice"] = toolChoice;
	}
	const parallel = booleanAt(body, "parallel_tool_calls");
	if (parallel !== undefined) {
		result["parallel_tool_calls"] = parallel;
	}
	const maxTokens = numberAt(body, "max_tokens", "max_completion_tokens");
	if (maxTokens !== undefined) {
		result["max_output_tokens"] = maxTokens;
	}
	const temperature = numberAt(body, "temperature");
	if (temperature !== undefined) {
		result["temperature"] = temperature;
	}
	const topP = numberAt(body, "top_p");
	if (topP !== undefined) {
		result["top_p"] = topP;
	}
	result["stream"] = booleanAt(body, "stream") === true;
	const metadata = recordAt(body, "metadata");
	if (metadata !== undefined) {
		result["metadata"] = metadata;
	}
	if (previousResponseId !== undefined) {
		result["previous_response_id"] = previousResponseId;
	}
	const reasoning = convertReasoning(body);
	if (reasoning !== undefined) {
		result["reasoning"] = reasoning;
	}
	const text = convertTextConfig(body["response_format"]);
	if (text !== undefined) {
		result["text"] = text;
	}
	const promptCacheKey = stringAt(body, "prompt_cache_key");
	if (promptCacheKey !== undefined) {
		result["prompt_cache_key"] = promptCacheKey;
	}
	const serviceTier = stringAt(body, "service_tier");
	if (serviceTier !== undefined) {
		result["service_tier"] = serviceTier;
	}
	const user = stringAt(body, "user");
	if (user !== undefined) {
		// responses 的 user 有 64 字符上限，超长时按码位截断，避免切坏代理对。
		result["user"] = truncateOpenAIUser(user);
	}
	return result;
}

/**
 * chat 请求体 → responses 请求体。
 * @param body - chat 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body: Record<string, unknown>, context: TranslationContext) => convert(body, context);
