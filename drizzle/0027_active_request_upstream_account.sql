-- 在途请求的实际上游账号归因。
--
-- 背景：在途行原先只记录 provider / api_base / model_id，账号归因要等结算写
-- `LiteLLM_SpendLogs.upstream_key_hash` 与 `LiteLLM_UpstreamKeyAccount` 之后才存在。
-- 于是「这个订阅账号现在正在跑哪些请求」在请求结束前无法回答，按账号展示在途请求只能
-- 靠猜。这里把上游交换记录时已经确定的账号身份存成三列：`kind` 取 subscription /
-- credential，`id` 是订阅账号 ID 或不可变的 Credential 名，`provider` 是订阅 source
-- 或部署 provider。
--
-- 三列只服务于观测：不参与计费、调度或去重，也不存 label 与密钥；inline key 没有账号，
-- 三列同时为 NULL。结算仍以 SpendLogs 为准，本表行在落账事务内删除，因此不需要回填。
ALTER TABLE "LiteLLM_ActiveRequests"
	ADD COLUMN IF NOT EXISTS "upstream_account_kind" text,
	ADD COLUMN IF NOT EXISTS "upstream_account_id" text,
	ADD COLUMN IF NOT EXISTS "upstream_account_provider" text;--> statement-breakpoint
COMMENT ON COLUMN "LiteLLM_ActiveRequests"."upstream_account_kind" IS '实际上游账号种类：subscription 或 credential；NULL 表示未记录';
