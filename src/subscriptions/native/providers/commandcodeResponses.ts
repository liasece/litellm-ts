/**
 * CommandCode 原生 Responses 路由的 Codex 工具兼容层。
 *
 * CommandCode 的 `/responses` 能接受 namespace 容器，但不能把 `custom` 工具声明放在
 * 顶层，也不能接受 `additional_tools` 输入条目。于是这里只做三件最小改写：把声明
 * 条目提升到顶层、把 custom 工具（包括 namespace 内的）换成带 `input: string` 的
 * function、把历史里的 custom 调用改回对应 function 调用。响应方向用登记表还原成
 * `custom_tool_call` 与 `custom_tool_call_input.done`，不能只还原名字而留下普通
 * `function_call_arguments`——Codex 会据此尝试用错误参数调用 `exec`。
 *
 * 普通 namespace 函数工具保持原样；这与 OpenCode 的“全拍平”不同，避免扩大对
 * CommandCode 现有 Responses 请求的影响。CLIProxyAPI 的恢复测试和 Magpie 的自适应
 * 降级都说明：custom 必须按自由文本包装，返回时也要恢复其事件形状。
 */

import { ApiError } from "../../../core/api/ApiError";
import { CUSTOM_TOOL_INPUT_SCHEMA, customToolDescription } from "../../../protocol/shared/responsesCustomTool";
import { commandCodeNamespacedToolName } from "./commandcodeProtocol";
import {
	createResponseToolRegistry,
	flattenToolName,
	restoreResponsesBody,
	restoreResponsesEvent,
	type ResponseToolRegistry,
} from "./opencodeResponses";

/**
 * 工具名是 JSON 对象里必填的非空字符串。
 * @param tool - 工具声明
 */
function toolNameOf(tool: Record<string, unknown>): string | undefined {
	const name = tool["name"];
	return typeof name === "string" && name.trim().length > 0 ? name : undefined;
}

/**
 * 把 custom 工具声明换成带 input 参数的 function 声明。
 * @param tool - 原始 custom 声明
 * @param wireName - 发给上游的函数名
 * @param namespaceDescription - 原 namespace 的公共说明
 */
function customToFunction(tool: Record<string, unknown>, wireName: string, namespaceDescription?: string): Record<string, unknown> {
	const rest: Record<string, unknown> = { ...tool };
	delete rest["format"];
	const description = [namespaceDescription, customToolDescription(tool)]
		.filter((value): value is string => value !== undefined && value.trim().length > 0)
		.join("\n\n");
	return {
		...rest,
		type: "function",
		name: wireName,
		description: description,
		parameters: structuredClone(CUSTOM_TOOL_INPUT_SCHEMA),
	};
}

/**
 * 把一个 namespace 里的 custom 子工具移到顶层扁平函数。
 *
 * 普通 function 子工具留在原 namespace 容器；归一化后再也不会有 custom 子工具，
 * CommandCode 才不会因为提升后的 custom 子工具返回 `param: tools`。
 * @param namespace - namespace 工具声明
 * @param registry - 请求的工具登记表
 * @returns 保留的 namespace 容器（没有子工具时为 undefined）与移出的 custom 函数
 */
function normalizeNamespaceTool(
	namespace: Record<string, unknown>,
	registry: ResponseToolRegistry,
): { container?: Record<string, unknown>; customFunctions: Record<string, unknown>[] } {
	const namespaceName = toolNameOf(namespace);
	const children = namespace["tools"];
	if (namespaceName === undefined || !Array.isArray(children)) {
		return { customFunctions: [] };
	}
	const namespaceDescription = typeof namespace["description"] === "string" ? namespace["description"] : undefined;
	const remaining: unknown[] = [];
	const customFunctions: Record<string, unknown>[] = [];
	for (const child of children) {
		if (child === null || typeof child !== "object" || Array.isArray(child)) {
			remaining.push(child);
			continue;
		}
		const tool = child as Record<string, unknown>;
		const name = toolNameOf(tool);
		if (tool["type"] !== "custom") {
			remaining.push(child);
			// 旧适配器只从顶层 tools 建 namespace 索引。来自 additional_tools 的
			// namespace 被提升后，响应侧也必须有同一份索引；custom 的索引另行登记。
			if (tool["type"] === "function" && name !== undefined) {
				registry.identities.set(commandCodeNamespacedToolName(namespaceName, name), {
					name: name,
					namespace: namespaceName,
					isCustom: false,
				});
			}
			continue;
		}
		if (name === undefined) {
			continue;
		}
		const wireName = flattenToolName(name, namespaceName);
		registry.identities.set(wireName, { name: name, namespace: namespaceName, isCustom: true });
		customFunctions.push(customToFunction(tool, wireName, namespaceDescription));
	}
	if (customFunctions.length === 0) {
		return { container: namespace, customFunctions: [] };
	}
	if (remaining.length === 0) {
		return { customFunctions: customFunctions };
	}
	return { container: { ...namespace, tools: remaining }, customFunctions: customFunctions };
}

/**
 * 规范化一份入口为 Responses 的 CommandCode 请求体。
 *
 * 仅在请求确含 `additional_tools` 或 custom 工具时才会改写声明/历史；普通 namespace
 * 函数声明的引用与字段保持不变。未知工具、reasoning 与 compaction 原样透传，不会
 * 把其他上游需要的兼容处理复制到 CommandCode。
 * @param body - 桥接层已完成协议转换的上游 Responses 请求体
 * @returns 规范化后的请求体与本次请求的工具登记表
 * @throws {ApiError} `additional_tools` 条目缺少 tools 数组或 input 非数组时
 */
export function prepareCommandCodeResponsesBody(body: Record<string, unknown>): {
	body: Record<string, unknown>;
	registry: ResponseToolRegistry;
} {
	const cloned = structuredClone(body) as Record<string, unknown>;
	const registry = createResponseToolRegistry();
	const rawInput = cloned["input"];
	if (rawInput !== undefined && rawInput !== null && typeof rawInput !== "string" && !Array.isArray(rawInput)) {
		throw ApiError.badRequest("input 必须是字符串或条目数组");
	}
	let input = Array.isArray(rawInput) ? rawInput : undefined;
	let inputTouched = false;
	const additionalTools: unknown[] = [];
	if (input) {
		const kept: unknown[] = [];
		for (const item of input) {
			if (item !== null && typeof item === "object" && !Array.isArray(item)) {
				const record = item as Record<string, unknown>;
				if (record["type"] === "additional_tools") {
					const tools = record["tools"];
					if (!Array.isArray(tools)) {
						throw ApiError.badRequest("additional_tools 条目必须包含 tools 数组");
					}
					additionalTools.push(...tools);
					inputTouched = true;
					continue;
				}
			}
			kept.push(item);
		}
		if (inputTouched) {
			input = kept;
			cloned["input"] = kept;
		}
	}
	const rawTools = cloned["tools"];
	if (rawTools !== undefined && rawTools !== null && !Array.isArray(rawTools)) {
		throw ApiError.badRequest("tools 必须是工具数组");
	}
	const declared = Array.isArray(rawTools) ? rawTools : [];
	const inputTools = [...declared, ...additionalTools];
	const normalizedTools: unknown[] = [];
	for (const raw of inputTools) {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
			normalizedTools.push(raw);
			continue;
		}
		const tool = raw as Record<string, unknown>;
		if (tool["type"] === "custom") {
			const name = toolNameOf(tool);
			if (name !== undefined) {
				registry.identities.set(name, { name: name, isCustom: true });
				normalizedTools.push(customToFunction(tool, name));
				continue;
			}
		}
		if (tool["type"] === "namespace" && Array.isArray(tool["tools"])) {
			const normalized = normalizeNamespaceTool(tool, registry);
			if (normalized.container !== undefined) {
				normalizedTools.push(normalized.container);
			}
			normalizedTools.push(...normalized.customFunctions);
			continue;
		}
		normalizedTools.push(raw);
	}
	if (declared.length > 0 || additionalTools.length > 0) {
		cloned["tools"] = normalizedTools;
	}
	if (input) {
		const rewritten = rewriteCustomHistory(input, registry);
		if (rewritten.changed) {
			cloned["input"] = rewritten.items;
		}
	}
	rewriteCustomToolChoice(cloned, registry);
	return { body: cloned, registry: registry };
}

/**
 * 把历史 custom 调用/结果改成 Chat-风格的 function 调用/结果。
 * @param items - 已移除 additional_tools 的输入条目
 * @param registry - 本次请求的工具登记表
 */
function rewriteCustomHistory(
	items: readonly unknown[],
	registry: ResponseToolRegistry,
): { readonly items: unknown[]; readonly changed: boolean } {
	let changed = false;
	const rewritten = items.map((raw) => {
		if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
			return raw;
		}
		const item = raw as Record<string, unknown>;
		if (item["type"] === "custom_tool_call") {
			changed = true;
			const name = toolNameOf(item) ?? "";
			const namespace = typeof item["namespace"] === "string" ? item["namespace"] : undefined;
			const wireName = namespace === undefined ? name : flattenToolName(name, namespace);
			if (registry.identities.has(wireName) !== true) {
				registry.identities.set(wireName, {
					name: name,
					...(namespace === undefined ? {} : { namespace: namespace }),
					isCustom: true,
				});
			}
			const next: Record<string, unknown> = { ...item, type: "function_call", name: wireName };
			if (Object.hasOwn(next, "input")) {
				next["arguments"] = JSON.stringify({ input: next["input"] });
				delete next["input"];
			}
			delete next["namespace"];
			return next;
		}
		if (item["type"] === "custom_tool_call_output") {
			changed = true;
			return { ...item, type: "function_call_output" };
		}
		return raw;
	});
	return { items: rewritten, changed: changed };
}

/**
 * 把指向 custom 工具的 tool_choice 改成同一个扁平 function 名。
 * @param body - 请求体
 * @param registry - 本次请求的工具登记表
 */
function rewriteCustomToolChoice(body: Record<string, unknown>, registry: ResponseToolRegistry): void {
	const choice = body["tool_choice"];
	if (choice === null || typeof choice !== "object" || Array.isArray(choice)) {
		return;
	}
	const record = choice as Record<string, unknown>;
	const name = toolNameOf(record);
	if (name === undefined) {
		return;
	}
	const namespace = typeof record["namespace"] === "string" ? record["namespace"] : undefined;
	const wireName = namespace === undefined ? name : flattenToolName(name, namespace);
	const identity = registry.identities.get(wireName);
	const custom = record["type"] === "custom" || identity?.isCustom === true;
	if (!custom) {
		return;
	}
	body["tool_choice"] = { ...record, type: "function", name: wireName };
	delete (body["tool_choice"] as Record<string, unknown>)["namespace"];
}

/**
 * 还原非流式 Responses 响应里的 custom / namespace 条目。
 * @param registry - 本次请求的工具登记表
 * @param body - 上游响应体
 */
export function restoreCommandCodeResponsesBody(registry: ResponseToolRegistry, body: Record<string, unknown>): Record<string, unknown> {
	return restoreResponsesBody(registry, body, { restoreCustom: true });
}

/**
 * 还原 Responses 流事件里的 custom / namespace 条目。
 *
 * 上游发的是 function_call_arguments.delta；custom 的 input 是自由文本，不能把 JSON
 * 分片原样当成 input delta。该工具调用已由 output_item.added 登记为 custom 时直接
 * 丢弃该 delta，等 arguments.done 转成 `custom_tool_call_input.done`；否则 Codex
 * 会同时收到互相矛盾的两种参数事件。返回 null 表示 bridge 不向客户端发这一帧。
 * @param registry - 本次请求的工具登记表
 * @param event - 上游 Responses SSE 事件
 */
export function restoreCommandCodeResponsesEvent(
	registry: ResponseToolRegistry,
	event: Record<string, unknown>,
): Record<string, unknown> | null {
	const type = typeof event["type"] === "string" ? event["type"] : "";
	const itemId = typeof event["item_id"] === "string" ? event["item_id"] : undefined;
	const wireName = typeof event["name"] === "string" ? event["name"] : undefined;
	const customBefore =
		type === "response.function_call_arguments.delta" &&
		((itemId !== undefined && registry.customItems.has(itemId)) ||
			(wireName !== undefined && registry.identities.get(wireName)?.isCustom === true));
	const restored = restoreResponsesEvent(registry, event, { restoreCustom: true });
	if (customBefore) {
		return null;
	}
	return restored;
}
