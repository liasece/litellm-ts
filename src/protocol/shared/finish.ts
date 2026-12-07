/**
 * 归一化结束原因。
 *
 * 四种协议的结束原因词表互不相同：chat 用 `stop`/`length`/`tool_calls`/`content_filter`，
 * Anthropic 用 `end_turn`/`max_tokens`/`tool_use`/`refusal`，Gemini 用
 * `STOP`/`MAX_TOKENS`/`SAFETY` 一类的枚举，Responses 干脆没有这个字段，只能从
 * `status` 与 `incomplete_details.reason` 推。每个协议自己的读写在 `codec/` 里，
 * 这里只定义「读完以后落到哪一组值」，让不同协议的读函数有共同的返回类型。
 *
 * 不把 `error` 放进来：只有 Responses 的 `failed` 状态会产生它，属于个别转换的局部
 * 概念，放进来会让其它协议的 switch 都要处理一个它们不可能遇到的值。
 */
export type FinishReason = "stop" | "length" | "tool_calls" | "content_filter";
