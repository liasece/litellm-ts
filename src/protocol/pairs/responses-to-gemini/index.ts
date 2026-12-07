/**
 * Responses 入口、Gemini 上游这一对协议的转换模块。
 *
 * 模块把请求、非流式响应与流式事件分别拆成三个文件：请求方向把 Responses 的输入项
 * 折叠成 Gemini 的 contents，响应方向把 Gemini 的候选快照还原成 Responses 的 output 项。
 * 两侧字段差异集中在各自文件顶部的说明里；这里只负责把三部分组装成 PairModule。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** Responses 入口 ↔ Gemini 上游的转换模块。 */
export const responsesToGemini: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
