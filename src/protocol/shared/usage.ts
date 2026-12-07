/**
 * 归一化用量。
 *
 * 四种协议的 usage 字段名与计费口径不同，但都能落到同一组数字上：
 *
 * - chat 的 `prompt_tokens` 已含缓存命中，`completion_tokens` 已含思考 token；
 * - Anthropic 的 `input_tokens` 不含缓存命中与缓存写入，两者另计；
 * - Gemini 的 `promptTokenCount` 含缓存命中，思考 token 单独放在 `thoughtsTokenCount`；
 * - Responses 的 `input_tokens` 含缓存命中，思考明细放在 `output_tokens_details`。
 *
 * 这里的 `inputTokens` 与 `outputTokens` 采用「含缓存、含思考」的口径，因为它是
 * 唯一能让所有协议无损互转的口径：写入目标协议时，需要拆分的协议自己减掉缓存，
 * 需要合并的协议自己加上思考。
 */
export interface ProtocolUsage {
	/** 输入 token，含缓存命中与缓存写入。 */
	readonly inputTokens: number;
	/** 输出 token，含思考 token。 */
	readonly outputTokens: number;
	/** 总 token；上游没给时由两侧相加。 */
	readonly totalTokens: number;
	/** 缓存命中 token。 */
	readonly cachedTokens?: number;
	/** 缓存写入 token。 */
	readonly cacheCreationTokens?: number;
	/** 思考 token。 */
	readonly reasoningTokens?: number;
}
