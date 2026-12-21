import { currentRequestRoutingContext, type RequestConcurrencyState } from "./RequestRoutingContext";

/**
 * 归一化并发上限：只有正整数有限并发，其余均按不限制处理。
 * @param limit - 原始配置值
 */
function normalizeLimit(limit: number | undefined | null): number | undefined {
	return typeof limit === "number" && Number.isInteger(limit) && limit > 0 ? limit : undefined;
}

/** 释放一次并发名额；重复调用无效果。 */
export type ConcurrencyRelease = () => void;

interface ConcurrencyWaiter {
	/** 先写入日志的「排队中」状态，拿到名额后必须在它之后写「进行中」。 */
	readonly queued: Promise<void>;
	/**
	 * 绑定了入队请求的作用域；出队可能发生在另一个请求的释放调用里，
	 * 不能靠当前 AsyncLocalStorage 找 reporter，否则会写到释放者的日志行。
	 */
	readonly report: (state: RequestConcurrencyState) => Promise<void>;
	resolve: (release: ConcurrencyRelease) => void;
}

/**
 * 按资源键维护的先进先出并发名额。
 *
 * 为什么不是满额就抛 429：并发限制是容量控制而不是上游故障，下游应当等已有请求
 * 释放名额后继续，按到达队列的先后消费。计数直接写 Router 的 activeRequests Map，
 * 让路由策略仍能看到同一份实时活跃数；键是部署 key 或带前缀的 alias 名。
 *
 * 上限属于资源键的当前配置，不属于某个排队请求。管理端改限后调用 setLimit 立即按
 * 新上限重算出队：调高或清空会唤醒等待者，调低不会召回已获名额的请求，只是暂缓后续
 * 出队。排队者不保存入队时的旧上限，避免配置热更新后仍按旧快照放行。
 *
 * 名额在出队时就先计入 active，状态回报（异步写日志）完成后再 resolve 给调用方：
 * 这样期间新来的请求看到已满会老实排队，不会插队；排队/出队的日志写入顺序也固定。
 */
export class FifoConcurrencyGate {
	private readonly _waiters = new Map<string, ConcurrencyWaiter[]>();
	/** 每个资源键最新一次登记的上限，undefined 表示不限制。 */
	private readonly _limits = new Map<string, number | undefined>();

	/** @param _counts - 与路由策略共享的活跃请求计数，值由本门禁独占修改 */
	constructor(private readonly _counts: Map<string, number>) {}

	/**
	 * 更新某资源键的当前上限并立即按新值出队。
	 *
	 * 只在值变化时重算：调高或清空会按新上限立即出队；调低时已经获得名额的请求不受
	 * 影响，后续出队会等活跃数降到新上限以下。
	 * @param key - 资源键
	 * @param limit - 正整数上限；缺省、null、非整数或非正数视为不限制
	 */
	setLimit(key: string, limit: number | undefined | null): void {
		const bounded = normalizeLimit(limit);
		const known = this._limits.has(key);
		if (known && this._limits.get(key) === bounded) {
			return;
		}
		this._limits.set(key, bounded);
		this._drain(key);
	}

	/**
	 * 当前活跃数；供测试与观测读取。
	 * @param key - 资源键
	 */
	activeCount(key: string): number {
		return this._counts.get(key) ?? 0;
	}

	/**
	 * 取得一个名额；达到上限时排队等待，先到先得。
	 *
	 * 上限只采用资源键已登记的最新配置；该方法没有登记时，才用本次 limit 初始化。
	 * 这样旧请求快照在配置改限后晚到，也不会把较新的上限回退成旧值。
	 * @param key - 资源键；不同资源互不影响
	 * @param limit - 尚未登记该键时使用的初始上限；缺省或非法值视为不限制
	 */
	acquire(key: string, limit?: number | null): Promise<ConcurrencyRelease> {
		if (!this._limits.has(key)) {
			this._limits.set(key, normalizeLimit(limit));
		}
		const bounded = this._limits.get(key);
		const current = Math.max(0, this._counts.get(key) ?? 0);
		const waiters = this._waiters.get(key);
		if (bounded === undefined || (current < bounded && (waiters === undefined || waiters.length === 0))) {
			this._counts.set(key, current + 1);
			return Promise.resolve(this._releaseFor(key));
		}
		const queue = waiters ?? [];
		if (waiters === undefined) {
			this._waiters.set(key, queue);
		}
		const requestContext = currentRequestRoutingContext();
		const report = async (state: RequestConcurrencyState): Promise<void> => {
			const reporter = requestContext?.concurrencyReporter;
			if (reporter !== undefined) {
				await reporter(state);
			}
		};
		let resolve!: (release: ConcurrencyRelease) => void;
		const result = new Promise<ConcurrencyRelease>((done) => {
			resolve = done;
		});
		const queued = Promise.resolve()
			.then(async () => await report("queued"))
			.catch(() => undefined);
		queue.push({ queued: queued, report: report, resolve: resolve });
		return result;
	}

	/**
	 * 生成只生效一次的释放函数。计数先还回去，再按队列顺序补齐空出的名额。
	 * @param key - 资源键
	 */
	private _releaseFor(key: string): ConcurrencyRelease {
		let released = false;
		return () => {
			if (released) {
				return;
			}
			released = true;
			this._counts.set(key, Math.max(0, (this._counts.get(key) ?? 1) - 1));
			this._drain(key);
		};
	}

	/**
	 * 只在队头能拿到名额时出队，保证后来者不会插到仍在等待的请求前面。
	 * @param key - 资源键
	 */
	private _drain(key: string): void {
		const waiters = this._waiters.get(key);
		if (waiters === undefined) {
			return;
		}
		while (waiters.length > 0) {
			const head = waiters[0]!;
			const current = Math.max(0, this._counts.get(key) ?? 0);
			const limit = this._limits.get(key);
			if (limit !== undefined && current >= limit) {
				break;
			}
			waiters.shift();
			this._counts.set(key, current + 1);
			const release = this._releaseFor(key);
			void head.queued
				.then(async () => await head.report("in_progress"))
				.catch(() => undefined)
				.then(() => head.resolve(release));
		}
		if (waiters.length === 0) {
			this._waiters.delete(key);
		}
	}
}
