-- 最新健康检查状态持久化。
--
-- 原先 /health/latest 只读进程内 Map：页面刷新还能靠内存恢复，容器重启或重新部署后
-- 所有徽标回到未检查，用户无法判断上次失败是长期问题还是已经恢复。这里按
-- deployment ID / alias 保存最近一次主动检查的结果；每次检查覆盖同一行，表大小
-- 与模型数量同阶，不保留历史，也不需要清理任务。
--
-- error_message 写库前已经按部署配置与请求头脱敏并截断；表里不存请求体、响应体或密钥。
CREATE TABLE IF NOT EXISTS "LiteLLM_HealthCheckLatest" (
	"model_key" text PRIMARY KEY,
	"model_name" text NOT NULL,
	"status" text NOT NULL,
	"checked_at" timestamp(3) with time zone NOT NULL,
	"latency_ms" integer,
	"error_message" text,
	"updated_at" timestamp(3) with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
COMMENT ON TABLE "LiteLLM_HealthCheckLatest" IS '最近一次主动健康检查状态：按 deployment/alias 覆盖写入，重启后仍可展示';--> statement-breakpoint
COMMENT ON COLUMN "LiteLLM_HealthCheckLatest"."model_key" IS 'deployment ID 或 alias:<模型组名>';--> statement-breakpoint
COMMENT ON COLUMN "LiteLLM_HealthCheckLatest"."error_message" IS '失败原因；写入前已脱敏并截断，不含密钥';
