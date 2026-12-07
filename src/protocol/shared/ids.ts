/**
 * 协议 ID 的生成与归一化。
 *
 * 各协议对 ID 的前缀和字符集要求不同，而客户端和上游都可能给出任意形状的 ID，
 * 所以写回响应前统一在出口处归一化一次。
 */

import { randomUUID } from "node:crypto";

/**
 * 生成带前缀的 ID。
 * @param prefix - 前缀，如 msg
 */
export function generateId(prefix: string): string {
	return `${prefix}_${randomUUID().replace(/-/g, "")}`;
}

/**
 * 把任意响应 ID 归一化为 Anthropic 风格 ID。
 * @param id - 上游 ID
 */
export function toAnthropicId(id: string | undefined): string {
	if (id === undefined || id.length === 0) {
		return generateId("msg");
	}
	return id.startsWith("msg_") ? id : `msg_${id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/**
 * 把任意响应 ID 归一化为 Responses 风格 ID。
 * @param id - 上游 ID
 */
export function toResponsesId(id: string | undefined): string {
	if (id === undefined || id.length === 0) {
		return generateId("resp");
	}
	if (id.startsWith("resp_")) {
		return id;
	}
	const dash = id.indexOf("-");
	const suffix = dash >= 0 ? id.slice(dash + 1) : id;
	return `resp_${suffix.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

/**
 * 把工具调用 ID 归一化为 Anthropic 可接受的字符集。
 * @param id - 原始 ID
 */
export function sanitizeToolId(id: string | undefined): string {
	if (id === undefined || id.length === 0) {
		return generateId("toolu");
	}
	const sanitized = id.replace(/[^A-Za-z0-9_-]/g, "_");
	return sanitized.length > 0 ? sanitized : generateId("toolu");
}
