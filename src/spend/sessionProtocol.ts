/** 计费类型可由多个下游协议共用。会话归并只解释已知的对话入口，不猜测媒体、搜索、向量的 input。 */
export type SessionProtocol = "responses" | "compact" | "gemini" | "chat" | "messages" | "other";

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 读取下游原始路由，不能用被模型路由或协议转换改写过的上游地址。
 * @param callType - 日志的计费类型，空串仅供没有类型的在途快照识别入口
 * @param proxy - proxy_server_request
 */
export function sessionProtocol(callType: string, proxy: unknown): SessionProtocol {
	if (callType === "amessages") {
		return "messages";
	}
	if (callType && callType !== "aresponses" && callType !== "acompletion" && callType !== "completion") {
		return "other";
	}
	const url = record(proxy) && typeof proxy.url === "string" ? proxy.url : "";
	const path = (url.split(/[?#]/, 1)[0] ?? "").replace(/\/+$/, "");
	if (/\/responses\/compact$/i.test(path)) {
		return "compact";
	}
	if (callType === "aresponses" || /\/responses$/i.test(path)) {
		return "responses";
	}
	if (/\/models\/.+(?::|%3a)(?:stream)?generateContent$/i.test(path)) {
		return "gemini";
	}
	if (/\/messages$/i.test(path)) {
		return "messages";
	}
	if (!path || /\/chat\/completions$/i.test(path)) {
		return "chat";
	}
	return "other";
}

/**
 * Gemini 单个 Content 与数组、缺省 user 与显式 user 等价。parts 保持协议原义，
 * 不把函数调用和多模态内容转换成纯文本。原始请求仍保存在下游快照。
 * @param contents - Gemini 原生 contents
 */
export function geminiSessionMessages(contents: unknown): unknown {
	const values = Array.isArray(contents) ? contents : [contents];
	if (!values.every((item: unknown) => record(item) && Array.isArray(item.parts))) {
		return contents;
	}
	return values.map((item: Record<string, unknown>) => (item.role === undefined ? { ...item, role: "user" } : item));
}

/**
 * 新日志通常已有展开的消息列；回收行可能仅保留请求体，旧原生入口还会存整份请求对象。
 * @param callType - 持久化计费类型
 * @param proxy - 还原过引用的下游请求
 * @param stored - messages 列的已还原内容
 */
export function sessionConversation(callType: string, proxy: unknown, stored: unknown) {
	const body = record(proxy) && record(proxy.body) ? proxy.body : {};
	const wrapped = record(stored) ? stored : {};
	let protocol = sessionProtocol(callType, proxy);
	// 兼容旧的、没有 URL 的完整 Responses 请求。仅有 body.input 不足以证明它是对话。
	if (protocol === "chat" && (!record(proxy) || !proxy.url) && "input" in wrapped && !("messages" in wrapped)) {
		protocol = "responses";
	}
	if (protocol === "other") {
		return null;
	}
	if (protocol === "gemini") {
		const contents = Array.isArray(stored) ? stored : (wrapped.contents ?? body.contents ?? stored);
		const instruction = body.systemInstruction ?? body.system_instruction ?? wrapped.systemInstruction ?? wrapped.system_instruction;
		const context = [instruction, body.cachedContent ?? body.cached_content ?? wrapped.cachedContent ?? wrapped.cached_content];
		return {
			protocol: protocol,
			messages: geminiSessionMessages(contents),
			system: context.some((value) => value != null) ? context : undefined,
			previous: undefined,
		};
	}
	const responses = protocol === "responses" || protocol === "compact";
	const field = responses ? "input" : "messages";
	const source = Array.isArray(stored) || typeof stored === "string" ? stored : (wrapped[field] ?? body[field]);
	const messages = responses && typeof source === "string" ? [{ role: "user", content: source }] : source;
	return {
		protocol: protocol,
		messages: messages,
		system: responses ? (body.instructions ?? wrapped.instructions) : (body.system ?? wrapped.system),
		previous: responses ? (body.previous_response_id ?? wrapped.previous_response_id) : undefined,
	};
}
