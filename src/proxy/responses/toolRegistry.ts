/**
 * 工具名与工具声明在 Responses 与 chat 之间的转换。
 *
 * 两种协议对函数名约束不同（chat 有长度与字符集上限，命名空间要压平），而且能力层会给上游
 * 注入 `litellm__` 私有工具。名称映射与其逆向还原必须共用同一张注册表，所以集中在这个文件，
 * 而不是散落在各转换步骤里。
 */

import { createHash } from "node:crypto";
import { CUSTOM_TOOL_INPUT_SCHEMA, customToolDescription } from "../../protocol/shared/responsesCustomTool";
import type {
	ResponsesCustomTool,
	ResponsesFunctionTool,
	ResponsesNamespaceTool,
	ResponsesTool,
	ResponsesToolDeclarations,
	ResponsesToolName,
	ResponsesToolRegistry,
} from "./types";

const CHAT_FUNCTION_NAME_MAX_LENGTH = 64;

function responsesToolKey(name: string, namespace?: string): string {
	return `${namespace ?? ""}\0${name}`;
}

function buildChatFunctionTool(tool: ResponsesFunctionTool, name: string, namespaceDescription?: string): Record<string, unknown> {
	const description = [namespaceDescription, tool.description].filter(
		(value): value is string => typeof value === "string" && value.length > 0,
	);
	return {
		type: "function",
		function: {
			name: name,
			...(description.length > 0 ? { description: description.join("\n\n") } : {}),
			...(tool.parameters !== undefined ? { parameters: tool.parameters } : {}),
			...(tool.strict !== undefined ? { strict: tool.strict } : {}),
		},
	};
}

/**
 * 把 custom 自由文本工具包装成 Chat function。
 *
 * function 的参数 schema 故意只有 `input: string`，并在说明中讲清整段自由文本放这里；
 * 上游模型才会按 Chat 函数调用它，而不是把原描述当成普通 JSON schema 工具。响应路径
 * 再按登记表还原 custom_tool_call。
 * @param tool - custom 工具声明
 * @param name - 分配的 Chat 函数名
 * @param namespaceDescription - namespace 的公共说明
 */
function buildChatCustomTool(tool: ResponsesCustomTool, name: string, namespaceDescription?: string): Record<string, unknown> {
	const description = [namespaceDescription?.trim(), customToolDescription(tool as unknown as Record<string, unknown>)]
		.filter((value): value is string => value !== undefined && value.length > 0)
		.join("\n\n");
	return {
		type: "function",
		function: {
			name: name,
			description: description,
			parameters: structuredClone(CUSTOM_TOOL_INPUT_SCHEMA),
		},
	};
}

function createNamespacedChatToolName(namespace: string, name: string, usedNames: Set<string>): string {
	const base = `${namespace}__${name}`.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (base.length <= CHAT_FUNCTION_NAME_MAX_LENGTH && !usedNames.has(base)) {
		return base;
	}
	const digest = createHash("sha256").update(`${namespace}\0${name}`).digest("hex").slice(0, 12);
	const prefixLength = CHAT_FUNCTION_NAME_MAX_LENGTH - digest.length - 1;
	const prefix = base.slice(0, prefixLength);
	let candidate = `${prefix}_${digest}`;
	let collisionIndex = 1;
	while (usedNames.has(candidate)) {
		const suffix = `_${collisionIndex++}`;
		candidate = `${prefix.slice(0, CHAT_FUNCTION_NAME_MAX_LENGTH - digest.length - suffix.length - 1)}_${digest}${suffix}`;
	}
	return candidate;
}

/**
 * 一条工具声明在有效清单里的去重身份。
 * @param tool - 工具声明
 * @returns 类型加名称；没有名称的内建工具不能去重
 */
function responsesToolIdentity(tool: ResponsesTool): string | undefined {
	const record = tool as Record<string, unknown>;
	const type = record["type"];
	const name = record["name"];
	return typeof type === "string" && typeof name === "string" ? `${type}\0${name}` : undefined;
}

/**
 * 同名 namespace 再次声明时，说明沿用首次声明，成员按名称覆盖合并。
 * @param previous - 首次声明的 namespace
 * @param incoming - 后声明的 namespace
 */
function mergeNamespaceDeclarations(previous: Record<string, unknown>, incoming: Record<string, unknown>): Record<string, unknown> {
	const merged: Record<string, unknown> = { ...previous };
	if (merged["description"] === undefined && typeof incoming["description"] === "string") {
		merged["description"] = incoming["description"];
	}
	const previousTools = Array.isArray(previous["tools"]) ? (previous["tools"] as ResponsesTool[]) : [];
	const incomingTools = Array.isArray(incoming["tools"]) ? (incoming["tools"] as ResponsesTool[]) : [];
	merged["tools"] = mergeResponsesToolDeclarations(previousTools, incomingTools);
	return merged;
}

/**
 * 把顶层 tools 与 additional_tools 输入项里携带的声明合成一份有效工具清单。
 *
 * Responses Lite 把工具声明放进 input 的 additional_tools 条目（而不是顶层 tools）。两种来源
 * 属于同一份清单：顶层在前，additional_tools 按输入顺序追加；重复声明保留首次出现的位置、
 * 后一次定义生效；同名 namespace 保留首次声明的说明并合并成员。不合并会让 chat 上游收到
 * 重名函数，或让同类工具被声明两遍。
 * @param topLevelTools - 顶层 tools 的原始声明
 * @param additionalTools - additional_tools 条目里的声明，按出现顺序
 */
export function mergeResponsesToolDeclarations(
	topLevelTools: readonly ResponsesTool[] | undefined,
	additionalTools: readonly ResponsesTool[],
): ResponsesTool[] {
	const merged: ResponsesTool[] = [];
	const positions = new Map<string, number>();
	const add = (value: ResponsesTool): void => {
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			merged.push(value);
			return;
		}
		const identity = responsesToolIdentity(value);
		if (identity === undefined) {
			merged.push(structuredClone(value));
			return;
		}
		const previousIndex = positions.get(identity);
		if (previousIndex === undefined) {
			positions.set(identity, merged.length);
			merged.push(structuredClone(value));
			return;
		}
		const previous = merged[previousIndex];
		merged[previousIndex] =
			(previous as Record<string, unknown>)["type"] === "namespace"
				? mergeNamespaceDeclarations(previous as Record<string, unknown>, value as Record<string, unknown>)
				: structuredClone(value);
	};
	for (const value of topLevelTools ?? []) {
		add(value);
	}
	for (const value of additionalTools) {
		add(value);
	}
	return merged;
}

/**
 * 把客户端工具声明编译成 chat 与 Responses 两套形态，并保留双向名称映射。
 *
 * 顶层函数工具沿用原名；命名空间工具压平成 `namespace__name`，重名或超长时追加摘要。
 * 有效清单包含 additional_tools 里的声明，但原生 Responses 请求体只回写顶层声明——上游
 * 已经能在 input 里看到 additional_tools，再抄一份到顶层会让同一工具被声明两遍。
 * @param declarations - 顶层声明与合并后的有效清单
 * @returns 本次请求的工具名映射表
 */
export function buildResponsesToolRegistry(declarations: ResponsesToolDeclarations): ResponsesToolRegistry {
	const chatTools: Record<string, unknown>[] = [];
	const responsesTools: Record<string, unknown>[] = [];
	const chatNameByResponsesName = new Map<string, string>();
	const responsesNameByChatName = new Map<string, ResponsesToolName>();
	const usedNames = new Set<string>();
	const sourceTools = declarations.effective;

	for (const value of sourceTools) {
		if ((value?.type !== "function" && value?.type !== "custom") || typeof value.name !== "string") {
			continue;
		}
		usedNames.add(value.name);
		chatNameByResponsesName.set(responsesToolKey(value.name), value.name);
		responsesNameByChatName.set(value.name, { name: value.name, ...(value.type === "custom" ? { custom: true } : {}) });
	}

	for (const value of sourceTools) {
		if (value?.type === "function" && typeof value.name === "string") {
			const tool = value as ResponsesFunctionTool;
			chatTools.push(buildChatFunctionTool(tool, tool.name));
			continue;
		}
		if (value?.type === "custom" && typeof value.name === "string") {
			chatTools.push(buildChatCustomTool(value as ResponsesCustomTool, value.name));
			continue;
		}
		if (value?.type === "namespace" && typeof value.name === "string" && Array.isArray((value as ResponsesNamespaceTool).tools)) {
			const namespaceTool = value as ResponsesNamespaceTool;
			for (const nestedValue of namespaceTool.tools) {
				if ((nestedValue?.type !== "function" && nestedValue?.type !== "custom") || typeof nestedValue.name !== "string") {
					continue;
				}
				const chatName = createNamespacedChatToolName(namespaceTool.name, nestedValue.name, usedNames);
				usedNames.add(chatName);
				chatNameByResponsesName.set(responsesToolKey(nestedValue.name, namespaceTool.name), chatName);
				responsesNameByChatName.set(chatName, {
					name: nestedValue.name,
					namespace: namespaceTool.name,
					...(nestedValue.type === "custom" ? { custom: true } : {}),
				});
				chatTools.push(
					nestedValue.type === "custom"
						? buildChatCustomTool(nestedValue as ResponsesCustomTool, chatName, namespaceTool.description)
						: buildChatFunctionTool(nestedValue as ResponsesFunctionTool, chatName, namespaceTool.description),
				);
			}
		}
	}

	for (const value of declarations.topLevel) {
		if (typeof value === "object" && value !== null) {
			responsesTools.push(structuredClone(value) as unknown as Record<string, unknown>);
		}
	}

	return {
		chatTools: chatTools,
		responsesTools: responsesTools,
		declaresTools: declarations.hasTools,
		toChatName: function (name: string, namespace?: string): string {
			return chatNameByResponsesName.get(responsesToolKey(name, namespace)) ?? name;
		},
		fromChatName: function (name: string): ResponsesToolName {
			return responsesNameByChatName.get(name) ?? { name: name };
		},
	};
}

/**
 * 把能力层注入的私有 chat 工具还原成 Responses 函数声明。
 *
 * 能力循环给自己的工具加 `litellm__` 前缀；原生 Responses 上游不认 chat 形态，需要还原成
 * Responses 声明，同时把公共工具排除在外——公共工具已经由请求体的原始声明承担。
 * @param value - 本轮 chat 参数里的 tools
 * @returns 只含 `litellm__` 私有工具的 Responses 声明
 */
export function chatToolsToPrivateResponsesTools(value: unknown): Record<string, unknown>[] {
	if (!Array.isArray(value)) {
		return [];
	}
	return value.flatMap((tool) => {
		if (typeof tool !== "object" || tool === null || (tool as Record<string, unknown>)["type"] !== "function") {
			return [];
		}
		const fn = (tool as Record<string, unknown>)["function"];
		if (typeof fn !== "object" || fn === null) {
			return [];
		}
		const definition = fn as Record<string, unknown>;
		const name = definition["name"];
		if (typeof name !== "string" || !name.startsWith("litellm__")) {
			return [];
		}
		return [
			{
				type: "function",
				name: name,
				...(typeof definition["description"] === "string" ? { description: definition["description"] } : {}),
				...(typeof definition["parameters"] === "object" && definition["parameters"] !== null
					? { parameters: structuredClone(definition["parameters"]) }
					: {}),
				...(typeof definition["strict"] === "boolean" ? { strict: definition["strict"] } : {}),
			},
		];
	});
}

/**
 * 把 Responses 的 tool_choice 翻译成 chat 形态。
 *
 * 命名空间工具在 chat 侧没有对应表示，只能退化成 required；无法识别的取值返回 undefined，
 * 调用方据此删除该参数而不是下发一个上游看不懂的值。
 * @param value - 客户端给的 tool_choice
 * @param toolRegistry - 工具名映射表
 * @returns chat 形态的 tool_choice；无法映射时返回 undefined
 */
export function normalizeResponsesToolChoice(value: unknown, toolRegistry: ResponsesToolRegistry): unknown {
	if (typeof value === "string") {
		return value;
	}
	if (typeof value !== "object" || value === null) {
		return undefined;
	}
	const choice = value as Record<string, unknown>;
	if ((choice["type"] === "function" || choice["type"] === "custom") && typeof choice["name"] === "string") {
		const namespace = typeof choice["namespace"] === "string" ? choice["namespace"] : undefined;
		return {
			type: "function",
			function: { name: toolRegistry.toChatName(choice["name"], namespace) },
		};
	}
	if (choice["type"] === "namespace") {
		return "required";
	}
	return undefined;
}

/**
 * 把函数调用 item 上的 chat 函数名还原成 Responses 名称，就地改写。
 *
 * 原生 Responses 上游只认压平后的 chat 函数名，下游需要原始名称与命名空间，因此回写前
 * 统一还原；不是 function_call 的结构直接忽略。
 * @param value - 待改写的 item
 * @param toolRegistry - 工具名映射表
 */
export function restoreNativeFunctionCallItem(value: unknown, toolRegistry: ResponsesToolRegistry): void {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return;
	}
	const item = value as Record<string, unknown>;
	if (item["type"] !== "function_call" || typeof item["name"] !== "string") {
		return;
	}
	const toolName =
		typeof item["namespace"] === "string"
			? { name: item["name"], namespace: item["namespace"] }
			: toolRegistry.fromChatName(item["name"]);
	item["name"] = toolName.name;
	if (toolName.namespace !== undefined) {
		item["namespace"] = toolName.namespace;
	} else {
		delete item["namespace"];
	}
}

/**
 * 能力循环里的工具调用是私有链路，不能出现在下游 SSE 中。
 * @param chunk - 待下行的 chunk
 * @returns 去掉私有工具调用增量后的 chunk
 */
export function stripPrivateToolDeltas(chunk: unknown): unknown {
	if (typeof chunk !== "object" || chunk === null) {
		return chunk;
	}
	const record = chunk as Record<string, unknown>;
	if (!Array.isArray(record["choices"])) {
		return chunk;
	}
	return {
		...record,
		choices: (record["choices"] as unknown[]).map((choice) => {
			if (typeof choice !== "object" || choice === null) {
				return choice;
			}
			const entry = choice as Record<string, unknown>;
			const delta = entry["delta"] as Record<string, unknown> | undefined;
			if (delta === undefined || delta === null || delta["tool_calls"] === undefined) {
				return choice;
			}
			return { ...entry, delta: Object.fromEntries(Object.entries(delta).filter(([key]) => key !== "tool_calls")) };
		}),
	};
}
