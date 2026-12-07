/**
 * Anthropic Messages 的字段读写。
 *
 * 只放「Messages 的某个字段长什么样」这类知识：结束原因、用量、缓存标记、图片块。
 * 方向胶水仍留在各 pair 里，因为同一条知识在请求方向和响应方向上的用法不同，
 * 比如 `usage` 在入站方向要减掉缓存，在出站方向要先判断字段在不在。
 *
 * 这里不定义 Messages 的整体报文结构，也不做任何跨协议判断，避免变成中间表示。
 */

import { asRecord, stringAt } from "../shared/access";
import { normalizeErrorType } from "../shared/errors";
import type { FinishReason } from "../shared/finish";
import type { ProtocolUsage } from "../shared/usage";

/** Messages 的结束原因词表。 */
export type AnthropicStopReason = "end_turn" | "max_tokens" | "tool_use" | "refusal";

/**
 * Messages 的 `stop_reason` 归一化成通用结束原因。
 *
 * `model_context_window_exceeded` 与 `max_tokens` 同义，都表示被长度截断；
 * `sensitive` 是安全拦截的旧拼写，和 `refusal` 一起归到内容过滤。
 * @param reason - 上游 `stop_reason`
 */
export function readAnthropicFinish(reason: string | undefined): FinishReason {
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
 * 通用结束原因写成 Messages 的 `stop_reason`。
 *
 * 有工具调用时优先报 `tool_use`，因为 Messages 客户端靠它决定要不要继续跑工具；
 * 但被长度截断或内容过滤时保持原样，否则客户端会把「没跑完」当成「要跑工具」。
 * @param reason - 归一化结束原因
 * @param hasToolCalls - 本次响应是否带工具调用
 */
export function writeAnthropicStopReason(reason: string, hasToolCalls: boolean): AnthropicStopReason {
	if (hasToolCalls && reason !== "length" && reason !== "content_filter") {
		return "tool_use";
	}
	switch (reason) {
		case "length":
			return "max_tokens";
		case "tool_calls":
			return "tool_use";
		case "content_filter":
			return "refusal";
		default:
			return "end_turn";
	}
}

/**
 * 归一化用量写成 Messages 的 `usage`。
 *
 * Messages 的 `input_tokens` 不含缓存命中与缓存写入，所以这里先减掉再分别列出。
 * 减到负数时钳到 0，因为上游偶尔会给出缓存数大于输入数的自相矛盾值。
 * @param usage - 归一化用量
 */
export function encodeAnthropicUsage(usage: ProtocolUsage): Record<string, unknown> {
	const cached = usage.cachedTokens ?? 0;
	const created = usage.cacheCreationTokens ?? 0;
	return {
		input_tokens: Math.max(0, usage.inputTokens - cached - created),
		output_tokens: usage.outputTokens,
		...(cached > 0 ? { cache_read_input_tokens: cached } : {}),
		...(created > 0 ? { cache_creation_input_tokens: created } : {}),
	};
}

/**
 * 读取内容块或工具块上的 `cache_control`。
 *
 * 只保留网关认识的 `type` 与 `ttl`，其余字段丢弃：Anthropic 对未知字段会直接 400，
 * 而不同客户端会把 `cache_control` 写成带额外元数据的对象。
 * @param record - 内容块
 */
export function readAnthropicCacheControl(record: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	const raw = asRecord(record?.["cache_control"]);
	if (raw === undefined) {
		return undefined;
	}
	const type = stringAt(raw, "type");
	if (type === undefined) {
		return undefined;
	}
	const ttl = stringAt(raw, "ttl");
	return ttl === undefined ? { type: type } : { type: type, ttl: ttl };
}

/**
 * 把图片 URL 写成 Messages 的 image 块。
 *
 * data URL 按 base64 写出，普通 URL 走 `source.url`。data URL 里 `;base64` 前后
 * 两种写法都见过，所以先按 `;base64` 判断，再退回按分号切出媒体类型。
 * @param url - 图片地址
 */
export function anthropicImageBlock(url: string): Record<string, unknown> {
	const comma = url.indexOf(",");
	const prefix = url.slice(0, comma);
	if (url.startsWith("data:") && prefix.endsWith(";base64")) {
		const mediaType = url.slice(5, prefix.length - 7) || "image/png";
		return { type: "image", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) } };
	}
	if (url.startsWith("data:")) {
		const mediaType = url.slice(5, comma).split(";")[0] || "image/png";
		return { type: "image", source: { type: "base64", media_type: mediaType, data: url.slice(comma + 1) } };
	}
	return { type: "image", source: { type: "url", url: url } };
}

/**
 * 把任意上游错误体写成 Messages 形状的 error。
 *
 * Messages 的错误是两层的 `{ type: "error", error: { type, message } }`，外层 `type`
 * 固定，内层 `type` 是归一化后的分类。上游把 `message` 放在 `error` 里或平铺在顶层
 * 的情况都有，这里统一收口，避免每对协议各写一份相同的兜底。
 * @param body - 上游错误响应体
 */
export function encodeAnthropicError(body: Record<string, unknown>): Record<string, unknown> {
	const record = asRecord(body["error"]) ?? body;
	const message = stringAt(record, "message") ?? stringAt(body, "message") ?? "上游请求失败";
	const type = stringAt(record, "type") ?? stringAt(record, "status") ?? stringAt(record, "code") ?? "upstream_error";
	return { type: "error", error: { type: normalizeErrorType(type), message: message } };
}

/**
 * 把 Messages 的 `content` 字段展开成内容块列表。
 *
 * Messages 允许 `content` 是字符串（等价于一个 text 块）或内容块数组；空字符串按
 * 空列表处理，因为下游遍历时不需要一个空 text 块。
 * @param content - `content` 字段
 */
export function anthropicContentParts(content: unknown): readonly unknown[] {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [content];
	}
	return Array.isArray(content) ? content : [];
}
