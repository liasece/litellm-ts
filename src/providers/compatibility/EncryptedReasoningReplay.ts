/**
 * 目标上游无法解密任何 `encrypted_content` 时的 input 改写。
 *
 * 加密推理块由产出它的上游用自己的密钥封装，换一个上游就只是一段解不开的密文。
 * vLLM 没有实现这套加密推理，`input` 里只要出现 `encrypted_content` 就以
 * 400 `Encrypted content is not supported. (parameter=input)` 拒绝整个请求。
 * 客户端（Codex）会把上一轮拿到的密文原样回放，所以只要会话在多个上游之间轮转，
 * 这个目标就会被永久拒绝。
 *
 * 这里只删字段、不删 item：reasoning 项的 summary 文本对目标仍有意义，而密文对
 * 它没有任何价值。改写不改变客户端保存的历史，下一轮还会再剥一次。
 */

/**
 * 读取对象；非对象返回 undefined。
 * @param value - 任意值
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 删除 Responses `input` 中 reasoning/compaction 项的加密载荷。
 *
 * 没有可删字段时返回原对象，避免每次请求都复制大数组。
 * @param body - 已带上目标模型的 Responses 请求体；不修改入参
 */
export function stripEncryptedReasoningContent(body: Record<string, unknown>): Record<string, unknown> {
	const input = body["input"];
	if (!Array.isArray(input)) {
		return body;
	}
	let changed = false;
	const nextInput = input.map((rawItem) => {
		const item = asRecord(rawItem);
		if (item === undefined) {
			return rawItem;
		}
		const type = item["type"];
		if (type !== "reasoning" && type !== "compaction") {
			return rawItem;
		}
		if (!Object.prototype.hasOwnProperty.call(item, "encrypted_content")) {
			return rawItem;
		}
		changed = true;
		const stripped = { ...item };
		delete stripped["encrypted_content"];
		return stripped;
	});
	return changed ? { ...body, input: nextInput } : body;
}
