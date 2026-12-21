/**
 * 上游拒绝思考模式历史（缺回显或模板不认识 thinking 片段）后的降级重试依据。
 *
 * 代理侧已经尽力补齐历史（Anthropic Messages 见 providers/compatibility/deepseekAnthropicHistory.ts，
 * 原生 Responses 见 providers/compatibility/deepseekResponsesHistory.ts）。若上游仍以“思考/推理必须回显”
 * 拒绝，或模板直接拒绝 Anthropic 形状的 thinking 内容片段，此时把这一次请求的思考模式关掉、
 * 剔除历史思考块重试一次，比把 400 直接抛给客户端更可解释。代价是这次回答没有思维链，
 * 因此只在一次拒绝后使用。
 */

/** 降级标记：随 optionalParams 传递，保证同一次请求最多降级一次。 */
export const DEEPSEEK_THINKING_DOWNGRADE_PARAM = "__litellm_deepseek_thinking_downgraded";

/**
 * 判断错误是否来自“思考模式推理必须回显”的上游拒绝。
 *
 * 除了回显缺失（`must be passed back`），上游模板遇到请求里的 `thinking` 内容块时
 * 也会以 400 拒绝（amperegen/qwen 模板：`Tokenization failed: Unexpected content part
 * type thinking`）。两者都不能原样重试，只有关闭思考并剔除历史思考块才有可能通过。
 * @param error - 上游抛出的错误
 */
export function isThinkingReplayRejection(error: unknown): boolean {
	const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
	// 两种协议的上游文案：Responses 提 reasoning_text，Anthropic Messages 提 content[].thinking。
	const referencesHistory = message.includes("reasoning_text") || message.includes("content[].thinking");
	const rejectsThinkingPart = /content part type thinking/i.test(message);
	return (referencesHistory && message.includes("must be passed back")) || rejectsThinkingPart;
}

/**
 * 构造关闭思考后的原生 Responses 请求体。
 *
 * 没有工具时上游不会校验回显，已经关闭思考时也没有降级空间，两种情况都返回 undefined。
 * @param callType - 路由调用类型，只有 responses 适用
 * @param body - 原始原生 Responses 请求体
 */
export function buildThinkingDowngradedResponsesBody(callType: unknown, body: unknown): Record<string, unknown> | undefined {
	if (callType !== "responses" || typeof body !== "object" || body === null || Array.isArray(body)) {
		return undefined;
	}
	const record = body as Record<string, unknown>;
	const tools = record["tools"];
	if (!Array.isArray(tools) || tools.length === 0) {
		return undefined;
	}
	const reasoning = record["reasoning"];
	const reasoningRecord =
		typeof reasoning === "object" && reasoning !== null && !Array.isArray(reasoning) ? (reasoning as Record<string, unknown>) : {};
	if (reasoningRecord["effort"] === "none") {
		return undefined;
	}
	return { ...record, reasoning: { ...reasoningRecord, effort: "none" } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 构造关闭思考后的 Anthropic Messages 请求体。
 *
 * 只在上游仍拒绝思考回显时用于兜底重试：把 thinking 设为 disabled，并剔除历史里的
 * thinking/redacted_thinking。2026-12-04 探针显示 disabled + 无思考块、disabled +
 * 保留思考块都返回 200；这里选择剔除，避免把其他供应商的签名继续发给 DeepSeek。
 * 没有可改的内容（已 disabled 且没有思考块）时返回 undefined，避免无意义重试。
 * @param body - 原始 Anthropic Messages 请求体
 */
export function buildThinkingDowngradedAnthropicBody(body: unknown): Record<string, unknown> | undefined {
	if (!isRecord(body)) {
		return undefined;
	}
	const messages = body["messages"];
	if (!Array.isArray(messages) || messages.length === 0) {
		return undefined;
	}
	const thinking = body["thinking"];
	const alreadyDisabled = isRecord(thinking) && thinking["type"] === "disabled";
	let stripped = false;
	const nextMessages = messages.map((message: unknown) => {
		if (!isRecord(message) || message["role"] !== "assistant" || !Array.isArray(message["content"])) {
			return message;
		}
		const content: unknown[] = message["content"];
		const filtered = content.filter(
			(block) => !(isRecord(block) && (block["type"] === "thinking" || block["type"] === "redacted_thinking")),
		);
		if (filtered.length === content.length || filtered.length === 0) {
			// 没有思考块，或整条消息只有思考块：保留原样，避免产生空 content。
			return message;
		}
		stripped = true;
		return { ...message, content: filtered };
	});
	if (!stripped && alreadyDisabled) {
		return undefined;
	}
	return {
		...body,
		thinking: { type: "disabled" },
		messages: stripped ? nextMessages : messages,
	};
}
