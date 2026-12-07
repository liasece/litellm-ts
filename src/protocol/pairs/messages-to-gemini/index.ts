/**
 * messages 入口 → gemini 上游的协议对。
 *
 * 这一对只做两两直转，不经过任何中间表示：请求、非流式响应与流式事件的字段映射
 * 分别在 request.ts、response.ts、stream.ts 里完整可见。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** messages 入口与 gemini 上游的完整转换能力。 */
export const messagesToGemini: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
