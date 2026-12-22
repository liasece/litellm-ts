/**
 * 订阅来源的标识集合。
 *
 * 它是「九家订阅上游」的名字表，被元信息目录、记账、路由与界面契约共同引用。
 * 定义在订阅运行时里会让 types 与 router 反向依赖整个运行时；这里只有名字，
 * 账号、调度与适配器仍在 subscriptions。
 */

/** 订阅来源标识。 */
export type SubscriptionSource =
	| "codex"
	| "claude"
	| "kimi"
	| "antigravity"
	| "xai"
	| "commandcode"
	| "opencode-go"
	| "deveco"
	| "openkodo";

/** 全部订阅来源。 */
export const SUBSCRIPTION_SOURCES: readonly SubscriptionSource[] = [
	"codex",
	"claude",
	"kimi",
	"antigravity",
	"xai",
	"commandcode",
	"opencode-go",
	"deveco",
	"openkodo",
];

/**
 * 订阅账单状态。
 *
 * `active` 表示供应商确认订阅有效且没有安排到期取消，也就是会自动续期；
 * `canceling` 是供应商明确「当前周期仍有效、到期不再续订」；`canceled` 是没有任何
 * 有效订阅。缺省表示接口没有给出可判定的状态，不能当成已取消。
 */
export type SubscriptionBillingState = "active" | "canceling" | "canceled";
