/**
 * chat 入口 × responses 上游这一对协议的转换模块。
 *
 * 三个方向的实现各自独立成文件：请求走 request.ts，非流式响应走 response.ts，流式响应走
 * stream.ts。这样一对协议的字段映射可以在一屏内看完，不需要在多个中间层之间跳转。
 */

import type { PairModule } from "../../types";
import { convertRequest } from "./request";
import { convertResponse } from "./response";
import { createStreamConverter } from "./stream";

/** chat 入口 × responses 上游的完整转换能力。 */
export const chatToResponses: PairModule = {
	request: convertRequest,
	response: convertResponse,
	stream: createStreamConverter,
};
