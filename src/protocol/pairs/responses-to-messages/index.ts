/**
 * Responses 入口、Messages 上游这一对协议的转换模块。
 *
 * 模块把请求、非流式响应与流式事件分别拆成三个文件：请求方向把 Responses 的扁平输入项
 * 归并成 Messages 的回合与内容块，响应方向把 Messages 的一条助手消息摊成 Responses 的
 * output 输出项。两侧字段差异集中在各自文件顶部的说明里；这里只负责把三部分组装成
 * PairModule，让注册表按「入口协议 + 上游协议」取到这一对。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** Responses 入口 ↔ Messages 上游的转换模块。 */
export const responsesToMessages: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
