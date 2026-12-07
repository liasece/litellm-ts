/**
 * 采样参数的归一化。
 *
 * `stop` 在三种协议里有三种写法：chat 允许字符串或字符串数组，Anthropic 用
 * `stop_sequences` 数组，Gemini 用 `stopSequences` 数组。转换器在写出目标协议前
 * 都先落到同一个字符串数组上，空串与非字符串直接丢弃，因为上游会以 400 拒绝空停止串。
 */

/**
 * 归一化停止序列。
 * @param value - `stop`、`stop_sequences` 或 `stopSequences` 的原始值
 * @returns 去掉空串后的字符串数组；类型不对时返回空数组
 */
export function stopSequences(value: unknown): string[] {
	if (typeof value === "string") {
		return value.length > 0 ? [value] : [];
	}
	if (!Array.isArray(value)) {
		return [];
	}
	const stops: string[] = [];
	for (const item of value) {
		if (typeof item === "string" && item.length > 0) {
			stops.push(item);
		}
	}
	return stops;
}
