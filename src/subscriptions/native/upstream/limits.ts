/**
 * 订阅上游的输出上限限缩。
 *
 * 为什么用上游目录的上限：glm-5.3 的上游上限是 131072，但 OpenAI 兼容客户端常按
 * 「上下文的一半」或模型默认值填 `max_output_tokens`（观察到的真实请求是 384000）。
 * 上游只会回一个笼统的 `400 invalid_request`，调用方无法判断是自己填错了还是代理
 * 的问题。这里把请求值改写为上游上限：客户端仍然拿到这次调用，只是生成预算被压到
 * 上游真能提供的范围，并留下一条 warn 说明改写了什么。
 *
 * 约束：只用内存里的上游元信息。缓存没命中（或该上游不提供输出上限）时原样放行，绝不
 * 为了限缩去等上游——限缩不能变成新的阻塞点。也不拿静态目录兜底：目录是某一时刻的快照，
 * 用旧值压请求会把上游已经放宽的模型又压回去；上游自己声明的上限才是这里要的事实。
 *
 * 字段改写本身与直连部署按 `model_info.max_output_tokens` 限缩共用：直连限缩在
 * `src/router/OutputLimitClamp.ts`，这里只负责取订阅上游目录里的上限。
 */

import { clampOutputLimit, type OutputLimitClamp } from "../../../router/OutputLimitClamp";
import { upstreamMetadataFor } from "../../../types/upstreamModelInfo";
import type { SubscriptionSource } from "../types";

/** 限缩结果（上游目录口径）。 */
export type UpstreamOutputLimitClamp = OutputLimitClamp;

/**
 * 把请求里超过上游输出上限的字段改写为上限。
 * @param source - 订阅来源
 * @param upstreamModel - 上游模型 ID
 * @param body - 入站请求体
 * @returns 发生改写时的结果；没有上游上限、没有声明输出上限或都没超限时 undefined
 */
export function clampUpstreamOutputLimit(
	source: SubscriptionSource,
	upstreamModel: string,
	body: Record<string, unknown>,
): UpstreamOutputLimitClamp | undefined {
	const declared = upstreamMetadataFor(source, upstreamModel)?.maxOutputTokens;
	// 上游把上限写成 0 与没写是同一件事：它没有可用的约束，不要拿 0 去压请求。
	return clampOutputLimit(body, declared);
}
