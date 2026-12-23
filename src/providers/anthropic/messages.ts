/**
 * OpenAI 消息 -> Anthropic 消息形态
 *
 * 负责把 OpenAI chat 的 messages 数组拆成 system 列表与 anthropic messages，
 * 以及 user_id、stop sequences 这类请求侧字段的规范化。这些转换只依赖入参，
 * 不碰 API base 与网络，所以从 Provider 类里拆出来，让请求组装只负责拼装。
 */

import type { AnthropicContentBlock } from "../../types/anthropic";
import type { Message } from "../../types/openai";
import type { AnthropicSystemMessageContent } from "./types";
import { ANTHROPIC_BILLING_HEADER_PREFIX } from "../../protocol/shared/anthropicBillingHeader";

/**
 * 把 OpenAI chat messages 拆成 system 列表与 Anthropic messages。
 *
 * system/developer 消息汇总进 system 列表；tool 消息转成 tool_result 块；
 * assistant 的 tool_calls 转成 tool_use 块。传入数组不会被修改。
 * @param messages - OpenAI 消息数组
 */
export function toAnthropicMessages(messages: Message[]): {
	/** 汇总后的 system 内容；没有可用的 system 消息时为 undefined */
	system?: string | AnthropicSystemMessageContent[];
	/** 转换后的 Anthropic 消息数组 */
	anthropicMessages: Array<{
		/** 消息角色 */
		role: string;
		/** 消息内容，字符串或内容块数组 */
		content: unknown;
	}>;
} {
	const systemList: AnthropicSystemMessageContent[] = [];
	const result: Array<{
		role: string;
		content: unknown;
	}> = [];

	for (const msg of messages) {
		if (msg.role === "system" || msg.role === "developer") {
			const storedCacheControl = (msg as unknown as Record<string, unknown>).cache_control as Record<string, unknown> | undefined;
			if (typeof msg.content === "string") {
				if (!msg.content) {
					continue;
				}
				if (msg.content.startsWith(ANTHROPIC_BILLING_HEADER_PREFIX)) {
					continue;
				}
				const entry: AnthropicSystemMessageContent = { type: "text", text: msg.content };
				if (storedCacheControl) {
					entry.cache_control = storedCacheControl;
				}
				systemList.push(entry);
			} else if (Array.isArray(msg.content)) {
				for (const sub of msg.content as Array<Record<string, unknown>>) {
					const textValue = sub.text as string | undefined;
					if (sub.type === "text" && !textValue) {
						continue;
					}
					if (sub.type === "text" && textValue && textValue.startsWith(ANTHROPIC_BILLING_HEADER_PREFIX)) {
						continue;
					}
					const entry: AnthropicSystemMessageContent = { type: (sub.type as string) ?? "text", text: textValue ?? "" };
					if (sub.cache_control) {
						entry.cache_control = sub.cache_control as Record<string, unknown>;
					}
					systemList.push(entry);
				}
			}
			continue;
		}
		if (msg.role === "tool") {
			const toolMsg = msg as unknown as Record<string, unknown>;
			const toolCallId = toolMsg.tool_call_id as string;
			const content = toolMsg.content;
			if (Array.isArray(content)) {
				result.push({
					role: "user",
					content: [{ type: "tool_result", tool_use_id: toolCallId, content: content as unknown[] }],
				});
			} else {
				result.push({ role: "user", content: [{ type: "tool_result", tool_use_id: toolCallId, content: content ?? "" }] });
			}
			continue;
		}
		if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
			const content: AnthropicContentBlock[] = [];
			const storedRefusal = (msg as unknown as Record<string, unknown>).refusal;
			if (msg.content || storedRefusal) {
				content.push({ type: "text", text: msg.content ?? "" });
			}
			for (const tc of msg.tool_calls) {
				let input: Record<string, unknown>;
				try {
					input = JSON.parse(tc.function.arguments) as Record<string, unknown>;
				} catch {
					input = {};
				}
				content.push({ type: "tool_use", id: tc.id, name: tc.function.name, input: input } as AnthropicContentBlock);
			}
			const storedCacheControl = (msg as unknown as Record<string, unknown>).cache_control as Record<string, unknown> | undefined;
			const resultEntry: Record<string, unknown> = { role: "assistant", content: content };
			if (storedCacheControl) {
				resultEntry.cache_control = storedCacheControl;
			}
			result.push(
				resultEntry as {
					role: string;
					content: unknown;
				},
			);
			continue;
		}
		// user message with potential image content
		if (msg.role === "user" && Array.isArray(msg.content)) {
			const contentParts: unknown[] = [];
			for (const part of msg.content as Array<Record<string, unknown>>) {
				if (part.type === "image_url") {
					const imageUrl = part.image_url as Record<string, unknown> | undefined;
					if (imageUrl) {
						const url = imageUrl.url as string | undefined;
						if (url && url.startsWith("data:image/")) {
							const match = /^data:image\/([a-zA-Z0-9]+);base64,(.+)$/.exec(url);
							if (match) {
								contentParts.push({
									type: "image",
									source: { type: "base64", media_type: `image/${match[1]}`, data: match[2] },
								});
							} else {
								contentParts.push(part);
							}
						} else if (url) {
							contentParts.push({ type: "text", text: `[Image: ${url}]` });
						}
					}
				} else if (part.type === "text") {
					contentParts.push(part);
				} else {
					contentParts.push(part);
				}
			}
			result.push({ role: msg.role, content: contentParts.length > 0 ? contentParts : [{ type: "text", text: "" }] });
			continue;
		}
		result.push({ role: msg.role, content: [{ type: "text", text: msg.content ?? "" }] });
	}

	const systemResult: string | AnthropicSystemMessageContent[] | undefined = systemList.length > 0 ? systemList : undefined;

	return { system: systemResult, anthropicMessages: result };
}

/**
 * 把 system 消息转成 Anthropic system 内容块，并从传入数组里就地删除这些消息。
 * @param messages - 会被就地修改的消息数组
 */
export function translateSystemMessages(messages: Message[]): AnthropicSystemMessageContent[] {
	const result: AnthropicSystemMessageContent[] = [];
	const toRemove: number[] = [];
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i]!;
		if (msg.role !== "system") {
			continue;
		}
		toRemove.push(i);
		const storedCacheControl = (msg as unknown as Record<string, unknown>).cache_control as Record<string, unknown> | undefined;
		if (typeof msg.content === "string") {
			if (!msg.content) {
				continue;
			}
			if (msg.content.startsWith(ANTHROPIC_BILLING_HEADER_PREFIX)) {
				continue;
			}
			const entry: AnthropicSystemMessageContent = { type: "text", text: msg.content };
			if (storedCacheControl) {
				entry.cache_control = storedCacheControl;
			}
			result.push(entry);
		} else if (Array.isArray(msg.content)) {
			for (const sub of msg.content as Array<Record<string, unknown>>) {
				const textValue = sub.text as string | undefined;
				if (sub.type === "text" && !textValue) {
					continue;
				}
				if (sub.type === "text" && textValue && textValue.startsWith(ANTHROPIC_BILLING_HEADER_PREFIX)) {
					continue;
				}
				const entry: AnthropicSystemMessageContent = { type: (sub.type as string) ?? "text", text: textValue ?? "" };
				if (sub.cache_control) {
					entry.cache_control = sub.cache_control as Record<string, unknown>;
				}
				result.push(entry);
			}
		}
	}
	for (let i = toRemove.length - 1; i >= 0; i--) {
		messages.splice(toRemove[i]!, 1);
	}
	return result;
}

/**
 * 把 user 字段规范成 Anthropic 接受的 user_id，邮箱、电话等敏感形态返回 undefined。
 * @param user - 调用方传入的 user 原值
 */
export function normalizeUserId(user: unknown): string | undefined {
	if (typeof user !== "string") {
		return undefined;
	}

	const emailPattern = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
	if (emailPattern.test(user)) {
		return undefined;
	}

	const phonePattern = /^\+?[\d\s()-]{7,}$/;
	if (phonePattern.test(user)) {
		return undefined;
	}

	const anthropicPattern = /^[a-zA-Z0-9_-]+$/;

	if (user.startsWith("{")) {
		try {
			const parsed = JSON.parse(user) as Record<string, unknown>;
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				const deviceId = (parsed.device_id as string) ?? "";
				const accountUuid = (parsed.account_uuid as string) ?? "";
				const sessionId = (parsed.session_id as string) ?? "";
				if (deviceId || accountUuid || sessionId) {
					const reconstructed = `user_${deviceId}_account_${accountUuid}_session_${sessionId}`;
					if (anthropicPattern.test(reconstructed)) {
						return reconstructed;
					}
				}
				if (typeof parsed.user_id === "string" && anthropicPattern.test(parsed.user_id)) {
					return parsed.user_id;
				}
			}
		} catch {
			/* not JSON */
		}
		return undefined;
	}

	if (anthropicPattern.test(user)) {
		return user;
	}
	return undefined;
}

/**
 * 把 stop 字段映射成 Anthropic stop_sequences，并丢弃空串。
 * @param stop - stop 原值，字符串或字符串数组
 * @param dropParams - 为 true 时额外过滤纯空白字符串
 */
export function mapStopSequences(stop: unknown, dropParams = false): string[] | undefined {
	if (typeof stop === "string") {
		if (stop.trim() === "") {
			return undefined;
		}
		return [stop];
	}
	if (Array.isArray(stop)) {
		const filtered = dropParams
			? stop.filter((v) => typeof v === "string" && v.trim() !== "")
			: stop.filter((v) => typeof v === "string");
		return filtered.length > 0 ? filtered : undefined;
	}
	return undefined;
}
