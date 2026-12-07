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
 * 被识别：档位表里没有 `max`，而 `xhigh` 虽然能换算成预算，反向换算不会回到它，
 * 因为返回 `high` 已经足够表达「很大」。
 */
export type ReasoningEffort = "minimal" | "low" | "medium" | "high";

/** 档位到预算的对照表；未知档位不设预算，让上游决定默认值。 */
const EFFORT_TO_BUDGET: Readonly<Record<string, number>> = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
	xhigh: 24576,
};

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
