/**
 * 入口 responses、上游 chat 的转换模块。
 *
 * 这一对是「结构化输出协议 → 纯对话协议」的降级方向：responses 的输入条目要重新压平成
 * chat 的消息数组，chat 的响应要重新拆成 responses 的输出条目。模块只做两侧字段映射，
 * 不经过任何中间表示，所以三份实现（请求、非流式响应、流式事件）各自独立读起来就能看到
 * 完整的一次转换。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** 入口 responses → 上游 chat。 */
export const responsesToChat: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
