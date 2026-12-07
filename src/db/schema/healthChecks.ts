import { integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * 最新健康检查状态 - LiteLLM_HealthCheckLatest
 *
 * 每个 `model_key` 一行，`model_key` 是 deployment ID 或 `alias:<模型组名>`。
 * 只保存最近一次主动检查的结果，不保留历史；`/health/latest` 从本表读取，因此
 * 浏览器刷新、容器重启或重新部署后仍能看到上次检查的状态与失败原因。
 *
 * 失败原因是经过脱敏的上游错误文本（见 `HealthProbeErrors`），不是完整的请求或响应体。
 * 表结构见 drizzle/0028_model_health_check_latest.sql。
 */
export const LiteLLM_HealthCheckLatest = pgTable("LiteLLM_HealthCheckLatest", {
	/** deployment ID 或 `alias:<模型组名>`；同一目标只保留最近一次检查。 */
	model_key: text("model_key").primaryKey(),
	/** 展示用模型名或别名。 */
	model_name: text("model_name").notNull(),
	/** healthy / unhealthy / unknown。 */
	status: text("status").notNull(),
	/** 检查时间。 */
	checked_at: timestamp("checked_at", { withTimezone: true, precision: 3 }).notNull(),
	/** 探测耗时；上游未返回时为 0。 */
	latency_ms: integer("latency_ms"),
	/** 失败原因（已脱敏、截断）；健康时为空。 */
	error_message: text("error_message"),
	/** 最近写入时间，用于排查本行何时被刷新。 */
	updated_at: timestamp("updated_at", { withTimezone: true, precision: 3 }).defaultNow().notNull(),
});
