/**
 * Responses 工具声明到 Chat 工具声明的纯映射。
 *
 * Responses Lite 把声明放在 `additional_tools`，Codex 还会用 namespace 包一层，并在其中
 * 放 custom 自由文本工具。Chat 只有扁平 function：所以这里把声明统一展开成 chat 名字，
 * 同时保留反向身份，供请求历史与响应/流事件还原。CLIProxyAPI 的 `responses` 工具索引
 * 用同一原则（先保留原始身份，再统一分配 chat 名），否则请求与响应各算一次就会漂移。
 *
 * 映射是单次请求内的纯函数，不读全局状态；响应转换从原始请求再算一次即可。
 */

import { createHash } from "node:crypto";
import { asRecord, asRecordArray, stringAt } from "../../shared/access";
import { CUSTOM_TOOL_INPUT_SCHEMA, customToolDescription } from "../../shared/responsesCustomTool";

/** Chat 函数名上限。 */
const MAX_CHAT_TOOL_NAME = 64;

/** Chat 工具名到 Responses 原始身份的映射。 */
export interface ResponsesChatToolIdentity {
	/** Responses 原始工具名。 */
	readonly name: string;
	/** 原始命名空间；顶层工具缺省。 */
	readonly namespace?: string;
	/** 是否由 custom 自由文本工具折成 function。 */
	readonly custom: boolean;
}

/** 一次请求的工具转换计划。 */
export interface ResponsesChatToolPlan {
	/** 下发给 Chat 上游的工具声明。 */
	readonly tools: Record<string, unknown>[];
	/** chat 名 → Responses 原始身份。 */
	readonly byChatName: Map<string, ResponsesChatToolIdentity>;
	/** 原始身份键 → chat 名。 */
	readonly chatNameByRawName: Map<string, string>;
}

/**
 * 工具声明在有效清单里的原始身份键。
 * @param name - 原始工具名
 * @param namespace - 原始 namespace；顶层工具为 undefined
 */
function rawKey(name: string, namespace: string | undefined): string {
	return `${namespace ?? ""}\u0000${name}`;
}

/**
 * 给展开后的名字做稳定截断；超长时保留可识别尾部并用哈希防碰撞。
 * @param namespace - 命名空间；顶层工具为 undefined
 * @param name - 工具名
 * @param used - 已占用的 chat 名
 */
function allocateChatName(namespace: string | undefined, name: string, used: ReadonlySet<string>): string {
	const qualified = namespace === undefined ? name : `${namespace}__${name}`;
	const base = qualified.replace(/[^a-zA-Z0-9_-]/g, "_");
	if (base.length <= MAX_CHAT_TOOL_NAME && !used.has(base)) {
		return base;
	}
	const digest = createHash("sha256").update(rawKey(name, namespace)).digest("hex").slice(0, 12);
	const prefixLength = MAX_CHAT_TOOL_NAME - digest.length - 1;
	let candidate = `${base.slice(0, prefixLength)}_${digest}`;
	let index = 1;
	while (used.has(candidate)) {
		const suffix = `_${index++}`;
		candidate = `${base.slice(0, prefixLength - suffix.length)}_${digest}${suffix}`;
	}
	return candidate;
}

/**
 * 把一个工具声明转成 Chat function。
 * @param raw - 原始声明（function 或 custom）
 * @param chatName - 分配给 Chat 的函数名
 * @param namespaceDescription - namespace 的公共说明
 * @returns Chat function 工具与原始类型
 */
function convertDeclaredTool(
	raw: Record<string, unknown>,
	chatName: string,
	namespaceDescription: string | undefined,
): { tool: Record<string, unknown>; custom: boolean } {
	const custom = stringAt(raw, "type") === "custom";
	const own = custom ? customToolDescription(raw) : (stringAt(raw, "description")?.trim() ?? undefined);
	const description = [namespaceDescription?.trim(), own]
		.filter((value): value is string => value !== undefined && value.length > 0)
		.join("\n\n");
	const parameters = custom ? structuredClone(CUSTOM_TOOL_INPUT_SCHEMA) : (asRecord(raw["parameters"]) ?? asRecord(raw["input_schema"]));
	const strict = typeof raw["strict"] === "boolean" ? raw["strict"] : undefined;
	// 原始 custom 的 description/format 不应泄漏成 Chat 的未知参数；这里显式建新对象。
	return {
		tool: {
			type: "function",
			function: {
				name: chatName,
				...(description.length > 0 ? { description: description } : {}),
				...(parameters !== undefined ? { parameters: parameters } : {}),
				...(strict !== undefined ? { strict: strict } : {}),
			},
		},
		custom: custom,
	};
}

/**
 * 把一份 Responses 请求里的所有工具声明变成 Chat 工具。
 *
 * 声明来自顶层 `tools` 与 input 里的每个 `additional_tools`。同名声明保留首次出现的
 * 位置，后面的定义生效（与网关 `mergeResponsesToolDeclarations` 的语义一致）；拿到
 * chat 名后写入 `byChatName` 与 `chatNameByRawName`。
 * @param body - 客户端原始 Responses 请求体
 * @returns 供请求、响应和流共用的一次性映射
 */
export function planResponsesChatTools(body: Record<string, unknown>): ResponsesChatToolPlan {
	const declarations: Array<{
		name: string;
		namespace?: string;
		namespaceDescription?: string;
		raw: Record<string, unknown>;
	}> = [];
	const indexByKey = new Map<string, number>();
	const add = (raw: Record<string, unknown>, namespace?: string, namespaceDescription?: string): void => {
		const name = stringAt(raw, "name");
		if (name === undefined || name.length === 0) {
			return;
		}
		const key = rawKey(name, namespace);
		const existing = indexByKey.get(key);
		if (existing !== undefined) {
			declarations[existing]!.raw = raw;
			if (namespaceDescription !== undefined) {
				declarations[existing]!.namespaceDescription = namespaceDescription;
			}
			return;
		}
		indexByKey.set(key, declarations.length);
		declarations.push({
			name: name,
			...(namespace === undefined ? {} : { namespace: namespace, namespaceDescription: namespaceDescription }),
			raw: raw,
		});
	};
	const collect = (tools: unknown[]): void => {
		for (const tool of asRecordArray(tools)) {
			if (stringAt(tool, "type") === "namespace") {
				const namespace = stringAt(tool, "name");
				const namespaceDescription = stringAt(tool, "description");
				const children = tool["tools"];
				if (namespace !== undefined && Array.isArray(children)) {
					for (const child of children) {
						const raw = asRecord(child);
						if (raw !== undefined && (stringAt(raw, "type") === "function" || stringAt(raw, "type") === "custom")) {
							add(raw, namespace, namespaceDescription);
						}
					}
				}
				continue;
			}
			if (stringAt(tool, "type") === "function" || stringAt(tool, "type") === "custom") {
				add(tool);
			}
		}
	};

	collect(Array.isArray(body["tools"]) ? body["tools"] : []);
	for (const item of asRecordArray(body["input"])) {
		if (stringAt(item, "type") !== "additional_tools") {
			continue;
		}
		const tools = item["tools"];
		if (Array.isArray(tools)) {
			collect(tools);
		}
	}

	const used = new Set<string>();
	const tools: Record<string, unknown>[] = [];
	const byChatName = new Map<string, ResponsesChatToolIdentity>();
	const chatNameByRawName = new Map<string, string>();
	for (const declaration of declarations) {
		const chatName = allocateChatName(declaration.namespace, declaration.name, used);
		used.add(chatName);
		const converted = convertDeclaredTool(declaration.raw, chatName, declaration.namespaceDescription);
		tools.push(converted.tool);
		const identity: ResponsesChatToolIdentity = {
			name: declaration.name,
			...(declaration.namespace === undefined ? {} : { namespace: declaration.namespace }),
			custom: converted.custom,
		};
		byChatName.set(chatName, identity);
		chatNameByRawName.set(rawKey(declaration.name, declaration.namespace), chatName);
	}
	return { tools: tools, byChatName: byChatName, chatNameByRawName: chatNameByRawName };
}

/**
 * 按 Responses 的 name + namespace 查 Chat 名；找不到时保持原值。
 * @param plan - 工具计划
 * @param name - Responses 工具名
 * @param namespace - 可选虚拟 namespace
 */
export function chatToolName(plan: ResponsesChatToolPlan, name: string, namespace?: string): string {
	return plan.chatNameByRawName.get(rawKey(name, namespace)) ?? name;
}
