/**
 * 入口 chat → 上游 gemini 的协议对。
 *
 * 三个成员各管一个方向：request 把 chat 请求体改写成 Gemini 的 generateContent 请求，
 * response 把非流式响应改回 chat.completion，stream 把 SSE 事件流改成 chat.completion.chunk。
 * 转换全部在这一对文件里完成，不经过任何中间表示。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

export const chatToGemini: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
