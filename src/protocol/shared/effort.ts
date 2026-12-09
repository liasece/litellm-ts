/**
 * 思考档位与 token 预算的互换。
 *
 * 三种协议用不同方式表达「思考多少」：chat 与 Responses 用 `reasoning_effort`
 * 这样的档位名，Anthropic 用 `thinking.budget_tokens` 预算，Gemini 用
 * `thinkingConfig.thinkingBudget` 预算。档位与预算的对应关系是网关自己的约定，
 * 不属于任何一个协议，所以放在 shared 而不是 codec。
 *
 * 档位只在两端都不给的时候取默认值，这一步由调用方决定（有的转换缺省 8192，
 * 有的缺省不思考），这里只负责换算。
 */

/**
 * 归一化档位名，也就是 `budgetToEffort` 可能返回的取值。
 *
 * 客户端还会传来 `xhigh`、`max` 这类更极端的档位，它们只在 `effortToBudget` 的输入侧
 * 被识别，反向换算不会回到它们，因为返回 `high` 已经足够表达「很大」。
 */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

/**
 * 档位到预算的对照表；未知档位不设预算，让上游决定默认值。
 *
 * `max` 是客户端表达「最强一档」的通用写法（pi、部分 Claude Code 兼容层都这么发）。
 * 它必须落在最强一档上：表里查不到就只剩 `includeThoughts`，上游会按自己的默认等级
 * 跑，调用方以为已经开到最大，实际拿到的可能只是默认值。
 *
 * 上限取 `xhigh` 的同一档，不往 32768 再抬。这张表不认识具体模型，而 Gemini 2.5 Flash
 * 的思考预算上限就是 24576，抬过它会把原本能用的请求变成 400；Gemini 3/4 走
 * thinkingLevel，根本不吃这个预算值。
 */
const EFFORT_TO_BUDGET: Readonly<Record<string, number>> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
	xhigh: 24576,
	max: 24576,
};

/**
 * 去掉 `provider/` 与 `models/` 前缀，只留上游自己的模型 ID。
 * @param model - 例如 `gemini/gemini-4-hydrogen`
 */
function upstreamModelOf(model: string): string {
	const slash = model.indexOf("/");
	const base = slash === -1 ? model : model.slice(slash + 1);
	return base.replace(/^models\//, "");
}

/**
 * 判断模型是否属于 Gemini 3 起「按档位思考」的这一族。
 *
 * 这族模型从 Gemini 3 开始用 `thinkingLevel` 取代 `thinkingBudget`，并且不认的档位
 * 由网关收敛到最接近的一档而不是报错。目录侧据此对外声明完整档位，否则客户端会
 * 以为模型只支持到 `high`，把用户选的 `xhigh`、`max` 在发请求之前就拦下来。
 * @param model - 模型名，可以带 `provider/` 前缀
 */
export function isGeminiThinkingLevelModel(model: string): boolean {
	return /^gemini-(?:3|4)(?:[.-]|$)/i.test(upstreamModelOf(model));
}

/**
 * 档位换算成 token 预算。
 *
 * 大小写不敏感：客户端把 `reasoning_effort` 写成 `HIGH` 时，按未知档位丢掉思考预算
 * 比多给一点预算更让人意外，两个原本就做大小写归一的方向也依赖这个行为。
 * @param effort - 档位名
 * @returns 预算 token 数；未知档位返回 undefined
 */
export function effortToBudget(effort: string): number | undefined {
	return EFFORT_TO_BUDGET[effort.toLowerCase()];
}

/**
 * token 预算换算成档位。
 *
 * 分界点与 {@link effortToBudget} 是同一张表：预算落在哪一档的下界与上界之间就取哪一档，
 * 超过 `high` 的上界仍取 `high`，因为多数协议的档位只到 `high`。
 * @param budget - 预算 token 数
 */
export function budgetToEffort(budget: number): ReasoningEffort {
	if (budget <= 1024) {
		return "minimal";
	}
	if (budget <= 2048) {
		return "low";
	}
	if (budget <= 8192) {
		return "medium";
	}
	return "high";
}
