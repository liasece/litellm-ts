/**
 * 入口 messages、上游 chat 的协议对。
 *
 * 三份实现各自独立完成一个方向的字段映射：请求、非流式响应、流式事件。它们共享的是同一张
 * 字段对照关系，而不是某份中间结构，所以这里只做装配，不放转换逻辑。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** messages → chat 的完整转换能力。 */
export const messagesToChat: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
