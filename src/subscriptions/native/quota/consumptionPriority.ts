/**
 * 订阅账号消耗优先级。
 *
 * 动机：有些账号额度很多，但流量没来得及消耗，窗口重置时剩余额度直接作废。
 * 这里从额度快照为每个账号算一个 0..100 的消耗优先级：剩余额度越多、窗口越临近
 * 重置、越宽裕的账号分数越高。调度器给新会话选号时优先落在分档更高的账号上，
 * 同档内仍按平滑加权轮询分摊并发，会话亲和不受影响。
 *
 * 评分口径（确定性计算，不预测流量）：
 * - 分数由**瓶颈窗口**（有剩余比例数据里最小的一块）决定：账号还能吃下多少
 *   流量，取决于它最紧的那块窗口，而不是最宽裕的那块。与额度闸门同口径——
 *   闸门按「任一窗口用尽」拦截，评分按「最紧窗口」排序。
 * - 重置紧迫度只取瓶颈窗口自己的：距重置越近越高，24 小时内线性衰减（已重置
 *   为 1，无重置时间记 0）。其他窗口临近重置不替瓶颈加分——瓶颈没恢复之前，
 *   别的窗口再宽裕也改变不了这个账号的整体可用性。
 * - `score = round(100 × clamp01(瓶颈剩余 × (1 + 0.5 × 瓶颈紧迫度)))`：
 *   各窗口都满额且瓶颈即将重置得 100；瓶颈宽裕但不临近重置按瓶颈剩余额得
 *   0..100；瓶颈快用空的账号即使临近重置也只有几分，不会把新会话引过去。
 * - 多块窗口并列最紧时，紧迫度取其中最高的一块。
 *
 * 曾用「最宽裕窗口（MAX）+ 全窗口最大 stake」的口径，2026-12-25 生产上对
 * CommandCode 失效：五小时窗口人人接近满额且都在一小时内重置，MAX 让每个账号
 * 都饱和在 100，真正拉开差距的月度窗口（18%..98%）完全不可见。改为瓶颈口径后
 * 分数反映「最紧窗口还剩多少」，账号间重新可分。
 *
 * 没有任何窗口剩余数据的账号没有分数，按中档（中性）参与调度：不知道
 * 不等于差，也不值得优先。
 * - 没有任何窗口剩余数据的账号没有分数，按中档（中性）参与调度：不知道
 *   不等于差，也不值得优先。
 *
 * 快照拉取失败（`error`）不动已有分数：不知道，而不是知道「没额度」。
 * 分数只在进程内，重启后由启动时的首轮额度刷新重建，不落盘——它派生自
 * 每 5 分钟刷新的额度快照，落盘反而会在重启后短暂引用过期事实。
 */

import type { CliProxyAccountQuota } from "../../../cliproxy/CliProxyTypes";
import type { SubscriptionQuotaSnapshot, SubscriptionSource } from "../types";

/** 重置紧迫度的线性衰减窗口（小时）：距重置 24 小时内 urgency 从 1 衰减到 0。 */
export const RESET_URGENCY_HOURS = 24;

/** 临近重置对分数的加成系数：瓶颈紧迫度满值（1）时瓶颈剩余放大 1.5 倍。 */
export const RESET_URGENCY_WEIGHT = 0.5;

/** 分档阈值：分数 ≥ 高、≥ 中、其余低；没有分数的账号按中档（中性）。 */
export const CONSUMPTION_BAND_HIGH = 60;
export const CONSUMPTION_BAND_MEDIUM = 30;

/** 消耗优先级分档：0 高（优先消耗）、1 中（中性）、2 低（最后使用）。 */
export type ConsumptionBand = 0 | 1 | 2;

/** 一个账号的消耗优先级。 */
export interface ConsumptionPriorityEntry {
	/** 订阅来源。 */
	readonly source: SubscriptionSource;
	/** 账号 ID。 */
	readonly accountId: string;
	/** 0..100 的消耗优先级分数；无窗口数据时为 null。 */
	readonly score: number | null;
	/** 调度分档；无分数时为 1（中性）。 */
	readonly band: ConsumptionBand;
	/** 计算时间（毫秒时间戳）。 */
	readonly computedAt: number;
}

/**
 * 分数 → 分档。
 * @param score - 0..100 的分数；null 表示没有窗口数据
 */
export function consumptionBandForScore(score: number | null): ConsumptionBand {
	if (score === null) {
		return 1;
	}
	if (score >= CONSUMPTION_BAND_HIGH) {
		return 0;
	}
	if (score >= CONSUMPTION_BAND_MEDIUM) {
		return 1;
	}
	return 2;
}

/**
 * 单个窗口的重置紧迫度（0..1）：越临近重置越高。
 * @param resetTime - 重置时间（ISO 8601）；未知时为 undefined
 * @param now - 当前时间（毫秒时间戳）
 */
function windowUrgency(resetTime: string | undefined, now: number): number {
	if (resetTime === undefined) {
		return 0;
	}
	const resetAt = Date.parse(resetTime);
	if (!Number.isFinite(resetAt)) {
		return 0;
	}
	if (resetAt <= now) {
		// 重置时间已过：快照还没跟上，按「立刻重置」处理，消耗它没有浪费。
		return 1;
	}
	const hoursLeft = (resetAt - now) / (60 * 60 * 1000);
	return Math.max(0, Math.min(1, 1 - hoursLeft / RESET_URGENCY_HOURS));
}

/**
 * 从一个额度窗口集合计算账号消耗优先级分数。
 *
 * 分数由瓶颈窗口（剩余比例最小的一块）决定，加成只看瓶颈窗口自己的重置紧迫度；
 * 并列最紧时紧迫度取最高的一块。没有带剩余比例数据的窗口时返回 null（不知道，
 * 按中性分档参与调度）。
 * @param windows - 额度窗口（剩余比例与重置时间）
 * @param now - 当前时间（毫秒时间戳）
 * @returns 0..100 的整数分数；无数据时 null
 */
export function consumptionPriorityScore(
	windows: readonly { readonly remainingFraction?: number; readonly resetTime?: string }[],
	now = Date.now(),
): number | null {
	let bottleneckRemaining: number | undefined;
	let bottleneckUrgency = 0;
	for (const window of windows) {
		const remaining = window.remainingFraction;
		if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
			continue;
		}
		const clamped = Math.max(0, Math.min(1, remaining));
		const urgency = windowUrgency(window.resetTime, now);
		if (bottleneckRemaining === undefined || clamped < bottleneckRemaining) {
			bottleneckRemaining = clamped;
			bottleneckUrgency = urgency;
		} else if (clamped === bottleneckRemaining && urgency > bottleneckUrgency) {
			// 并列最紧：紧迫度取最高的一块，其余口径不变。
			bottleneckUrgency = urgency;
		}
	}
	if (bottleneckRemaining === undefined) {
		return null;
	}
	const score = Math.round(100 * Math.min(1, bottleneckRemaining * (1 + RESET_URGENCY_WEIGHT * bottleneckUrgency)));
	return Math.max(0, Math.min(100, score));
}

/**
 * 把管理面额度结构（`GET .../quota` 的窗口）换算成评分需要的形状。
 *
 * 管理面窗口用百分比与 `resets_at`，与 Provider 快照的字段名不同；这里只
 * 做换算，口径仍以 {@link consumptionPriorityScore} 为准。
 * @param quota - 管理面额度
 * @returns 评分用窗口列表
 */
export function quotaWindowsForScore(
	quota: CliProxyAccountQuota,
): readonly { readonly remainingFraction?: number; readonly resetTime?: string }[] {
	return quota.windows.map((window) => ({
		remainingFraction: window.remaining_percent === null ? undefined : window.remaining_percent / 100,
		resetTime: window.resets_at ?? undefined,
	}));
}

/**
 * 账号消耗优先级注册表（进程内）。
 *
 * 额度快照（周期刷新与账号卡片手动查询）每次成功后刷新对应账号的分数；
 * 失败不动已有状态。调度器通过 `band()` 读取分档。
 */
export class ConsumptionPriorityRegistry {
	private readonly _entries = new Map<string, ConsumptionPriorityEntry>();

	/**
	 * 用一次 Provider 额度快照刷新账号分数。
	 *
	 * 快照带 `error` 时不动已有状态：拉取失败说明不知道，而不是知道「没额度」。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 * @param snapshot - Provider 归一化后的额度快照
	 * @param now - 当前时间（毫秒时间戳）
	 * @returns 写入后的状态；账号没有任何窗口数据时为 undefined
	 */
	applySnapshot(
		source: SubscriptionSource,
		accountId: string,
		snapshot: SubscriptionQuotaSnapshot,
		now = Date.now(),
	): ConsumptionPriorityEntry | undefined {
		if (snapshot.error !== undefined) {
			return this.state(source, accountId);
		}
		return this._writeScore(source, accountId, consumptionPriorityScore(snapshot.windows ?? [], now), now);
	}

	/**
	 * 用一次管理面额度刷新账号分数（账号卡片手动查询的路径）。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 * @param quota - 管理面额度
	 * @param now - 当前时间（毫秒时间戳）
	 */
	applyQuota(source: SubscriptionSource, accountId: string, quota: CliProxyAccountQuota, now = Date.now()): void {
		this._writeScore(source, accountId, consumptionPriorityScore(quotaWindowsForScore(quota), now), now);
	}

	/**
	 * 读取账号分数；无数据时为 null。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 */
	score(source: SubscriptionSource, accountId: string): number | null {
		return this._entries.get(this._key(source, accountId))?.score ?? null;
	}

	/**
	 * 读取账号调度分档；无数据的账号按中档（中性）返回。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 */
	band(source: SubscriptionSource, accountId: string): ConsumptionBand {
		return this._entries.get(this._key(source, accountId))?.band ?? 1;
	}

	/**
	 * 读取账号完整状态。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 */
	state(source: SubscriptionSource, accountId: string): ConsumptionPriorityEntry | undefined {
		return this._entries.get(this._key(source, accountId));
	}

	/**
	 * 账号被移除时清掉分数。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 */
	remove(source: SubscriptionSource, accountId: string): void {
		this._entries.delete(this._key(source, accountId));
	}

	/** 全部有效状态，供诊断使用。 */
	entries(): readonly ConsumptionPriorityEntry[] {
		return [...this._entries.values()];
	}

	/** 清空全部状态。 */
	reset(): void {
		this._entries.clear();
	}

	/**
	 * 写入一次分数。分数为 null（没有任何窗口数据）时清掉旧分数按中性处理：
	 * 成功但读不到窗口说明旧分数已失去依据，留着会误导调度。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 * @param score - 待写入的分数；null 表示无窗口数据
	 * @param now - 当前时间（毫秒时间戳）
	 * @returns 写入后的状态；无窗口数据时为 undefined
	 */
	private _writeScore(
		source: SubscriptionSource,
		accountId: string,
		score: number | null,
		now: number,
	): ConsumptionPriorityEntry | undefined {
		if (score === null) {
			this._entries.delete(this._key(source, accountId));
			return undefined;
		}
		const entry: ConsumptionPriorityEntry = {
			source: source,
			accountId: accountId,
			score: score,
			band: consumptionBandForScore(score),
			computedAt: now,
		};
		this._entries.set(this._key(source, accountId), entry);
		return entry;
	}

	private _key(source: SubscriptionSource, accountId: string): string {
		return `${source}\0${accountId}`;
	}
}
