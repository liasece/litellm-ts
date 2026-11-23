-- SpendLogs 的实际上游模型标量投影。
--
-- 背景：`model` 在 alias 指向同名部署、以及供应商在发出前改写 model 时仍可能保留
-- 请求别名；`model_group` / `resolved_model_group` 是公共模型组，不是最终上游模型。
-- `proxy_server_request #>> '{upstream_request,body,model}'` 才是发出时的事实快照。
--
-- 直接在聚合里读该 JSON 路径会对每行 detoast 平均 11 KB 的 proxy_server_request：
-- 生产单日 Usage 实测 77 ms → 1.8 s。这里按 0019 的标量投影模式，把结果落到小列，
-- 写入侧继续维护；本迁移回填已有行，避免上线后历史统计退回别名。
ALTER TABLE "LiteLLM_SpendLogs" ADD COLUMN IF NOT EXISTS "upstream_model" text;--> statement-breakpoint
UPDATE "LiteLLM_SpendLogs"
SET "upstream_model" = COALESCE(
	NULLIF(BTRIM(proxy_server_request #>> '{upstream_request,body,model}'), ''),
	NULLIF(BTRIM(model), ''),
	NULLIF(BTRIM(model_group), ''),
	''
)
WHERE "upstream_model" IS NULL;
