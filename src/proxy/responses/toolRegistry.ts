/**
 * 工具名与工具声明在 Responses 与 chat 之间的转换。
 *
 * 两种协议对函数名约束不同（chat 有长度与字符集上限，命名空间要压平），而且能力层会给上游
 * 注入 `litellm__` 私有工具。名称映射与其逆向还原必须共用同一张注册表，所以集中在这个文件，
 * 而不是散落在各转换步骤里。
 */

import { createHash } from "node:crypto";
import type { ResponsesFunctionTool, ResponsesNamespaceTool, ResponsesTool, ResponsesToolName, ResponsesToolRegistry } from "./types";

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
 * 把客户端工具声明编译成 chat 与 Responses 两套形态，并保留双向名称映射。
 *
 * 顶层函数工具沿用原名；命名空间工具压平成 `namespace__name`，重名或超长时追加摘要。
 * @param tools - 客户端声明的工具列表
 * @returns 本次请求的工具名映射表
 */
export function buildResponsesToolRegistry(tools: ResponsesTool[] | undefined): ResponsesToolRegistry {
	const chatTools: Record<string, unknown>[] = [];
	const responsesTools: Record<string, unknown>[] = [];
	const chatNameByResponsesName = new Map<string, string>();
	const responsesNameByChatName = new Map<string, ResponsesToolName>();
	const usedNames = new Set<string>();
	const sourceTools = Array.isArray(tools) ? tools : [];

	for (const value of sourceTools) {
		if (value?.type !== "function" || typeof value.name !== "string") {
			continue;
		}
		const tool = value as ResponsesFunctionTool;
		usedNames.add(tool.name);
		chatNameByResponsesName.set(responsesToolKey(tool.name), tool.name);
		responsesNameByChatName.set(tool.name, { name: tool.name });
	}

	for (const value of sourceTools) {
		if (value?.type === "function" && typeof value.name === "string") {
			const tool = value as ResponsesFunctionTool;
			chatTools.push(buildChatFunctionTool(tool, tool.name));
			responsesTools.push(structuredClone(tool) as unknown as Record<string, unknown>);
			continue;
		}
		if (value?.type === "namespace" && typeof value.name === "string" && Array.isArray((value as ResponsesNamespaceTool).tools)) {
			const namespaceTool = value as ResponsesNamespaceTool;
			responsesTools.push(structuredClone(namespaceTool) as unknown as Record<string, unknown>);
			for (const nestedValue of namespaceTool.tools) {
				if (nestedValue?.type !== "function" || typeof nestedValue.name !== "string") {
					continue;
				}
				const chatName = createNamespacedChatToolName(namespaceTool.name, nestedValue.name, usedNames);
				usedNames.add(chatName);
				chatNameByResponsesName.set(responsesToolKey(nestedValue.name, namespaceTool.name), chatName);
				responsesNameByChatName.set(chatName, { name: nestedValue.name, namespace: namespaceTool.name });
				chatTools.push(buildChatFunctionTool(nestedValue, chatName, namespaceTool.description));
			}
			continue;
		}
		if (typeof value === "object" && value !== null) {
			responsesTools.push(structuredClone(value) as unknown as Record<string, unknown>);
		}
	}

	return {
		chatTools: chatTools,
		responsesTools: responsesTools,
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
	if (choice["type"] === "function" && typeof choice["name"] === "string") {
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
