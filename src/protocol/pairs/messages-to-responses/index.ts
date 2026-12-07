/**
 * messages → responses 这一对协议的转换模块。
 *
 * 入口是 Anthropic Messages，上游是 OpenAI Responses。两个协议在四件事上结构不同：
 *
 * 1. 消息结构：Messages 的每条消息带块数组，Responses 的 input 是扁平项数组。
 *    系统提示在 Messages 里可以是字符串或块数组，在 Responses 里只有 instructions
 *    一个字符串位置，所以只能保留文本；文档与图片在系统提示里会被丢弃。
 * 2. 工具调用：Messages 用 tool_use / tool_result 块，Responses 用 function_call /
 *    function_call_output 项。工具往返必须成对出现，落单的工具结果降级成用户消息。
 * 3. 思考：Messages 用 thinking 块（带 signature），Responses 用 reasoning 项（文本在
 *    summary，签名在 encrypted_content）；思考预算没有对称字段，只能折算成 effort 档位。
 * 4. 用量与结束原因：Responses 的 input_tokens 含缓存命中，Messages 的 input_tokens
 *    不含；结束原因在 Responses 侧是 status 加 incomplete_details，在 Messages 侧是
 *    stop_reason，映射关系见 response.ts 与 stream.ts 的注释。
 *
 * 同协议请求不经过这个模块，由派发层原样透传并只替换模型名。
 */

import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";
import type { PairModule } from "../../types";

/** messages 入口、responses 上游的完整转换能力。 */
export const messagesToResponses: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
