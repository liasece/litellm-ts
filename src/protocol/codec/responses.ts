/**
 * OpenAI Responses 的字段读写。
 *
 * Responses 没有 `finish_reason`，结束状态写在 `status` 与 `incomplete_details.reason`
 * 上；思考文本放在 `reasoning` 条目的 `summary` 或 `content` 里，两处都可能出现，
 * 而 `summary` 有内容时 `content` 是重复的。这里只收编各 pair 都要用的读取逻辑。
 */

import { asRecordArray, stringAt } from "../shared/access";

/**
 * 读取 reasoning 条目的思考文本。
 *
 * 先读 `summary`，为空再读 `content`。两处都为空时返回空串，让调用方自己决定
 * 是丢弃这个条目还是保留占位。
 * @param item - Responses 的 reasoning 条目
 */
export function reasoningItemText(item: Record<string, unknown>): string {
	const texts: string[] = [];
	for (const part of asRecordArray(item["summary"])) {
		const text = stringAt(part, "text");
		if (text !== undefined && text.length > 0) {
			texts.push(text);
		}
	}
	if (texts.length === 0) {
		for (const part of asRecordArray(item["content"])) {
			const text = stringAt(part, "text");
			if (text !== undefined && text.length > 0) {
				texts.push(text);
			}
		}
	}
	return texts.join("");
}
