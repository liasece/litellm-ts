import { integer, text, timestamp, pgTable, index } from "drizzle-orm/pg-core";

/**
 * 客户端会话：一个规范会话键（`s:<uuid>` / `c:<user_id>`）可挂多个分支。
 *
 * 会话键由 litellm_session_group_key 的规范分支产出，与 SpendLogs.session_group_key 同源。
 * 表只存键与时间，不存消息内容；分支内容在 LiteLLM_SessionBranches。
 */
export const liteLLM_Sessions = pgTable("LiteLLM_Sessions", {
	sessionKey: text("session_key").primaryKey(),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 会话分支：主键是「我们自己的」分支 ID，而非客户端 session id。
 *
 * 同一客户端会话内部可能做不同 message 列表的工作（分叉/重试/平行编辑），扁平 session
 * 分组无法区分。分支用消息块 ID 的有序前缀表达 lineage：head_prefix 是该分支当前消息序列，
 * base_prefix 是与父分支的最长公共前缀（分叉点）。块 ID 只认内容、不认顺序，顺序由这两个
 * 有序数组承载，因此比较前缀即可归并/分叉，与 Git 的 blob/commit/branch 同构。
 */
export const liteLLM_SessionBranches = pgTable(
	"LiteLLM_SessionBranches",
	{
		branchId: text("branch_id").primaryKey(),
		sessionKey: text("session_key")
			.notNull()
			.references(() => liteLLM_Sessions.sessionKey),
		// 分叉父分支；观测性字段不设 FK（避免自引用循环类型），完整性由写入侧保证。
		parentBranchId: text("parent_branch_id"),
		basePrefix: text("base_prefix").array().notNull().default([]),
		headPrefix: text("head_prefix").array().notNull().default([]),
		firstRequestId: text("first_request_id"),
		lastRequestId: text("last_request_id"),
		requestCount: integer("request_count").notNull().default(0),
		createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
		updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
	},
	(table) => ({
		sessionIdx: index("idx_session_branches_session").on(table.sessionKey),
	}),
);
