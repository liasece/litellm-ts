/**
 * 订阅账号额度快照仓库 - LiteLLM_SubscriptionQuotaSnapshot 的唯一访问点。
 *
 * 一行一个账号的整体 JSON 快照，与额度接口响应同形。写入按 accountId upsert，
 * 读取单账号全量（配额页逐账号请求，没有全量读的需求）。
 *
 * 读取时校验 payload 形状：快照只由本服务写入，但数据库里的内容仍可能被手工改动或
 * 旧版本写坏；形状不符就当作没有快照，让调用方回落真实上游，而不是把半截数据画到页面上。
 */

import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { DrizzleDb } from "../core/db/Database";
import { singletonFor } from "./internal/registry";
import { LiteLLM_SubscriptionQuotaSnapshot } from "../db/schema/subscriptionQuotaSnapshot";
import type { CliProxyAccountQuota } from "../cliproxy/CliProxyTypes";
import type {
	SubscriptionQuotaSnapshotPersistence,
} from "../subscriptions/native/quota/quotaSnapshotPersistence";
import type { SubscriptionSource } from "../subscriptions/native/types";

/** 快照 payload 的形状校验；与 CliProxyAccountQuota 对应。 */
const snapshotSchema = z.object({
	provider: z.string(),
	plan: z.string().nullable(),
	subscription_expires_at: z.string().nullable(),
	windows: z.array(
		z.object({
			id: z.string(),
			label: z.string(),
			used_percent: z.number().nullable(),
			remaining_percent: z.number().nullable(),
			resets_at: z.string().nullable(),
		}),
	),
	balances: z.array(z.object({ label: z.string(), used: z.number(), limit: z.number(), unit: z.string() })),
	email: z.string().nullable().optional(),
	subscription_state: z.enum(["active", "canceling", "canceled"]).optional(),
	fetched_at: z.string(),
});

/** 订阅账号额度快照仓库。 */
export class SubscriptionQuotaSnapshotRepository implements SubscriptionQuotaSnapshotPersistence {
	/**
	 * @param _db - Drizzle 数据库实例
	 */
	constructor(private readonly _db: DrizzleDb) {}

	/**
	 * 读取账号的存量快照；没有行或形状不符时为 undefined。
	 * @param accountId - 稳定账号 ID
	 */
	async get(accountId: string): Promise<CliProxyAccountQuota | undefined> {
		const rows = await this._db
			.select()
			.from(LiteLLM_SubscriptionQuotaSnapshot)
			.where(eq(LiteLLM_SubscriptionQuotaSnapshot.account_id, accountId))
			.limit(1);
		const payload: unknown = rows[0]?.payload;
		const parsed = snapshotSchema.safeParse(payload);
		return parsed.success ? parsed.data : undefined;
	}

	/**
	 * 覆盖写入账号快照。
	 * @param accountId - 稳定账号 ID
	 * @param source - 订阅来源
	 * @param snapshot - 额度接口同形的快照
	 */
	async upsert(accountId: string, source: SubscriptionSource, snapshot: CliProxyAccountQuota): Promise<void> {
		await this._db
			.insert(LiteLLM_SubscriptionQuotaSnapshot)
			.values({
				account_id: accountId,
				provider: source,
				payload: snapshot,
			})
			.onConflictDoUpdate({
				target: LiteLLM_SubscriptionQuotaSnapshot.account_id,
				set: {
					provider: sql`excluded.provider`,
					payload: sql`excluded.payload`,
					updated_at: sql`now()`,
				},
			});
	}
}

/**
 * 按 db 实例取仓储单例（同一个 db 只构造一次）。
 * @param db - drizzle 句柄
 */
export const subscriptionQuotaSnapshotRepositoryFor = singletonFor((db: DrizzleDb) => new SubscriptionQuotaSnapshotRepository(db));