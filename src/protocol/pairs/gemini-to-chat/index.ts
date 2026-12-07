/**
 * Gemini → OpenAI Chat 这一对协议转换的入口。
 *
 * 三个转换器各自独立：请求侧把 contents/systemInstruction 折成 chat messages 与 generationConfig
 * 对应字段；响应侧把 choices[0] 摊回 candidates[0]；流式侧把 chat 的 delta 增量拼成 Gemini 的
 * candidates chunk，工具调用因为形状差异需要缓冲到本轮结束。把它们按契约组装成 PairModule，
 * 派发层就不需要知道这一对内部的差异。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** Gemini 入口、chat 上游的完整转换能力。 */
export const geminiToChat: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
