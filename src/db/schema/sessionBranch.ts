import { bigint, integer, text, timestamp, pgTable, index } from "drizzle-orm/pg-core";

/**
 * 客户端会话：一个规范会话键（`s:<uuid>` / `c:<user_id>`）可挂多个分支。
 *
 * 会话键由 litellm_session_group_key 的规范分支产出，与 SpendLogs.session_group_key 同源。
 * 计数由流水触发器维护，包含没有分支的历史行。只供不受权限过滤的总览使用。
 */
export const liteLLM_Sessions = pgTable("LiteLLM_Sessions", {
	sessionKey: text("session_key").primaryKey(),
	requestCount: bigint("request_count", { mode: "number" }).notNull().default(0),
	createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

/**
 * 会话分支：主键是「我们自己的」分支 ID，而非客户端 session id。
 *
 * 新分支仅保存深度，前缀归属由 SessionPrefixes 记录。旧数组留给历史数据回滚。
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
		scopeId: text("scope_id"),
		logicalBranchId: text("logical_branch_id"),
		baseDepth: integer("base_depth").notNull().default(0),
		headDepth: integer("head_depth").notNull().default(0),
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

/** 前缀标识包含归属范围、会话键与有序消息身份，首次建立后不再改挂。 */
export const liteLLM_SessionPrefixes = pgTable(
	"LiteLLM_SessionPrefixes",
	{
		prefixId: text("prefix_id").primaryKey(),
		branchId: text("branch_id")
			.notNull()
			.references(() => liteLLM_SessionBranches.branchId, { onDelete: "cascade" }),
	},
	(table) => ({ branchIdx: index("idx_session_prefixes_branch").on(table.branchId) }),
);
