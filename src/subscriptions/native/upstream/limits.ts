/**
 * 请求侧的上游输出上限限缩。
 *
 * 为什么要做：glm-5.3 的上游上限是 131072，但 OpenAI 兼容客户端常按「上下文的一半」
 * 或模型默认值填 `max_output_tokens`（观察到的真实请求是 384000）。上游只会回一个
 * 笼统的 `400 invalid_request`，调用方无法判断是自己填错了还是代理的问题。早先的做法
 * 是代理先回一个 400 让调用方自己改，但客户端的请求体往往写死在它自己的代码里，改不动，
 * 结果是整条调用直接失败。这里改成把请求值改写为上游上限：客户端仍然拿到这次调用，只是
 * 生成预算被压到上游真能提供的范围，并留下一条 warn 说明改写了什么。
 *
 * 约束：只用内存里的上游元信息。缓存没命中（或该上游不提供输出上限）时原样放行，绝不
 * 为了限缩去等上游——限缩不能变成新的阻塞点。也不拿静态目录兜底：目录是某一时刻的快照，
 * 用旧值压请求会把上游已经放宽的模型又压回去；上游自己声明的上限才是这里要的事实。
 */

import { asNumber, asRecord } from "./normalize";
import { upstreamMetadataFor } from "../../../types/upstreamModelInfo";
import type { SubscriptionSource } from "../types";

/** 各入站协议里表示「最大输出」的字段。 */
const OUTPUT_LIMIT_FIELDS = ["max_output_tokens", "max_completion_tokens", "max_tokens", "maxOutputTokens"] as const;

/** 一次被改写的字段。 */
export interface OutputLimitRewrite {
	/** 字段路径；嵌套字段用点号连接。 */
	readonly path: string;
	/** 改写前的值。 */
	readonly before: number;
	/** 改写后的值；`disabled` 表示思考预算小到放不下，整块思考被关掉。 */
	readonly after: number | "disabled";
}

/** 限缩结果。 */
export interface UpstreamOutputLimitClamp {
	/** 限缩后的请求体；调用方应改用它发往上游，入参保持原样。 */
	readonly body: Record<string, unknown>;
	/** 上游声明的上限。 */
	readonly limit: number;
	/** 逐字段的改写记录，供日志与测试核对。 */
	readonly rewrites: readonly OutputLimitRewrite[];
}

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
	if (declared === undefined || !Number.isFinite(declared) || declared <= 0) {
		return undefined;
	}
	const limit = Math.floor(declared);
	const rewrites: OutputLimitRewrite[] = [];
	let clamped: Record<string, unknown> | undefined;
	// 首次改写时才复制请求体：没超限的请求保持原对象，调用方比较引用即可判断有没有动过。
	const rewrite = (path: string, before: number, write: (target: Record<string, unknown>) => void): void => {
		clamped ??= { ...body };
		write(clamped);
		rewrites.push({ path: path, before: before, after: limit });
	};

	for (const key of OUTPUT_LIMIT_FIELDS) {
		const value = asNumber(body[key]);
		if (value === undefined) {
			continue;
		}
		if (value > limit) {
			rewrite(key, value, (target) => {
				target[key] = limit;
			});
		}
	}
	// Gemini 入站把输出上限写在 generationConfig.maxOutputTokens。
	const generationConfig = asRecord(body["generationConfig"]);
	const gemini = asNumber(generationConfig?.["maxOutputTokens"]);
	if (gemini !== undefined && gemini > limit) {
		rewrite("generationConfig.maxOutputTokens", gemini, (target) => {
			target["generationConfig"] = { ...generationConfig, maxOutputTokens: limit };
		});
	}
	if (clamped === undefined) {
		return undefined;
	}
	// Messages 协议要求 thinking.budget_tokens 小于 max_tokens；只压 max_tokens 会把请求
	// 从「超输出上限」换成「预算大于上限」，上游照样 400，所以预算跟着压。
	if (rewrites.some((item) => item.path === "max_tokens")) {
		rescaleThinkingBudget(clamped, limit, rewrites);
	}
	return { body: clamped, limit: limit, rewrites: rewrites };
}

/**
 * 把不再小于 `max_tokens` 的思考预算压到上限以下。
 * @param body - 已复制并改写过的请求体；原地改写 thinking 块
 * @param limit - 上游输出上限，即改写后的 `max_tokens`
 * @param rewrites - 改写记录，追加预算调整
 */
function rescaleThinkingBudget(body: Record<string, unknown>, limit: number, rewrites: OutputLimitRewrite[]): void {
	const thinking = asRecord(body["thinking"]);
	const budget = asNumber(thinking?.["budget_tokens"]);
	if (thinking === undefined || budget === undefined || budget < limit) {
		return;
	}
	// Anthropic 的最小预算是 1024；上限连最小预算都放不下时，开启思考本身就没有合法形态。
	if (limit <= 1024) {
		const { budget_tokens: _removed, ...rest } = thinking;
		body["thinking"] = { ...rest, type: "disabled" };
		rewrites.push({ path: "thinking.budget_tokens", before: budget, after: "disabled" });
		return;
	}
	const adjusted = Math.max(1024, limit - 1024);
	body["thinking"] = { ...thinking, budget_tokens: adjusted };
	rewrites.push({ path: "thinking.budget_tokens", before: budget, after: adjusted });
}
