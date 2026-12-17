/**
 * OpenKodo 的模型 → 上游协议判定。
 *
 * OpenKodo 公开目录里的每个模型都带 `provider` 与 `capabilities`：Anthropic 厂商的
 * 模型走 Messages，其余模型在声明了 `responses` 能力时走 Responses，否则走 Chat
 * Completions（官方文档与社区插件都确认它是所有对话模型的基线面）。元信息里已经
 * 归一化过的 `protocol` 优先，本模块只在元信息未到达时兜底。
 *
 * 名称前缀只在完全没有目录元信息时使用（冷启动、目录刷新失败）。它反映当前目录
 * 快照，不作为唯一依据：元信息会随上游新模型更新，前缀表必然滞后。
 */

import type { SubscriptionWireProtocol } from "./types";

/** 名称前缀兜底：按顺序匹配，命中即返回。 */
const PREFIX_PROTOCOLS: ReadonlyArray<readonly [string, SubscriptionWireProtocol]> = [
	["claude", "messages"],
	["gpt", "responses"],
	["deepseek", "responses"],
	["muse", "responses"],
];

/**
 * 判断一个目录条目是否可承接文本对话。
 *
 * 公开目录的 `kind` 会把图片、视频等非对话模型也列出来；它们不进入本适配器的
 * 目录。`is_active` 与 `coming_soon` 是上游自己的可用性开关。输出模态非文本的
 * 条目同样不是对话模型。
 * @param record - 目录条目
 */
export function isOpenKodoChatEntry(record: Record<string, unknown>): boolean {
	if (record["is_active"] === false || record["coming_soon"] === true) {
		return false;
	}
	const kind = record["kind"];
	if (typeof kind === "string" && kind.trim().length > 0 && kind.trim().toLowerCase() !== "chat") {
		return false;
	}
	const architecture = record["architecture"];
	if (architecture !== null && typeof architecture === "object" && !Array.isArray(architecture)) {
		const outputs = (architecture as Record<string, unknown>)["output_modalities"];
		if (Array.isArray(outputs) && outputs.length > 0) {
			const hasText = outputs.some((item) => typeof item === "string" && item.trim().toLowerCase() === "text");
			if (!hasText) {
				return false;
			}
		}
	}
	return true;
}

/**
 * 从目录条目读供应商名（小写）。
 * @param record - 目录条目
 */
export function openKodoVendor(record: Record<string, unknown>): string | undefined {
	const value = record["provider"];
	if (typeof value !== "string") {
		return undefined;
	}
	const vendor = value.trim().toLowerCase();
	return vendor.length > 0 && vendor !== "openkodo" ? vendor : undefined;
}

/**
 * 按目录条目决定上游协议。
 *
 * 无 `provider` 的条目（账号目录只有 `owned_by=openkodo`）仍可按 `capabilities`
 * 判断 Responses；两者都没有时默认 Chat Completions。
 * @param record - 目录条目
 */
export function openKodoProtocolFromRecord(record: Record<string, unknown>): SubscriptionWireProtocol {
	if (openKodoVendor(record) === "anthropic") {
		return "messages";
	}
	const capabilities = record["capabilities"];
	if (Array.isArray(capabilities)) {
		const hasResponses = capabilities.some((item) => typeof item === "string" && item.trim().toLowerCase() === "responses");
		if (hasResponses) {
			return "responses";
		}
	}
	return "chat";
}

/**
 * 元信息缺失时按模型名前缀决定协议。
 * @param model - 上游模型 ID
 */
export function openKodoProtocolForModel(model: string): SubscriptionWireProtocol {
	const name = model.trim().toLowerCase();
	for (const [prefix, protocol] of PREFIX_PROTOCOLS) {
		if (name.startsWith(prefix)) {
			return protocol;
		}
	}
	return "chat";
}
