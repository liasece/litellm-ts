-- Logs 列表在 All Time（无时间谓词）下的等值筛选索引。
--
-- 背景：Dashboard 常用「全部时间」+ 单个筛选条件查日志。此时 startTime 索引用不上，
-- model_id / team_id / api_key / user / status 这些等值列又没有索引，只能全表扫
-- （生产约 90 万行），列表明显变慢。这里为它们补 btree 单列索引。
--
-- 用普通 CREATE INDEX（IF NOT EXISTS 幂等）：drizzle 迁移在事务内执行，
-- CREATE INDEX CONCURRENTLY 不能在事务里运行；建索引期间的短暂写锁落在部署窗口内，可接受。
-- key_alias / error_message 仍是 LIKE '%x%'，btree 用不上，不在本迁移处理。
CREATE INDEX IF NOT EXISTS "idx_spend_logs_model_id" ON "LiteLLM_SpendLogs" USING btree ("model_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_spend_logs_team_id" ON "LiteLLM_SpendLogs" USING btree ("team_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_spend_logs_api_key" ON "LiteLLM_SpendLogs" USING btree ("api_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_spend_logs_user" ON "LiteLLM_SpendLogs" USING btree ("user");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_spend_logs_status" ON "LiteLLM_SpendLogs" USING btree ("status");
