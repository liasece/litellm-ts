-- 订阅账号额度快照：最近一次从上游拉到的额度数据，按账号整体落库。
--
-- 额度接口原先每次请求都穿透上游：打开配额页要逐账号等上游响应，页面刷新后表里一片
-- 空白。运行时本来就周期刷新额度快照供调度使用，把同一份事实落到数据库后，接口直接
-- 返回存量快照、新鲜度交给周期刷新；管理面的手动刷新才走真实上游。
-- payload 与额度接口响应同形（CliProxyAccountQuota），读取时校验形状，损坏即当无快照。
CREATE TABLE IF NOT EXISTS "LiteLLM_SubscriptionQuotaSnapshot" (
	"account_id" text PRIMARY KEY,
	"provider" text NOT NULL,
	"payload" jsonb NOT NULL,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
COMMENT ON TABLE "LiteLLM_SubscriptionQuotaSnapshot" IS '订阅账号额度快照：最近一次从上游拉到的额度数据，额度接口读取即返回';--> statement-breakpoint
COMMENT ON COLUMN "LiteLLM_SubscriptionQuotaSnapshot"."payload" IS '完整额度快照（窗口、余额、套餐、订阅状态与抓取时间）';
