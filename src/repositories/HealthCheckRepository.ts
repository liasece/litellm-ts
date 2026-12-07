/**
 * 最新健康检查状态仓库 - LiteLLM_HealthCheckLatest 的唯一访问点。
 *
 * 每个 deployment / alias 一行，只保留最近一次主动检查的结果，写入是覆盖式 upsert；
 * 读取一次性全量，行数与模型数量同阶，不需要分页或缓存。`/health/latest` 从这里
 * 读，浏览器刷新、容器重启或重新部署后仍能看到上次检查的状态与失败原因。
 *
 * `errorMessage` 由调用方在写入前完成脱敏与截断，本仓库只做搬运。
 */

import { sql } from "drizzle-orm";
import type { DrizzleDb } from "../core/db/Database";
import { singletonFor } from "./internal/registry";
import { LiteLLM_HealthCheckLatest } from "../db/schema/healthChecks";

/** 单条健康检查状态的最新快照。 */
export interface LatestHealthCheck {
	/** deployment ID 或 `alias:<模型组名>`。 */
	readonly modelKey: string;
	/** 展示用模型名或别名。 */
	readonly modelName: string;
	/** 检查结果。 */
	readonly status: "healthy" | "unhealthy" | "unknown";
	/** 检查时间（ISO 8601）。 */
	readonly checkedAt: string;
	/** 探测耗时；上游未返回时为 0。 */
	readonly latencyMs?: number;
	/** 失败原因（调用方已脱敏、截断）。 */
	readonly errorMessage?: string;
}

/** 健康检查状态的持久化契约；控制器只依赖这个接口，测试可替换为内存实现。 */
export interface HealthCheckStore {
	/** 读取全部目标的最新检查状态。 */
	listLatest(): Promise<LatestHealthCheck[]>;
	/** 覆盖写入一批检查状态。 */
	saveLatest(checks: readonly LatestHealthCheck[]): Promise<void>;
}

/** `LiteLLM_HealthCheckLatest` 的读写入口。 */
export class HealthCheckRepository implements HealthCheckStore {
	/**
	 * @param _db - Drizzle 数据库实例
	 */
	constructor(private readonly _db: DrizzleDb) {}

	/** 读取全部目标的最新检查状态。 */
	async listLatest(): Promise<LatestHealthCheck[]> {
		const rows = await this._db.select().from(LiteLLM_HealthCheckLatest);
		return rows.map((row) => ({
			modelKey: row.model_key,
			modelName: row.model_name,
			status: row.status === "healthy" || row.status === "unhealthy" ? row.status : "unknown",
			checkedAt: row.checked_at.toISOString(),
			...(row.latency_ms === null ? {} : { latencyMs: row.latency_ms }),
			...(row.error_message === null ? {} : { errorMessage: row.error_message }),
		}));
	}

	/**
	 * 覆盖写入一批检查状态。
	 * @param checks - 待写入状态；同一 modelKey 只应出现一次
	 */
	async saveLatest(checks: readonly LatestHealthCheck[]): Promise<void> {
		if (checks.length === 0) {
			return;
		}
		await this._db
			.insert(LiteLLM_HealthCheckLatest)
			.values(
				checks.map((check) => ({
					model_key: check.modelKey,
					model_name: check.modelName,
					status: check.status,
					checked_at: new Date(check.checkedAt),
					latency_ms: check.latencyMs ?? null,
					error_message: check.errorMessage ?? null,
				})),
			)
			.onConflictDoUpdate({
				target: LiteLLM_HealthCheckLatest.model_key,
				set: {
					model_name: sql`excluded.model_name`,
					status: sql`excluded.status`,
					checked_at: sql`excluded.checked_at`,
					latency_ms: sql`excluded.latency_ms`,
					error_message: sql`excluded.error_message`,
					updated_at: sql`now()`,
				},
			});
	}
}

/** 按 db 实例取仓储单例；同一个连接只构造一次。 */
export const healthCheckRepositoryFor = singletonFor((db: DrizzleDb) => new HealthCheckRepository(db));
