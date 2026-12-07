/**
 * messages 入口 → gemini 上游的请求翻译。
 *
 * 两侧的结构差异集中在四处，逐字段改写成一对一直转之后，这里说明取舍的前因后果：
 *
 * 1. 消息骨架：Messages 用 `role` + `content` 块数组，system 是独立字段；Gemini 用
 *    `contents[].parts`，system 收进 `systemInstruction`。Gemini 只认 user/model 两个角色，
 *    所以 assistant 之外的角色（user、tool，以及调用方直接写在 messages 里的 system）
 *    一律落到 user。同角色相邻内容在 Gemini 侧要合并成一条 content，空内容整条丢弃；
 *    全丢光时补一条空的 user 轮次，否则上游会拒绝空的 contents。
 * 2. 工具调用：Messages 的 tool_use 带 id、input 是对象；Gemini 的 functionCall 没有稳定
 *    ID 语义，而 functionResponse 必须按函数名回指调用。因此遍历过程中维护「调用 ID →
 *    函数名」，工具结果找不到对应调用时退化成纯文本：Gemini 不接受没有对应 functionCall
 *    的 functionResponse，硬塞会被判 400。
 * 3. 思考：Messages 的 thinking 块自带 signature；Gemini 回放思考要求 `thought:true` 且
 *    带 thoughtSignature，没有签名的思考块只能丢弃。redacted_thinking 的密文正好可以当
 *    签名用，于是还原成「空文本 + thoughtSignature」的思考片段。
 * 4. 采样与结构化输出：Messages 把 max_tokens、stop_sequences 放在顶层，Gemini 全部收进
 *    generationConfig；JSON 输出在 Messages 里是 output_config.format 的 schema，Gemini
 *    只有 responseMimeType + responseSchema，没有 strict 概念，也不接受 prompt 级别的
 *    cache_control、strict、service_tier 等字段，这些只在 Messages 侧存在，只能丢弃。
 *
 * 工具选择还差一个语义：Messages 的 allowed_tools + auto 表示「模型只能从这几个函数里挑」，
 * Gemini 的 AUTO 没有名单，只能先按名单过滤工具定义再退回 AUTO；名单为空时退成 NONE，
 * 否则过滤后的空工具列表会让上游把这次调用当成不需要工具。
 */

import type { RequestTranslator } from "../../types";
import { asRecord, asRecordArray, booleanAt, numberAt, recordAt, stringAt } from "../../shared/access";
import { generateId } from "../../shared/ids";
import { parseArgumentsObject, stringifyArguments } from "../../shared/json";
import { inlineDataOf } from "../../shared/media";

/** 本地工具选择形状：只保留 Gemini 侧真正会读到的字段。 */
interface GeminiToolChoice {
	/** Gemini functionCallingConfig 的模式来源。 */
	mode: "auto" | "none" | "required" | "tool";
	/** mode 为 tool 时唯一允许的函数名。 */
	name?: string;
	/** 允许的函数名名单，来自 allowed_tools。 */
	allowedNames?: string[];
}

/**
 * 按档位换算 Gemini 的 thinkingBudget。
 *
 * 档位是 Messages 侧 output_config.effort 的说法，Gemini 只有 token 预算；
 * 未知档位返回 undefined，让上游决定默认预算。
 * @param effort - 档位
 */
function effortToBudget(effort: string): number | undefined {
	switch (effort.toLowerCase()) {
		case "minimal":
			return 1024;
		case "low":
			return 2048;
		case "medium":
			return 8192;
		case "high":
			return 16384;
		case "xhigh":
			return 24576;
		default:
			return undefined;
	}
}

/**
 * 归一化停止序列，丢弃空串与非字符串。
 * @param value - stop_sequences 字段
 */
function stopListOf(value: unknown): string[] {
	if (typeof value === "string") {
		return value.length > 0 ? [value] : [];
	}
	if (!Array.isArray(value)) {
		return [];
	}
	const stops: string[] = [];
	for (const item of value) {
		if (typeof item === "string" && item.length > 0) {
			stops.push(item);
		}
	}
	return stops;
}

/**
 * 把 data URL 或远程地址转成 Gemini 的内联/文件片段。
 *
 * Gemini 只认 data URL（inlineData）和 http(s)、gs、files 前缀（fileData），
 * 其余地址没有对应表示，返回 undefined 让调用方丢弃。
 * @param url - 图片或文件地址
 */
function filePartOf(url: string): Record<string, unknown> | undefined {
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
 * 安全解析 JSON 文本。
 * @param text - JSON 文本
 */
function parseJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/** 工具结果里能带给 Gemini 的信息：拼起来的文本，以及可作为附件的媒体地址。 */
interface ToolResultContent {
	/** 文本片段拼接结果。 */
	text: string;
	/** 媒体地址，顺序与出现顺序一致。 */
	media: string[];
}

/**
 * 收集工具结果嵌套内容里的文本与媒体地址。
 *
 * 只取「能变成 Gemini 片段」的部分：文本拼成 functionResponse 的正文，图片/文档留给
 * functionResponse.parts。document 的 text 来源不是文本片段，旧管线也不把它拼进正文，
 * 所以这里同样跳过。
 * @param value - tool_result 的 content 字段
 * @param collected - 累加目标
 */
function collectToolResultContent(value: unknown, collected: ToolResultContent): void {
	const blocks = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	for (const raw of blocks) {
		if (typeof raw === "string") {
			collected.text += raw;
			continue;
		}
		const block = asRecord(raw);
		if (block === undefined) {
			continue;
		}
		const type = stringAt(block, "type") ?? "text";
		switch (type) {
			case "text":
				collected.text += stringAt(block, "text") ?? "";
				break;
			case "image": {
				const source = recordAt(block, "source");
				const sourceType = stringAt(source, "type");
				if (sourceType === "base64") {
					const mediaType = stringAt(source, "media_type") ?? "image/png";
					collected.media.push(`data:${mediaType};base64,${stringAt(source, "data") ?? ""}`);
				} else if (sourceType === "url") {
					const url = stringAt(source, "url");
					if (url !== undefined) {
						collected.media.push(url);
					}
				}
				break;
			}
			case "document": {
				const source = recordAt(block, "source");
				const sourceType = stringAt(source, "type");
				if (sourceType === "base64") {
					const mediaType = stringAt(source, "media_type") ?? "application/pdf";
					collected.media.push(`data:${mediaType};base64,${stringAt(source, "data") ?? ""}`);
				} else if (sourceType === "url") {
					const url = stringAt(source, "url");
					if (url !== undefined) {
						collected.media.push(url);
					}
				}
				break;
			}
			case "tool_use":
			case "tool_result":
			case "thinking":
			case "redacted_thinking":
				// 这几种块在工具结果里没有可表达的内容，Gemini 侧直接忽略。
				break;
			default: {
				const text = stringAt(block, "text");
				if (text !== undefined && text.length > 0) {
					collected.text += text;
				}
			}
		}
	}
}

/**
 * 把一条 tool_result 翻译成 Gemini 的 functionResponse。
 *
 * 找不到对应调用时退化成纯文本：Gemini 拒绝没有匹配 functionCall 的 functionResponse。
 * 正文能被解析成 JSON 对象时原样作为 response，否则包成 `{result}` 或 `{error}`，
 * 这是 Gemini 唯一能表达「工具返回了什么」的形状。
 * @param toolCallId - tool_use_id
 * @param isError - 调用方标记的失败结果
 * @param content - tool_result 的 content 字段
 * @param toolNames - 调用 ID 到函数名的映射
 */
function functionResponsePart(
	toolCallId: string,
	isError: boolean,
	content: unknown,
	toolNames: ReadonlyMap<string, string>,
): Record<string, unknown> | undefined {
	const collected: ToolResultContent = { text: "", media: [] };
	collectToolResultContent(content, collected);
	const name = toolNames.get(toolCallId);
	if (name === undefined) {
		return collected.text.length > 0 ? { text: collected.text } : undefined;
	}
	const parsed = asRecord(parseJson(collected.text));
	const response = parsed ?? { [isError ? "error" : "result"]: collected.text };
	const mediaParts: Record<string, unknown>[] = [];
	for (const url of collected.media) {
		const part = filePartOf(url);
		if (part !== undefined) {
			mediaParts.push(part);
		}
	}
	return {
		functionResponse: {
			id: toolCallId,
			name: name,
			response: response,
			...(mediaParts.length === 0 ? {} : { parts: mediaParts }),
		},
	};
}

/**
 * 把一条 Messages 消息的 content 翻译成 Gemini parts。
 *
 * 相邻文本块在目标协议里是一个片段，所以这里用缓冲累积文本；遇到非文本块时必须先结账：
 * 即使这个块最终没有对应片段（例如无法表达的图片地址），它也会把左右文本切成两段，
 * 合并成一段会改掉上游看到的正文分段。
 * @param content - Messages 消息的 content 字段
 * @param toolNames - 调用 ID 到函数名的映射，遇到 tool_use 时补齐
 */
function contentParts(content: unknown, toolNames: Map<string, string>): Record<string, unknown>[] {
	const parts: Record<string, unknown>[] = [];
	let text = "";
	const flushText = (): void => {
		if (text.length > 0) {
			parts.push({ text: text });
			text = "";
		}
	};
	const pushPart = (part: Record<string, unknown> | undefined): void => {
		flushText();
		if (part !== undefined) {
			parts.push(part);
		}
	};
	// content 允许直接是字符串，等价于单个 text 块。
	const blocks = typeof content === "string" ? [content] : Array.isArray(content) ? content : [];
	for (const raw of blocks) {
		if (typeof raw === "string") {
			text += raw;
			continue;
		}
		const block = asRecord(raw);
		if (block === undefined) {
			continue;
		}
		const type = stringAt(block, "type") ?? "text";
		switch (type) {
			case "text":
				text += stringAt(block, "text") ?? "";
				break;
			case "image": {
				const source = recordAt(block, "source");
				const sourceType = stringAt(source, "type");
				if (sourceType === "base64") {
					const mediaType = stringAt(source, "media_type") ?? "image/png";
					pushPart(filePartOf(`data:${mediaType};base64,${stringAt(source, "data") ?? ""}`));
				} else if (sourceType === "url") {
					const url = stringAt(source, "url");
					if (url !== undefined) {
						pushPart(filePartOf(url));
					}
				} else if (sourceType === "file") {
					const fileId = stringAt(source, "file_id");
					if (fileId !== undefined) {
						pushPart({ fileData: { fileUri: fileId } });
					}
				}
				break;
			}
			case "document": {
				const source = recordAt(block, "source");
				const sourceType = stringAt(source, "type");
				const title = stringAt(block, "title");
				if (sourceType === "base64") {
					const mediaType = stringAt(source, "media_type") ?? "application/pdf";
					pushPart(filePartOf(`data:${mediaType};base64,${stringAt(source, "data") ?? ""}`));
				} else if (sourceType === "text") {
					const body = stringAt(source, "data") ?? "";
					// Gemini 没有文档标题字段，标题只能拼进正文；
					// 空正文也要保留成空文本片段，位置和段落不能省。
					pushPart({ text: title === undefined ? body : `${title}\n\n${body}` });
				} else if (sourceType === "url") {
					const url = stringAt(source, "url");
					if (url !== undefined) {
						pushPart(filePartOf(url));
					}
				}
				break;
			}
			case "tool_use": {
				const id = stringAt(block, "id") ?? generateId("toolu");
				const name = stringAt(block, "name") ?? "";
				// 先登记再输出：后续 tool_result 找回函数名只依赖此前的 tool_use。
				toolNames.set(id, name);
				pushPart({
					functionCall: {
						id: id,
						name: name,
						args: parseArgumentsObject(stringifyArguments(block["input"])),
					},
				});
				break;
			}
			case "tool_result":
				pushPart(
					functionResponsePart(
						stringAt(block, "tool_use_id") ?? "",
						booleanAt(block, "is_error") === true,
						block["content"],
						toolNames,
					),
				);
				break;
			case "thinking": {
				const signature = stringAt(block, "signature");
				// Gemini 只接受带签名的思考回放，无签名的思考块整体丢弃。
				pushPart(
					signature !== undefined && signature.length > 0
						? { text: stringAt(block, "thinking") ?? "", thought: true, thoughtSignature: signature }
						: undefined,
				);
				break;
			}
			case "redacted_thinking": {
				const signature = stringAt(block, "data") ?? "";
				// 被加密的思考没有明文，只能以「空文本 + 签名」的形式留在历史里。
				pushPart(signature.length > 0 ? { text: "", thought: true, thoughtSignature: signature } : undefined);
				break;
			}
			default: {
				const value = stringAt(block, "text");
				if (value !== undefined && value.length > 0) {
					text += value;
				}
			}
		}
	}
	flushText();
	return parts;
}

/**
 * 读取 system 字段里的文本。
 *
 * Messages 的 system 与 content 用同一套块结构，但 Gemini 的 systemInstruction 只留文本，
 * 图片与文档在这里没有位置。
 * @param value - system 字段
 */
function systemTexts(value: unknown): string[] {
	const texts: string[] = [];
	const blocks = typeof value === "string" ? [value] : Array.isArray(value) ? value : [];
	for (const raw of blocks) {
		if (typeof raw === "string") {
			if (raw.length > 0) {
				texts.push(raw);
			}
			continue;
		}
		const block = asRecord(raw);
		if (block === undefined) {
			continue;
		}
		const type = stringAt(block, "type") ?? "text";
		switch (type) {
			case "text":
				texts.push(stringAt(block, "text") ?? "");
				break;
			case "image":
			case "document":
			case "tool_use":
			case "tool_result":
			case "thinking":
			case "redacted_thinking":
				break;
			default: {
				const text = stringAt(block, "text");
				if (text !== undefined && text.length > 0) {
					texts.push(text);
				}
			}
		}
	}
	return texts;
}

/** 工具定义：Gemini 只认名称、描述与参数 schema。 */
interface ToolDefinition {
	/** 函数名，Messages 侧必填。 */
	name: string;
	/** 描述。 */
	description?: string;
	/** 参数 JSON Schema。 */
	parameters?: Record<string, unknown>;
}

/**
 * 读取工具定义。
 * @param value - tools 字段
 */
function readTools(value: unknown): ToolDefinition[] {
	const tools: ToolDefinition[] = [];
	for (const raw of asRecordArray(value)) {
		const name = stringAt(raw, "name");
		if (name === undefined || name.length === 0) {
			continue;
		}
		const description = stringAt(raw, "description");
		const parameters = recordAt(raw, "input_schema", "parameters");
		tools.push({
			name: name,
			...(description === undefined ? {} : { description: description }),
			...(parameters === undefined ? {} : { parameters: parameters }),
		});
	}
	return tools;
}

/**
 * 读取工具选择。
 * @param value - tool_choice 字段
 */
function readToolChoice(value: unknown): GeminiToolChoice | undefined {
	const record = asRecord(value);
	if (record === undefined) {
		return undefined;
	}
	switch (stringAt(record, "type")) {
		case "auto":
			return { mode: "auto" };
		case "none":
			return { mode: "none" };
		case "any":
		case "required":
			return { mode: "required" };
		case "tool": {
			const name = stringAt(record, "name");
			return name === undefined ? { mode: "required" } : { mode: "tool", name: name };
		}
		case "allowed_tools": {
			const names: string[] = [];
			for (const tool of asRecordArray(record["tools"])) {
				const name = stringAt(tool, "name");
				if (name !== undefined) {
					names.push(name);
				}
			}
			const mode = stringAt(record, "mode");
			return {
				mode: mode === "required" || mode === "any" ? "required" : "auto",
				...(names.length === 0 ? {} : { allowedNames: names }),
			};
		}
		default:
			return undefined;
	}
}

/**
 * 把工具选择翻译成 Gemini 的 toolConfig。
 *
 * auto + 名单是 Messages 独有的组合：Gemini 的 AUTO 不带名单，只能靠过滤工具定义表达，
 * 名单为空时退成 NONE。
 * @param choice - 本地工具选择
 */
function toolConfigOf(choice: GeminiToolChoice | undefined): Record<string, unknown> | undefined {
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
 * 把思考配置翻译成 Gemini 的 thinkingConfig。
 *
 * Messages 用 thinking.type + budget_tokens 表达开关与预算，Gemini 只有 thinkingBudget；
 * 关掉时预算写 0 且不能要求 includeThoughts，否则上游仍会返回思考。
 * @param body - Messages 请求体
 */
function thinkingConfigOf(body: Record<string, unknown>): Record<string, unknown> | undefined {
	const thinking = recordAt(body, "thinking");
	const thinkingType = stringAt(thinking, "type");
	const budgetTokens = numberAt(thinking, "budget_tokens");
	const effort = stringAt(recordAt(body, "output_config"), "effort");
	if (thinkingType === undefined && budgetTokens === undefined && effort === undefined) {
		return undefined;
	}
	// 显式预算或启用的档位都算打开；disabled 只在没有其他启用信号时生效。
	const enabled =
		thinkingType === "enabled" || thinkingType === "adaptive" || budgetTokens !== undefined
			? true
			: thinkingType === "disabled"
				? false
				: undefined;
	const budget = budgetTokens ?? (effort === undefined ? undefined : effortToBudget(effort));
	return {
		...(enabled === false ? { thinkingBudget: 0 } : {}),
		...(budget === undefined || enabled === false ? {} : { thinkingBudget: budget }),
		...(enabled === false ? {} : { includeThoughts: true }),
	};
}

/**
 * 把 messages 请求体翻译成 gemini 请求体。
 * @param body - messages 请求体
 * @param context - 模型映射
 */
export const convertRequest: RequestTranslator = (body, context) => {
	const systemParts: Record<string, unknown>[] = [];
	for (const text of systemTexts(body["system"])) {
		if (text.length > 0) {
			systemParts.push({ text: text });
		}
	}
	// Gemini 的模型名在 URL 路径上，上游副本在部署解析时已去掉 models/ 前缀；
	// 这里再兜底去一次，避免调用方带前缀时 body 与路径不一致。
	const result: Record<string, unknown> = { model: context.upstreamModel.replace(/^models\//, "") };
	if (systemParts.length > 0) {
		result["systemInstruction"] = { parts: systemParts };
	}
	const toolNames = new Map<string, string>();
	const contents: { role: string; parts: Record<string, unknown>[] }[] = [];
	for (const raw of asRecordArray(body["messages"])) {
		const parts = contentParts(raw["content"], toolNames);
		if (parts.length === 0) {
			continue;
		}
		const role = stringAt(raw, "role") === "assistant" ? "model" : "user";
		const previous = contents.at(-1);
		if (previous !== undefined && previous.role === role) {
			previous.parts.push(...parts);
			continue;
		}
		contents.push({ role: role, parts: parts });
	}
	result["contents"] = contents.length > 0 ? contents : [{ role: "user", parts: [{ text: "" }] }];
	const choice = readToolChoice(body["tool_choice"]);
	const declaredTools = readTools(body["tools"]);
	const allowedNames = choice?.mode === "auto" ? choice.allowedNames : undefined;
	const selectedTools = allowedNames === undefined ? declaredTools : declaredTools.filter((tool) => allowedNames.includes(tool.name));
	if (selectedTools.length > 0) {
		result["tools"] = [
			{
				functionDeclarations: selectedTools.map((tool) => ({
					name: tool.name,
					...(tool.description === undefined ? {} : { description: tool.description }),
					parameters: tool.parameters === undefined ? { type: "object", properties: {} } : tool.parameters,
				})),
			},
		];
	}
	const toolConfig = toolConfigOf(choice);
	if (toolConfig !== undefined) {
		result["toolConfig"] = toolConfig;
	}
	const config: Record<string, unknown> = {};
	const maxTokens = numberAt(body, "max_tokens");
	if (maxTokens !== undefined) {
		config["maxOutputTokens"] = maxTokens;
	}
	const temperature = numberAt(body, "temperature");
	if (temperature !== undefined) {
		config["temperature"] = temperature;
	}
	const topP = numberAt(body, "top_p");
	if (topP !== undefined) {
		config["topP"] = topP;
	}
	const topK = numberAt(body, "top_k");
	if (topK !== undefined) {
		config["topK"] = topK;
	}
	const stop = stopListOf(body["stop_sequences"]);
	if (stop.length > 0) {
		config["stopSequences"] = [...stop];
	}
	// 结构化输出：Messages 的 schema 直接当作 Gemini 的 responseSchema，
	// 但 Gemini 没有 strict 语义，strict 字段只能丢。
	const format = asRecord(recordAt(body, "output_config")?.["format"]);
	const formatType = stringAt(format, "type");
	if (formatType === "json_object") {
		config["responseMimeType"] = "application/json";
	} else if (formatType === "json_schema") {
		config["responseMimeType"] = "application/json";
		const schema = format?.["schema"];
		if (schema !== undefined) {
			config["responseSchema"] = schema;
		}
	}
	const thinkingConfig = thinkingConfigOf(body);
	if (thinkingConfig !== undefined) {
		config["thinkingConfig"] = thinkingConfig;
	}
	if (Object.keys(config).length > 0) {
		result["generationConfig"] = config;
	}
	return result;
};
