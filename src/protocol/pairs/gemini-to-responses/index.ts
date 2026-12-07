/**
 * gemini 入口 → responses 上游。
 *
 * 这一对协议在结构上的差异，决定了三个转换器各自的写法：
 *
 * - 消息结构：Gemini 是 `contents[].parts` 的扁平列表，角色只有 user/model，工具调用与
 *   工具结果都是 parts 里的普通成员；Responses 是 `input` 项列表，助手文本、`function_call`
 *   与 `function_call_output` 各自独立成项，函数结果还要和调用 ID 配对。因此请求侧先按角色
 *   归并相邻 contents，再展平成 input 项；响应侧把 output 项按原顺序展平回 parts。
 * - 工具调用：Gemini 的 functionCall 没有稳定 ID，functionResponse 通常只带工具名；
 *   Responses 全程依赖 call_id。请求侧按名字回填 ID，配不上的历史结果降级成普通用户消息；
 *   流式响应侧的 Gemini 帧不带调用 ID，参数只能等工具项结束时一次性写出。
 * - 思考：Gemini 用 `thinkingConfig` 的 token 预算和 `thought` 片段表达，Responses 用
 *   `reasoning.effort` 档位与 reasoning 输出项表达，两个方向都只能有损换算；Gemini 的
 *   thoughtSignature 在 Responses 里没有对应字段，响应侧借用 thoughtSignature 回填
 *   `encrypted_content`，请求侧则只能把工具调用上的签名丢掉。
 * - 用量：Responses 的 input/output/total 与 Gemini 的 prompt/candidates/total 大体同构，
 *   但 Gemini 把思考 token 单列在 thoughtsTokenCount 里，所以反向要把它从 candidates 里扣掉。
 * - 结束原因：Responses 用 status/incomplete_details，Gemini 用 finishReason 枚举，映射是
 *   多对一，会在超长与内容过滤之外丢掉细节。
 *
 * 取舍的原则是优先保持与旧管线一致的可观察行为：不为「更合理」的映射改写既有输出，
 * 因为下游客户端（包括把 Gemini 协议当 OpenAI 兼容层用的 SDK）已经按旧行为工作。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** gemini 入口、responses 上游的转换模块。 */
export const geminiToResponses: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
