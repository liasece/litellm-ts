/**
 * DeepSeek 原生 Anthropic Messages 的思考回显补齐。
 *
 * 官方契约：thinking 模式下，历史里由工具调用产生的 assistant 消息必须带回
 * thinking 或 redacted_thinking 块，否则返回 400
 * `The `content[].thinking` in the thinking mode must be passed back to the API`。
 * 2026-12-03 生产请求 ac8491a7 在跨供应商回退到 deepseek/deepseek-v4-flash 时命中，
 * 同一段历史在 opencode-go 上正常。2026-12-04 探针确认：
 * 1. assistant 工具调用不带 thinking 时 400；
 * 2. 每条消息内容最前面补 {type:"thinking",thinking:"",signature:""} 后 200；
 * 3. 把 thinking 设为 disabled 也 200；
 * 4. 请求完全不带 thinking 字段时仍按 thinking 模式校验，同样 400。
 *
 * 跨上游回退会把整段历史搬到 DeepSeek，而其中大量回合由其他供应商产生、本来就没有思考块。
 * 这里只补结构占位，不伪造思考内容；已有 thinking/redacted_thinking 的消息保持原样。
 */

/** 占位 thinking 块；thinking 与 signature 都为空，与探针通过的那版一致。 */
export const DEEPSEEK_ANTHROPIC_THINKING_PLACEHOLDER = { type: "thinking", thinking: "", signature: "" } as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 请求已经显式关闭 thinking 时，上游不校验回显，保持原样。
 * @param body - Anthropic Messages 请求体
 */
function isThinkingDisabled(body: Record<string, unknown>): boolean {
	const thinking = body["thinking"];
	return isRecord(thinking) && thinking["type"] === "disabled";
}

/**
 * 为缺少思考块的 assistant 工具调用补占位 thinking。
 *
 * 返回同一个对象表示无需改写（不产生任何字节变化）；需要补位时返回浅拷贝，
 * 只替换 messages，不修改调用方传入的数组与消息内容。
 * @param body - 已构造好的 Anthropic Messages 请求体
 * @param placeholder - 占位 thinking 块
 */
export function backfillAnthropicThinkingHistory(
	body: Record<string, unknown>,
	placeholder: Readonly<Record<string, unknown>> = DEEPSEEK_ANTHROPIC_THINKING_PLACEHOLDER,
): Record<string, unknown> {
	if (isThinkingDisabled(body)) {
		return body;
	}
	const messages = body["messages"];
	if (!Array.isArray(messages) || messages.length === 0) {
		return body;
	}
	let changed = false;
	const nextMessages = messages.map((message: unknown) => {
		if (!isRecord(message) || message["role"] !== "assistant" || !Array.isArray(message["content"])) {
			return message;
		}
		const content: unknown[] = message["content"];
		const hasToolUse = content.some((block) => isRecord(block) && block["type"] === "tool_use");
		if (!hasToolUse) {
			return message;
		}
		const hasThinking = content.some(
			(block) => isRecord(block) && (block["type"] === "thinking" || block["type"] === "redacted_thinking"),
		);
		if (hasThinking) {
			return message;
		}
		changed = true;
		return { ...message, content: [{ ...placeholder }, ...content] };
	});
	return changed ? { ...body, messages: nextMessages } : body;
}
