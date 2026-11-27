/**
 * 别名目标分配器：决定「同一会话这次落在哪个目标」。
 *
 * 分配必须带会话亲和，否则同一会话的连续请求会被摊到不同上游：
 * 上游侧的提示缓存命中率下降，部分模型还会因为上下文不连续而报错。
 * 因此这里只把「新会话」交给分配规则，已绑定会话在 TTL 内保持原目标。
 *
 * 状态跨请求存活（放在 Router 上），因为每个请求的 FallbackHandler 都是新快照。
 * 只在本进程内存中保存：单实例服务，且丢失亲和只影响缓存命中，不影响正确性。
 */
import type { ModelGroupAliasAllocation } from "../shared/ModelGroupAlias";

/** 分配入口：FallbackHandler 只依赖这个接口，测试可注入固定实现。 */
export interface AliasTargetAllocator {
	/**
	 * 为一次别名解析选择主目标。
	 * @param alias - 别名（状态按别名隔离，两个别名可以有各自的轮转顺序）
	 * @param targets - 该别名声明的同级候选（至少一项，重复项由实现去重）
	 * @param strategy - 分配规则，调用方保证不是 `ordered`
	 * @param sessionKey - 会话键；空字符串表示不记亲和
	 * @returns 选中目标，没有候选时返回 undefined
	 */
	choose(alias: string, targets: readonly string[], strategy: ModelGroupAliasAllocation, sessionKey: string): string | undefined;
	/** 丢弃该会话的全部别名亲和（目标失败换候选时调用）。 */
	forgetSession(sessionKey: string): void;
}

/** 会话亲和的默认有效期：与订阅账号调度保持一致，避免两层的粘性时间不同步。 */
const DEFAULT_AFFINITY_TTL_MS = 60 * 60 * 1000;
/** 亲和表上限：按会话数封顶，防止长跑进程无限增长。 */
const DEFAULT_MAX_AFFINITY_ENTRIES = 10_000;

/** 一次会话绑定：目标与过期时间。 */
interface AffinityEntry {
	readonly target: string;
	readonly expiresAt: number;
}

/** 分配器配置；不传时使用与订阅账号调度一致的默认亲和有效期。 */
export interface AliasTargetAllocatorOptions {
	/** 会话亲和有效期（毫秒），0 表示关闭亲和。 */
	readonly affinityTtlMs?: number;
	/** 亲和表上限（按会话计）。 */
	readonly maxAffinityEntries?: number;
	/** 时间源，测试注入。 */
	readonly now?: () => number;
}

/** 默认分配器：`balanced` 按声明顺序轮转，`least-recently-used` 取最久未用，会话在 TTL 内固定。 */
export class SessionAffinityAliasAllocator implements AliasTargetAllocator {
	private readonly _affinityTtlMs: number;
	private readonly _maxAffinityEntries: number;
	private readonly _now: () => number;
	/** 会话 → 该会话绑定的各个别名目标。按会话分桶，换目标时能整会话清掉。 */
	private readonly _affinity = new Map<string, Map<string, AffinityEntry>>();
	private _affinityCount = 0;
	/** 别名 → 轮转游标（`balanced`）。 */
	private readonly _cursors = new Map<string, number>();
	/** 别名 + 目标 → 最近一次被选中的序号（`least-recently-used`）。 */
	private readonly _lastUsed = new Map<string, number>();
	private _sequence = 0;

	constructor(options: AliasTargetAllocatorOptions = {}) {
		this._affinityTtlMs = options.affinityTtlMs ?? DEFAULT_AFFINITY_TTL_MS;
		this._maxAffinityEntries = options.maxAffinityEntries ?? DEFAULT_MAX_AFFINITY_ENTRIES;
		this._now = options.now ?? Date.now;
	}

	/**
	 * 选择本次请求的主目标。
	 * @param alias - 别名，状态按别名隔离
	 * @param targets - 同级候选，实现负责去重
	 * @param strategy - 分配规则；`ordered` 不会走到这里
	 * @param sessionKey - 会话键，空字符串表示不记亲和
	 * @returns 选中目标；没有候选时返回 undefined
	 */
	choose(alias: string, targets: readonly string[], strategy: ModelGroupAliasAllocation, sessionKey: string): string | undefined {
		const unique = [...new Set(targets)];
		if (unique.length === 0) {
			return undefined;
		}
		if (unique.length === 1) {
			return unique[0];
		}
		// 时段 alias 的目标由时间决定，调用方不会走到这里；这里只处理等价目标。
		if (sessionKey && this._affinityTtlMs > 0) {
			const entry = this._affinity.get(sessionKey)?.get(alias);
			if (entry !== undefined && entry.expiresAt > this._now() && unique.includes(entry.target)) {
				this._touch(alias, entry.target);
				return entry.target;
			}
		}
		const target = strategy === "least-recently-used" ? this._leastRecentlyUsed(alias, unique) : this._nextBalanced(alias, unique);
		this._touch(alias, target);
		if (sessionKey && this._affinityTtlMs > 0) {
			this._remember(sessionKey, alias, target);
		}
		return target;
	}

	/**
	 * 丢弃该会话的全部别名亲和。
	 * @param sessionKey - 会话键
	 */
	forgetSession(sessionKey: string): void {
		if (!sessionKey) {
			return;
		}
		const bound = this._affinity.get(sessionKey);
		if (bound !== undefined) {
			this._affinityCount -= bound.size;
			this._affinity.delete(sessionKey);
		}
	}

	/**
	 * 按声明顺序轮转；游标只在新决策时前进，亲和命中不改变顺序。
	 * @param alias - 别名
	 * @param targets - 去重后的候选
	 */
	private _nextBalanced(alias: string, targets: readonly string[]): string {
		const cursor = this._cursors.get(alias) ?? 0;
		this._cursors.set(alias, cursor + 1);
		return targets[cursor % targets.length]!;
	}

	/**
	 * 取最久没有被选中的目标；从未使用过的排在已使用的前面。
	 * @param alias - 别名
	 * @param targets - 去重后的候选
	 */
	private _leastRecentlyUsed(alias: string, targets: readonly string[]): string {
		let chosen = targets[0]!;
		let oldest = Number.POSITIVE_INFINITY;
		for (const target of targets) {
			const used = this._lastUsed.get(this._targetKey(alias, target)) ?? 0;
			if (used < oldest) {
				oldest = used;
				chosen = target;
			}
		}
		return chosen;
	}

	/**
	 * 记录目标最近一次被选中。
	 * @param alias - 别名
	 * @param target - 目标模型
	 */
	private _touch(alias: string, target: string): void {
		this._sequence += 1;
		this._lastUsed.set(this._targetKey(alias, target), this._sequence);
	}

	/**
	 * 写入会话绑定，必要时淘汰最早建立的会话。
	 * @param sessionKey - 会话键
	 * @param alias - 别名
	 * @param target - 目标模型
	 */
	private _remember(sessionKey: string, alias: string, target: string): void {
		if (this._affinityCount >= this._maxAffinityEntries && !this._affinity.has(sessionKey)) {
			const oldest = this._affinity.keys().next().value;
			if (oldest !== undefined) {
				this._affinityCount -= this._affinity.get(oldest)?.size ?? 0;
				this._affinity.delete(oldest);
			}
		}
		let bound = this._affinity.get(sessionKey);
		if (bound === undefined) {
			bound = new Map();
			this._affinity.set(sessionKey, bound);
		}
		if (!bound.has(alias)) {
			this._affinityCount += 1;
		}
		bound.set(alias, { target: target, expiresAt: this._now() + this._affinityTtlMs });
	}

	/**
	 * 组合「别名 + 目标」的 LRU 键。
	 * @param alias - 别名
	 * @param target - 目标模型
	 */
	private _targetKey(alias: string, target: string): string {
		return `${alias}\u0000${target}`;
	}
}
