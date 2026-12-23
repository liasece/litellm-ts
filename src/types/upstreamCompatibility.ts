/**
 * 上游请求兼容档案。
 *
 * 只声明某个 Provider 出口已知需要的最小请求体补偿；未声明的出口不做任何
 * 改写。具体行为集中在 providers/compatibility。上游补齐能力后，删掉对应
 * 字段或整个档案即可，不必改调用点。
 *
 * 这里不是协议转换或参数白名单：普通协议字段映射仍属于 Provider 的协议适配。
 * 每一条当前规则的使用依据与复查方式见 docs/upstream-compatibility.md。
 */

/** Anthropic Messages 出口的请求体兼容能力。 */
export interface AnthropicMessagesRequestCompatibility {
	/**
	 * 上游在 thinking 模式下要求 assistant 的工具调用消息回显 thinking 块。
	 * 为 true 时对缺少 thinking/redacted_thinking 的工具调用消息补结构占位。
	 */
	readonly thinkingHistoryEcho?: boolean;
	/**
	 * 对话中途工具变更的降级方式。
	 * - reference：顶层补上内联工具定义，把 tool_addition 改成 tool_reference；丢弃 tool_removal。
	 * - strip：顶层补上内联工具定义，删除全部 tool_addition/tool_removal 块。
	 */
	readonly toolChanges?: "reference" | "strip";
}

/** 原生 Responses 出口的请求体兼容能力。 */
export interface ResponsesRequestCompatibility {
	/**
	 * 上游在工具循环中要求回显当前轮的 reasoning item。
	 * 为 true 时只为当前轮补结构占位，不改动历史轮次。
	 */
	readonly reasoningHistoryEcho?: boolean;
	/**
	 * 上游无法解密任何 `encrypted_content`（例如 vLLM 没有实现 OpenAI 的加密推理块）。
	 * 为 true 时删掉 input 里 reasoning/compaction 项的加密载荷，item 与 summary 保留：
	 * 密文只有产它的上游能解开，目标本来就用不上，留着只会被 400 拒绝。
	 */
	readonly stripEncryptedReasoning?: boolean;
}

/** OpenAI 兼容 Chat Completions 出口的请求体兼容能力。 */
export interface ChatCompletionsRequestCompatibility {
	/** 上游要求 tool_call id 不能以 Anthropic 的 toolu_ 前缀开头。 */
	readonly stripToolUseIdPrefix?: boolean;
	/** 上游只认 max_tokens，max_completion_tokens 需要改名。 */
	readonly mapMaxCompletionTokensToMaxTokens?: boolean;
}

/** 一个 Provider 的所有已知上游请求兼容能力；字段缺省即不开启。 */
export interface UpstreamRequestCompatibility {
	/** Anthropic Messages 出口的请求体兼容。 */
	readonly anthropicMessages?: AnthropicMessagesRequestCompatibility;
	/** 原生 Responses 出口的请求体兼容。 */
	readonly responses?: ResponsesRequestCompatibility;
	/** Chat Completions 出口的请求体兼容。 */
	readonly chatCompletions?: ChatCompletionsRequestCompatibility;
}
