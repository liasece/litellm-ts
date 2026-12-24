import { boolean, bigint, doublePrecision, pgTable, text, integer, jsonb, timestamp, index } from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";
import type { CallType, SpendLogStatus } from "../../types/spendEnums";

export const liteLLM_SpendLogs = pgTable(
	"LiteLLM_SpendLogs",
	{
		request_id: text("request_id").notNull().primaryKey(),
		call_type: text("call_type").$type<CallType>().notNull(),
		api_key: text("api_key").default("").notNull(),
		spend: doublePrecision("spend").default(0.0).notNull(),
		total_tokens: integer("total_tokens").default(0).notNull(),
		prompt_tokens: integer("prompt_tokens").default(0).notNull(),
		completion_tokens: integer("completion_tokens").default(0).notNull(),
		/**
		 * Usage 热路径的 cache token 投影，来源与日汇总表同名字段一致：
		 * 优先 `metadata.additional_usage_values`，回退 `metadata.usage_object`。
		 * 原始日志按浏览器本地日聚合时不能复用 UTC 日汇总，故在这里保留一份。
		 */
		cache_read_input_tokens: bigint("cache_read_input_tokens", { mode: "number" }).default(0).notNull(),
		cache_creation_input_tokens: bigint("cache_creation_input_tokens", { mode: "number" }).default(0).notNull(),
		/**
		 * 本行实收的每 token 单价（已含峰时倍率），键与
		 * `metadata.cost_breakdown.price_snapshot.unit_prices` 相同。
		 *
		 * 单价会变（上游调价、部署改价、价目表更新），这一列是请求结束时的账单事实：
		 * 列表投影、导出与按单价核对直接读列，不必为每行 detoast 整份 metadata。
		 * 未乘倍率的基础价仍留在 metadata 快照里，供费用气泡展示「基础价 ×倍率」。
		 */
		unit_prices: jsonb("unit_prices").$type<Record<string, number>>(),
		/** 请求开始时命中的峰谷档位；部署未配置峰谷时为 null。 */
		peak_tier: text("peak_tier").$type<"peak" | "off_peak">(),
		startTime: timestamp("startTime", { precision: 3 }).notNull(),
		endTime: timestamp("endTime", { precision: 3 }).notNull(),
		request_duration_ms: integer("request_duration_ms"),
		completionStartTime: timestamp("completionStartTime", { precision: 3 }),
		model: text("model").default("").notNull(),
		model_id: text("model_id").default(""),
		model_group: text("model_group").default(""),
		/**
		 * 最终实际执行的公共模型组；`model_group` 仍保留客户端原始请求值。
		 * Usage/Speed 的「模型组」维度读取此列，避免为每个分组解压 metadata。
		 */
		resolved_model_group: text("resolved_model_group"),
		/**
		 * 实际上游请求体里的模型名（alias/fallback/供应商改写后）。
		 *
		 * `model` 在部分路由仍保留请求别名；统计若按它分组会把 alias 与真实执行模型混在
		 * 一起。写入侧投影到小列，迁移回填历史行，Usage/Speed 聚合直接按此列分组，
		 * 不再为每行 detoast `proxy_server_request`。空值表示旧行或未记录正文，读取侧回退。
		 */
		upstream_model: text("upstream_model"),
		custom_llm_provider: text("custom_llm_provider").default(""),
		api_base: text("api_base").default(""),
		/**
		 * 实际上游 key 的 SHA-256；NULL 表示未记录（历史行、无 key 或签名字段）。
		 * 账号/凭据归属不在这里，见 `LiteLLM_UpstreamKeyAccount`。
		 */
		upstream_key_hash: text("upstream_key_hash"),
		user: text("user").default(""),
		metadata: jsonb("metadata").default("{}"),
		/**
		 * 过滤用冗余列，取值与 metadata 中的同名字段一致（`user_api_key_alias` /
		 * `error_information.error_code`）。metadata 平均约 1–3 KB 且存放在 TOAST，
		 * 直接用它做表头过滤要为窗口内每一行解压整份 JSON（冷缓存下 24h 窗口 9–40 s）；
		 * 这两列让过滤只读小列，写入时由服务端填好，历史行由
		 * `scripts/backfill-spend-log-filter-columns.cjs` 回填。
		 */
		key_alias: text("key_alias"),
		error_code: text("error_code"),
		cache_hit: text("cache_hit").default(""),
		cache_key: text("cache_key").default(""),
		request_tags: jsonb("request_tags").default("[]"),
		team_id: text("team_id"),
		organization_id: text("organization_id"),
		end_user: text("end_user"),
		requester_ip_address: text("requester_ip_address"),
		messages: jsonb("messages").default("{}"),
		response: jsonb("response").default("{}"),
		session_id: text("session_id"),
		session_group_key: text("session_group_key").generatedAlwaysAs(
			() => sql`litellm_session_group_key(metadata, session_id, request_id)`,
		),
		status: text("status").$type<SpendLogStatus>(),
		/** 内部分支标识。未保留有效消息快照或尚未归并时为空。 */
		branch_id: text("branch_id"),
		/** 原始快照的分支可因上下文维护而变化，界面仍按逻辑分支聚合。 */
		snapshot_branch_id: text("snapshot_branch_id"),
		/** 写入触发器提取的查询字段，旧流水允许缺失。 */
		session_client: text("session_client"),
		session_depth: integer("session_depth"),
		session_declared: boolean("session_declared"),
		session_kind: text("session_kind").notNull().default("main"),
		session_checkpoint: text("session_checkpoint"),
		mcp_namespaced_tool_name: text("mcp_namespaced_tool_name"),
		/**
		 * 代理请求端点的路径投影（去掉 query），来源 `proxy_server_request.url`。
		 * Endpoint 聚合/导出只读此列，不再为 22 B 的 URL 解压整份 proxy JSON。
		 */
		endpoint: text("endpoint"),
		agent_id: text("agent_id"),
		proxy_server_request: jsonb("proxy_server_request").default("{}"),
	},
	(table) => ({
		startTimeIdx: index("idx_spend_logs_start_time").on(table.startTime),
		startTimeRequestIdIdx: index("idx_spend_logs_start_time_request_id").on(table.startTime, table.request_id),
		endUserIdx: index("idx_spend_logs_end_user").on(table.end_user),
		sessionIdIdx: index("idx_spend_logs_session_id").on(table.session_id),
		sessionBranchIdx: index("idx_spend_logs_session_branch").on(table.session_group_key, table.branch_id),
		sessionGroupTimeIdx: index("idx_spend_logs_session_group_time").on(table.session_group_key, table.startTime, table.request_id),
		// Error Code 过滤是等值匹配，索引能把「窗口内逐行解压 metadata」换成精确查找。
		// key_alias 过滤保持 Python 的 LIKE '%x%' 语义，btree 用不上，因此不为它建索引。
		errorCodeTimeIdx: index("idx_spend_logs_error_code_time").on(table.error_code, table.startTime),
		// All Time（无时间谓词）下这些等值筛选没有可用索引会全表扫，为常用列补 btree。
		modelIdIdx: index("idx_spend_logs_model_id").on(table.model_id),
		teamIdIdx: index("idx_spend_logs_team_id").on(table.team_id),
		apiKeyIdx: index("idx_spend_logs_api_key").on(table.api_key),
		userIdx: index("idx_spend_logs_user").on(table.user),
		statusIdx: index("idx_spend_logs_status").on(table.status),
	}),
);
