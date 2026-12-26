/**
 * 订阅账号额度快照的持久化契约。
 *
 * 额度快照原先只活在进程内存里：容器一重启，「这个账号还剩多少额度」的事实全部丢失，
 * 配额页打开就要逐账号等上游响应回来。运行时周期刷新已经产出同一份事实，这里把它按
 * 账号落库：额度接口读取即返回存量快照，新鲜度交给周期刷新，手动刷新才穿透上游。
 *
 * 这里只描述「读一个、写一个」两件事，数据库实现见
 * `src/repositories/SubscriptionQuotaSnapshotRepository.ts`；内存实现只服务测试。
 */

import type { CliProxyAccountQuota } from "../../../cliproxy/CliProxyTypes";
import type { SubscriptionSource } from "../types";

/** 额度快照持久化接口。 */
export interface SubscriptionQuotaSnapshotPersistence {
	/**
	 * 读取账号的存量快照；从未拉取过时为 undefined。
	 * @param accountId - 稳定账号 ID
	 */
	get(accountId: string): Promise<CliProxyAccountQuota | undefined>;
	/**
	 * 写入账号快照；同一账号按 accountId 覆盖。
	 * @param accountId - 稳定账号 ID
	 * @param source - 订阅来源
	 * @param snapshot - 额度接口同形的快照
	 */
	upsert(accountId: string, source: SubscriptionSource, snapshot: CliProxyAccountQuota): Promise<void>;
}

/** 内存实现；只用于测试与未装配数据库的场景。 */
export class MemorySubscriptionQuotaSnapshotPersistence implements SubscriptionQuotaSnapshotPersistence {
	private readonly _rows = new Map<string, CliProxyAccountQuota>();

	/**
	 * 读取存量快照。
	 * @param accountId - 稳定账号 ID
	 */
	async get(accountId: string): Promise<CliProxyAccountQuota | undefined> {
		return this._rows.get(accountId);
	}

	/**
	 * 覆盖写入快照。
	 * @param accountId - 稳定账号 ID
	 * @param _source - 内存实现按账号索引，无需单独存储订阅来源
	 * @param snapshot - 额度接口同形的快照
	 */
	async upsert(accountId: string, _source: SubscriptionSource, snapshot: CliProxyAccountQuota): Promise<void> {
		this._rows.set(accountId, snapshot);
	}
}
