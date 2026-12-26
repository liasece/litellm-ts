import { jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 订阅账号额度快照 - LiteLLM_SubscriptionQuotaSnapshot
 *
 * 一行一个账号：最近一次从上游拉到的额度数据（额度窗口、余额、套餐、订阅状态与抓取
 * 时间），整体 JSON 存储，形状与额度接口响应一致。
 *
 * 额度接口原先每次请求都穿透上游：打开配额页要逐账号等上游响应回来，页面刷新后表里
 * 一片空白。运行时本来就周期刷新额度快照供调度使用，把同一份事实落库后，接口直接返回
 * 存量快照、新鲜度交给周期刷新；管理面的手动刷新才走真实上游。
 * 表结构见 drizzle/0036_subscription_quota_snapshot.sql。
 */
export const LiteLLM_SubscriptionQuotaSnapshot = pgTable("LiteLLM_SubscriptionQuotaSnapshot", {
	/** 稳定账号 ID；与 LiteLLM_SubscriptionAccount.account_id 对应。 */
	account_id: text("account_id").primaryKey(),
	/** 订阅来源（codex/claude/...）。 */
	provider: text("provider").notNull(),
	/** 完整额度快照（CliProxyAccountQuota 形状）。 */
	payload: jsonb("payload").notNull(),
	/** 最近写入时间。 */
	updated_at: timestamp("updated_at", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
});
