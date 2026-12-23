/**
 * Claude Code 的 Anthropic Messages 计费头系统块。
 *
 * Claude Code 会把它放在顶层 `system` 的第一块；其中的 `cc_version` 末 3 位由首条
 * 用户消息文本算出。对非 Anthropic 官方目的地，这个字段没有计费用途，却位于
 * 共享前缀最前面：不同新会话会让自动前缀缓存从第 1 个 token 起失配。这里只认
 * 「整块就是一条计费头」的 text block，不做任意正文子串删除；官方目的地不调用。
 */

/** Claude Code 计费头的文本前缀。 */
export const ANTHROPIC_BILLING_HEADER_PREFIX = "x-anthropic-billing-header:";

/**
 * 顶层 system 的字符串或 text 块是否是 Claude Code 计费头。
 * 允许首尾空白与尾换行；整块只能有这一行，不绑定具体版本号或是否带 cch。
 * @param value - system 文本块内容
 */
export function isAnthropicBillingHeaderText(value: string): boolean {
	const trimmed = value.trim();
	if (!trimmed.startsWith(ANTHROPIC_BILLING_HEADER_PREFIX)) {
		return false;
	}
	return !trimmed.includes("\n") && !trimmed.includes("\r");
}

/**
 * 移除 Messages 请求顶层 `system` 里的 Claude Code 计费头块，返回新对象。
 *
 * 只清顶层 `system`，不扫 `messages` / `tools` / 其它正文；剩余块的顺序与
 * `cache_control` 原样保留。没有可删内容时原样返回，调用方可用于出站副本。
 * @param body - Anthropic Messages 请求体
 */
export function stripAnthropicBillingHeaderFromMessagesBody(body: Record<string, unknown>): Record<string, unknown> {
	const system = body["system"];
	if (typeof system === "string") {
		if (!isAnthropicBillingHeaderText(system)) {
			return body;
		}
		const copy: Record<string, unknown> = { ...body };
		delete copy["system"];
		return copy;
	}
	if (!Array.isArray(system)) {
		return body;
	}
	let changed = false;
	const kept: unknown[] = [];
	for (const block of system) {
		if (typeof block === "string") {
			if (isAnthropicBillingHeaderText(block)) {
				changed = true;
				continue;
			}
			kept.push(block);
			continue;
		}
		if (typeof block === "object" && block !== null && !Array.isArray(block)) {
			const record = block as Record<string, unknown>;
			if (record["type"] === "text" && typeof record["text"] === "string" && isAnthropicBillingHeaderText(record["text"])) {
				changed = true;
				continue;
			}
		}
		kept.push(block);
	}
	if (!changed) {
		return body;
	}
	const copy: Record<string, unknown> = { ...body };
	if (kept.length === 0) {
		delete copy["system"];
	} else {
		copy["system"] = kept;
	}
	return copy;
}

/**
 * 对 Anthropic Message Batches 请求体的每个 `requests[].params` 应用同一过滤。
 * Batch 只是把多个 Messages 请求装进一个容器；没有可删内容时原样返回。
 * @param body - Message Batches 创建请求体
 */
export function stripAnthropicBillingHeaderFromMessagesBatchBody(body: Record<string, unknown>): Record<string, unknown> {
	const requests = body["requests"];
	if (!Array.isArray(requests)) {
		return body;
	}
	let changed = false;
	const nextRequests = requests.map((entry) => {
		if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
			return entry;
		}
		const item = entry as Record<string, unknown>;
		const params = item["params"];
		if (typeof params !== "object" || params === null || Array.isArray(params)) {
			return entry;
		}
		const stripped = stripAnthropicBillingHeaderFromMessagesBody(params as Record<string, unknown>);
		if (stripped === params) {
			return entry;
		}
		changed = true;
		return { ...item, params: stripped };
	});
	return changed ? { ...body, requests: nextRequests } : body;
}
