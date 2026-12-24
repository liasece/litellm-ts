-- 会话分支表（P1）：把「同一客户端会话内部的不同 message 列表工作」建模为分支。
--
-- 背景：客户端声明的会话 ID 可能内部做不同 message 列表的工作（分叉/重试/平行编辑），
-- 扁平的 session_group_key 分组会把它们混成一组。消息已内容寻址（LiteLLM_SpendLogBlocks，
-- block_id 只认内容不认顺序），一次请求的消息序列由有序块 ID 数组承载，因此分支的
-- lineage 可以用有序前缀表达：head_prefix 是当前消息序列，base_prefix 是与父分支的最长
-- 公共前缀（分叉点）。这与 Git 的 blob/commit/branch 同构。
--
-- 分支 ID 是「我们自己的」标识（b_<uuid>），不是客户端 session id。SpendLogs.branch_id
-- 为可空列，结算时归并写入；历史行保持 NULL（不回填）。
CREATE TABLE IF NOT EXISTS "LiteLLM_Sessions" (
	"session_key" text PRIMARY KEY,
	"created_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "LiteLLM_SessionBranches" (
	"branch_id" text PRIMARY KEY,
	"session_key" text NOT NULL REFERENCES "LiteLLM_Sessions" ("session_key"),
	"parent_branch_id" text,
	"base_prefix" text[] NOT NULL DEFAULT '{}',
	"head_prefix" text[] NOT NULL DEFAULT '{}',
	"first_request_id" text,
	"last_request_id" text,
	"request_count" integer NOT NULL DEFAULT 0,
	"created_at" timestamptz NOT NULL DEFAULT now(),
	"updated_at" timestamptz NOT NULL DEFAULT now()
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_session_branches_session" ON "LiteLLM_SessionBranches" ("session_key");--> statement-breakpoint
ALTER TABLE "LiteLLM_SpendLogs" ADD COLUMN IF NOT EXISTS "branch_id" text;
