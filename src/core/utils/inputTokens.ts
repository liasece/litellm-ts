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

/**
 * 预检和分词共用字段范围与消息开销。只在字段内部识别附件，避免把带有
 * type: "image" 的整条消息当成图片而漏掉正文。工具声明始终按完整 JSON 计算。
 * @param messages - 路由使用的消息
 * @param tools - 工具声明
 * @param measureText - 按 token 数或 UTF-8 字节数度量同一段文本
 */
function measureInput(messages: unknown[], tools: unknown, measureText: (text: string) => number): number {
	let count = 3;
	for (const message of messages) {
		const row = message as Record<string, unknown>;
		count += 3;
		for (const [key, value] of Object.entries(row)) {
			if (value === null || value === undefined) {
				continue;
			}
			count += measureText(typeof value === "string" ? value : JSON.stringify(textPayload(value)));
			if (key === "name") {
				count += 1;
			}
		}
	}
	if (tools !== undefined) {
		count += measureText(JSON.stringify(tools));
	}
	return count;
}

let encoding: ReturnType<typeof get_encoding> | undefined;

/**
 * 本地 cl100k 文本与工具估算，不包含各模型特有的图片、音频和文档开销。
 * @param messages
 * @param tools
 */
export function countInputTokens(messages: unknown[], tools?: unknown): number {
	const tokenizer = (encoding ??= get_encoding("cl100k_base"));
	return measureInput(messages, tools, (text) => tokenizer.encode(text, "all").length);
}

/**
 * cl100k 每个 token 至少占一个字节，因此文本的 UTF-8 字节数加上消息开销
 * 足以给出本地分词上界，无需序列化图片，也不代表模型实际的视觉 token 数。
 * @param messages
 * @param tools
 */
export function countInputTokenUpperBound(messages: unknown[], tools?: unknown): number {
	return measureInput(messages, tools, (text) => Buffer.byteLength(text, "utf8"));
}
