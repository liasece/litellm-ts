/**
 * chat → messages 协议对。
 *
 * 这一对把 OpenAI Chat Completions 的入口请求翻译成 Anthropic Messages 的上游请求，再把
 * 上游的响应与 SSE 事件翻译回 chat 形状。转换在模块内部直接完成两侧字段映射，不经过任何
 * 跨协议中间表示，所以请求、响应、流三份文件各自可独立阅读和核对。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** chat 入口、messages 上游的完整转换能力。 */
export const chatToMessages: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
