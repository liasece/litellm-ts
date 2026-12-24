import { sql } from "drizzle-orm";
import { pgTable, boolean, text, timestamp, integer, bigint, doublePrecision, index, primaryKey } from "drizzle-orm/pg-core";

/** 可重建的会话列表。一行只统计一种日志可见范围，标题始终回查当前有权读取的原始流水。 */
export const liteLLM_SessionCatalog = pgTable(
	"LiteLLM_SessionCatalog",
	{
		sessionKey: text("session_key").notNull(),
		audience: text("audience").notNull(),
		firstSeen: timestamp("first_seen", { precision: 3 }).notNull(),
		lastSeen: timestamp("last_seen", { precision: 3 }).notNull(),
		firstRequestId: text("first_request_id").notNull(),
		lastRequestId: text("last_request_id").notNull(),
		requestCount: bigint("request_count", { mode: "number" }).notNull(),
		branchCount: integer("branch_count").notNull(),
		compressionCount: integer("compression_count").notNull(),
		totalTokens: bigint("total_tokens", { mode: "number" }).notNull(),
		spend: doublePrecision("spend").notNull(),
		clients: text("clients").array().notNull(),
		models: text("models").array().notNull(),
		owners: text("owners").array().notNull(),
		aliases: text("aliases").array().notNull(),
		health: text("health").array().notNull(),
		legacy: boolean("legacy").notNull(),
	},
	(t) => [
		primaryKey({ columns: [t.sessionKey, t.audience] }),
		index("idx_session_catalog_recent").on(t.audience, t.lastSeen.desc(), t.sessionKey.desc()),
		index("idx_session_catalog_signals")
			.on(t.audience, t.lastSeen.desc(), t.sessionKey.desc())
			.where(sql`cardinality(${t.health})>0`),
	],
);

/** 触发器为每次变更生成新版本，后台任务只发布版本仍一致的结果。 */
export const liteLLM_SessionRefresh = pgTable(
	"LiteLLM_SessionRefresh",
	{
		sessionKey: text("session_key").primaryKey(),
		revision: bigint("revision", { mode: "bigint" }).generatedByDefaultAsIdentity(),
		live: boolean("live").notNull().default(true),
		queuedAt: timestamp("queued_at", { withTimezone: true })
			.notNull()
			.default(sql`clock_timestamp()`),
	},
	(t) => [index("idx_session_refresh_queue").on(t.live.desc(), t.queuedAt, t.sessionKey)],
);
