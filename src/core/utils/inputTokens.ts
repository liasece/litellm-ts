import { get_encoding } from "tiktoken";

function textPayload(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(textPayload);
	}
	if (value && typeof value === "object") {
		const row = value as Record<string, unknown>;
		if (["image", "image_url", "input_image", "input_audio", "audio", "input_file", "file", "document"].includes(String(row["type"]))) {
			return { type: row["type"] };
		}
		return Object.fromEntries(Object.entries(row).map(([key, item]) => [key, textPayload(item)]));
	}
	return value;
}

let encoding: ReturnType<typeof get_encoding> | undefined;

/**
 * Local cl100k text/tool estimate excludes binary attachments and provider-specific image/audio/document token costs.
 * @param messages
 * @param tools
 */
export function countInputTokens(messages: unknown[], tools?: unknown): number {
	encoding ??= get_encoding("cl100k_base");
	let count = 3;
	for (const message of messages) {
		const row = message as Record<string, unknown>;
		count += 3;
		for (const [key, value] of Object.entries(row)) {
			if (value === null || value === undefined) {
				continue;
			}
			count += encoding.encode(typeof value === "string" ? value : JSON.stringify(textPayload(value)), "all").length;
			if (key === "name") {
				count += 1;
			}
		}
	}
	if (tools !== undefined) {
		count += encoding.encode(JSON.stringify(tools), "all").length;
	}
	return count;
}

/**
 * 输入 token 的字节上界：messages 与 tools 的 JSON UTF-8 字节数。
 *
 * token 数不会超过字节数（每个 token 至少占一个字节），所以当这个值不超过模型的输入
 * 上限时，可以不做 cl100k 分词就判定「不会超窗」。图片等二进制字段会被算进字节数却
 * 不计入 token 数，因此它只是保守上界，不会放松原有的超窗限制。
 * @param messages
 * @param tools
 */
export function countInputTokenUpperBound(messages: unknown[], tools?: unknown): number {
	let bytes = Buffer.byteLength(JSON.stringify(messages), "utf8");
	if (tools !== undefined) {
		bytes += Buffer.byteLength(JSON.stringify(tools), "utf8");
	}
	return bytes;
}
