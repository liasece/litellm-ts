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
