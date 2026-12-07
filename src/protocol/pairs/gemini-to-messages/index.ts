/**
 * Gemini 入口 → Anthropic Messages 上游的转换模块。
 *
 * 请求、非流式响应与 SSE 流各自独立实现，模块内部直接做两侧字段映射，不经过任何中间
 * 表示；三者的行为以旧的规范化管线为准，差异与取舍见各文件顶部注释。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** Gemini 入口对接 Messages 上游的完整转换能力。 */
export const geminiToMessages: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
