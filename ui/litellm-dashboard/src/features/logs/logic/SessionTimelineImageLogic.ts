import { sessionTimelineImageUrl } from "../data/SessionTimelineImage";
import type { MessagePart } from "../support/PrettyMessagesModels";
import { asRecord } from "./PrettyMessagesBlocksLogic";

/**
 * 解析一个消息部分最终可交给 `<img>` 的地址。
 *
 * 优先按需引用；旧日志/小图继续支持 data URI 与 http(s)。`litellm_truncated` 是
 * 真正落库失败的标记，不能当图片地址。
 * @param part - 消息内容块
 */
export function messageImageSource(part: MessagePart): string | undefined {
	const record = asRecord(part.data);
	const reference = record?.imageRef;
	if (typeof reference === "string" && reference.length > 0) {
		return sessionTimelineImageUrl(reference);
	}
	const candidate = typeof record?.src === "string" ? record.src : part.text;
	return typeof candidate === "string" &&
		!candidate.includes("litellm_truncated") &&
		/^(?:data:image\/(?:png|jpe?g|webp|gif);base64,|https?:\/\/)/i.test(candidate)
		? candidate
		: undefined;
}
