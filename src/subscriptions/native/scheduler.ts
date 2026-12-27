/**
 * 订阅账号调度。
 *
 * 默认行为对齐旧运行时的 `session-affinity: true` + 轮询 + 关闭冷却：
 * 同一会话优先复用上次账号，否则按权重平滑轮询。凭据过期不在这里过滤，
 * 由鉴权层在发送前刷新；只有显式禁用/归档的账号不参与调度。
 */

import { ApiError } from "../../core/api/ApiError";
import type { ModelGroupAliasAllocation } from "../../shared/ModelGroupAlias";
import { DEFAULT_RECOVERY_PROBATION_MS } from "../../shared/RecoveryProbe";
import type { SubscriptionFailureKind } from "../../shared/SubscriptionFailure";
import type { SubscriptionAccount, SubscriptionSource } from "./types";

/** 调度器选项。 */
export interface SubscriptionAccountSchedulerOptions {
	/** 会话亲和有效期（毫秒）；<=0 关闭亲和。 */
	readonly affinityTtlMs?: number;
	/** 会话亲和缓存上限。 */
	readonly maxAffinityEntries?: number;
	/** 候选账号加载器；提供后可直接使用 pick。 */
	readonly loadAccounts?: (source: SubscriptionSource) => Promise<readonly SubscriptionAccount[]>;
	/** 额度闸门：返回当前因额度用尽不可用的账号 ID；见 quota/QuotaAvailability。 */
	readonly blocking?: (source: SubscriptionSource, now: number) => ReadonlySet<string>;
	/**
	 * 消耗优先级分档：数值越小越优先（0 高、1 中、2 低）。
	 *
	 * 新会话（没有命中亲和）选号时先落在分档最小的账号组里；同组内仍按权重
	 * 平滑轮询分摊并发。提供该钩子后，会话亲和与冷却分组的语义不变。
	 * 见 quota/consumptionPriority。
	 */
	readonly consumptionBand?: (source: SubscriptionSource, accountId: string) => number;
	/** 账号状态变化回调；用于把冷却与最近失败时间落盘。 */
	readonly onStateChange?: (source: SubscriptionSource, accountId: string) => void;
}

/** 一次调度结果。 */
export interface SubscriptionAccountSelection {
	/** 选中账号。 */
	readonly account: SubscriptionAccount;
	/** 是否命中会话亲和。 */
	readonly affinity: boolean;
	/** 是否因为额度闸门挡住了全部账号而兜底放行。 */
	readonly quotaFallback?: boolean;
	/**
	 * 冷却已到期、还没验证过，因而没有参与本次选号的账号 ID。
	 *
	 * 调用方为这些账号各发一个后台探针；探针的结论决定它们是
	 * 立刻回到轮转，还是继续冷却。为空表示本次没有需要验证的账号。
	 */
	readonly pendingVerification?: readonly string[];
}

/** 落盘后可恢复的账号状态。 */
export interface SubscriptionAccountSchedulerState {
	/** 订阅来源。 */
	readonly source: SubscriptionSource;
	/** 账号 ID。 */
	readonly accountId: string;
	/** 最近一次失败时间（毫秒时间戳）。 */
	readonly lastFailureAt?: number;
}

/** 额度耗尽冷却上限（毫秒）：周额度可能几天后才重置，这里只做兜底，精确时间由额度闸门负责。 */
const MAX_EXHAUSTED_COOLDOWN_MS = 24 * 60 * 60 * 1000;

/**
 * 一个账号当前的冷却状态：账号级冷却与各模型级冷却里最晚结束的一条。
 *
 * 卡片要回答「这个账号现在为什么不能用、什么时候能用」，所以除了截止时间和展示用
 * 原因，还带上上游状态码与被限流的模型；原因字符串本身是给日志看的，界面不解析它。
 */
export interface SubscriptionAccountCooldown {
	/** 冷却截止时间（毫秒时间戳）。 */
	readonly until: number;
	/** 展示用原因，例如 `HTTP 429: rate limit exceeded`。 */
	readonly reason: string;
	/** 上游状态码；额度耗尽这类没有状态码的冷却为空。 */
	readonly status?: number;
	/** 模型级冷却对应的上游模型名；账号级冷却为空。 */
	readonly model?: string;
	/** 失败的语义类别；界面按它显示标签，不看状态码猜。旧调用方可能不提供。 */
	readonly kind?: SubscriptionFailureKind;
}

/** 会话亲和记录。 */
interface AffinityEntry {
	readonly accountId: string;
	expiresAt: number;
}

/** 模型组还有后备时可以只触发探测，本次不向订阅账号发送用户上下文。 */
type AccountDecision =
	| SubscriptionAccountSelection
	| {
			readonly account: undefined;
			readonly pendingVerification: readonly string[];
			readonly reason?: string;
	  };

/** 平滑加权轮询的当前权重。 */
interface WeightedState {
	readonly current: Map<string, number>;
}

/**
 * 冷却粒度：账号级表示整套凭据或其付费主体失效，模型级表示只是某个模型在这个账号上不行。
 */
export type SubscriptionCooldownScope = "account" | "model";

/** 一次失败在调度器里的归属信息。 */
interface CooledFailure {
	/** 账号来源。 */
	readonly source: SubscriptionSource;
	/** 账号 ID。 */
	readonly accountId: string;
	/** 上游状态码。 */
	readonly status: number;
	/** 上游 Retry-After 换算的毫秒数。 */
	readonly retryAfterMs?: number;
	/** 上游模型名；账号级冷却时忽略。 */
	readonly model?: string;
	/** 上游错误摘要。 */
	readonly detail?: string;
	/** 失败的语义类别；缺省时退回状态码的旧判定。 */
	readonly kind?: SubscriptionFailureKind;
}

/**
 * 语义类别决定冷却粒度：凭据和额度属于整个账号；模型权限、限流、上游故障与请求错误
 * 只影响当前模型（请求错误通常没有可计量的冷却时长，由时长逻辑忽略）。
 * @param status - 上游状态码，仅在类别缺失时兼容旧调用
 * @param kind - 上游失败语义
 */
function failureCooldownScope(status: number, kind: SubscriptionFailureKind | undefined): SubscriptionCooldownScope {
	if (kind !== undefined) {
		return kind === "credential" || kind === "quota" ? "account" : "model";
	}
	return status === 401 || status === 402 || status === 403 ? "account" : "model";
}

/**
 * 没有 Retry-After 时按语义给默认退避。
 *
 * 旧调用方不传类别，保留按状态码的退避。带类别时仍让 429 的 30 秒、5xx 的 10 秒与
 * 凭据的 60 秒一致；另外把 403 的模型权限也按 60 秒冷却，并且不再因为它的状态码是
 * 403 就归到账号级。
 * @param status - 上游状态码
 * @param kind - 上游失败语义
 */
function defaultCooldownMs(status: number, kind: SubscriptionFailureKind | undefined): number {
	if (kind === "request") {
		return 0;
	}
	if (kind === "rate_limit") {
		return 30_000;
	}
	if (kind === "upstream") {
		return 10_000;
	}
	if (kind === "credential" || kind === "permission" || kind === "quota") {
		return 60_000;
	}
	return status === 429 ? 30_000 : status === 401 || status === 402 || status === 403 ? 60_000 : status >= 500 ? 10_000 : 0;
}

/**
 * 按来源维护调度状态。
 */
export class SubscriptionAccountScheduler {
	private readonly _affinityTtlMs: number;
	private readonly _maxAffinityEntries: number;
	private readonly _affinity = new Map<string, AffinityEntry>();
	private readonly _weighted = new Map<SubscriptionSource, WeightedState>();
	/** 账号 → 最近一次被选中的序号（`least-recently-used`）。 */
	private readonly _lastSelectedAt = new Map<string, number>();
	private _selectionSequence = 0;
	private readonly _cooldown = new Map<string, SubscriptionAccountCooldown>();
	/** 无法构造探针时只延后重试。新一轮失败替换冷却对象后旧的退避自动失效。 */
	private readonly _retryProbeAt = new WeakMap<SubscriptionAccountCooldown, number>();
	private readonly _loadAccounts?: (source: SubscriptionSource) => Promise<readonly SubscriptionAccount[]>;
	/**
	 * 最近一次失败时间，用于「无错误优先、其次最远错误优先」的分组。
	 *
	 * 只记账号级时间戳，不区分失败原因：调度要判断的是「这个账号是否刚出过问题」，
	 * 而不是这次失败属于凭证、限流还是额度。成功不清除时间戳——清除会让刚被证明
	 * 可用的账号立刻回到「从未失败」组，把其他账号饿死；它只在所有账号都有失败
	 * 记录时才靠失败时间先后排序。
	 */
	private readonly _lastFailureAt = new Map<string, number>();
	private readonly _blocking?: (source: SubscriptionSource, now: number) => ReadonlySet<string>;
	private readonly _consumptionBand?: (source: SubscriptionSource, accountId: string) => number;
	private readonly _onStateChange?: (source: SubscriptionSource, accountId: string) => void;

	constructor(options: SubscriptionAccountSchedulerOptions = {}) {
		this._affinityTtlMs = options.affinityTtlMs ?? 60 * 60 * 1000;
		this._maxAffinityEntries = options.maxAffinityEntries ?? 10_000;
		this._loadAccounts = options.loadAccounts;
		this._blocking = options.blocking;
		this._consumptionBand = options.consumptionBand;
		this._onStateChange = options.onStateChange;
	}

	/**
	 * 选出一个账号；使用构造时注入的候选加载器。
	 * @param source - 账号来源
	 * @param sessionKey - 会话键；空串关闭亲和
	 * @param exclude - 本次请求已失败、需要排除的账号 ID
	 * @param model - 上游模型名；提供后只受该模型的冷却窗口影响，见 markFailure 的粒度说明
	 * @param allocation - 别名层声明的目标分配规则；`least-recently-used` 改按最久未用选号
	 * @throws {ApiError} 调度器未配置加载器或没有可用账号时抛出
	 */
	async pick(
		source: SubscriptionSource,
		sessionKey: string,
		exclude?: ReadonlySet<string>,
		model?: string,
		allocation?: ModelGroupAliasAllocation,
	): Promise<SubscriptionAccountSelection> {
		if (!this._loadAccounts) {
			throw ApiError.unavailable("调度器未配置账号加载器");
		}
		const candidates = await this._loadAccounts(source);
		return this.select(source, sessionKey, candidates, exclude, model, allocation);
	}

	/**
	 * 从给定候选集中选出账号；候选为空时抛 503。
	 * @param source - 账号来源
	 * @param sessionKey - 会话键
	 * @param candidates - 候选账号
	 * @param exclude - 排除账号
	 * @param model - 上游模型名；提供后额外考虑该模型自己的冷却窗口
	 * @param allocation - 别名层声明的目标分配规则；只影响层内选择，不改变优先级与冷却
	 * @throws {ApiError} 候选为空时抛出
	 */
	select(
		source: SubscriptionSource,
		sessionKey: string,
		candidates: readonly SubscriptionAccount[],
		exclude?: ReadonlySet<string>,
		model?: string,
		allocation?: ModelGroupAliasAllocation,
	): SubscriptionAccountSelection {
		const decision = this.selectForRequest(source, sessionKey, candidates, () => false, {
			exclude: exclude,
			model: model,
			allocation: allocation,
		});
		if (!decision.account) {
			throw ApiError.unavailable(`没有可用的 ${source} 订阅账号`);
		}
		return decision;
	}

	/**
	 * 选号时同时考虑调用方是否有其他部署可以接手。只有整条链都没有替代目标时，
	 * 才允许本次请求尝试待验证账号。这个例外不清除冷却记录，不能替后续请求放行。
	 * @param source - 订阅来源
	 * @param sessionKey - 会话键
	 * @param candidates - 可供选择的账号
	 * @param hasAlternative - 外层路由仍有可用部署
	 * @param options - 已尝试账号、上游模型和别名分配规则
	 * @throws {ApiError} 当前模型没有可用账号
	 */
	selectForRequest(
		source: SubscriptionSource,
		sessionKey: string,
		candidates: readonly SubscriptionAccount[],
		hasAlternative: () => boolean,
		options: { exclude?: ReadonlySet<string>; model?: string; allocation?: ModelGroupAliasAllocation },
	): AccountDecision {
		const { exclude, model, allocation } = options;
		const now = Date.now();
		// 每次选号重新读取额度快照，耗尽期间不向该账号发送探针。快照过期或刷新后，
		// 该账号自然回到原有的模型级冷却和探测流程，不因本地退回而另起一轮部署冷却。
		const blocked = this._blocking?.(source, now);
		const stable: SubscriptionAccount[] = [];
		const probation: SubscriptionAccount[] = [];
		const exhausted: SubscriptionAccount[] = [];
		const probes: string[] = [];
		for (const account of candidates) {
			if (account.disabled || account.weight <= 0 || exclude?.has(account.id)) {
				continue;
			}
			const cooldown = this._effectiveCooldown(source, account.id, model);
			if (cooldown && cooldown.until > now) {
				continue;
			}
			if (blocked?.has(account.id)) {
				exhausted.push(account);
			} else if (!cooldown) {
				stable.push(account);
			} else {
				// 到期只表示允许探测。直到探测或最后选择的真实请求成功，原冷却条目仍保留。
				probation.push(account);
				if ((this._retryProbeAt.get(cooldown) ?? 0) <= now) {
					probes.push(account.id);
				}
			}
		}
		if (stable.length === 0 && hasAlternative()) {
			if (probation.length > 0) {
				return { account: undefined, pendingVerification: probes };
			}
			if (exhausted.length > 0) {
				return { account: undefined, pendingVerification: [], reason: "订阅账号额度已用尽" };
			}
			if (candidates.some((account) => !account.disabled && account.weight > 0 && !exclude?.has(account.id))) {
				return { account: undefined, pendingVerification: [], reason: "订阅账号仍处于冷却中" };
			}
		}
		const quotaFallback = stable.length === 0 && probation.length === 0 && exhausted.length > 0;
		const usable = stable.length > 0 ? stable : probation.length > 0 ? probation : exhausted;
		const pendingVerification = stable.length > 0 && probes.length > 0 ? probes : undefined;
		if (usable.length === 0) {
			const cooling = candidates.filter((account) => (this._effectiveCooldown(source, account.id, model)?.until ?? 0) > now);
			if (cooling.length > 0) {
				// 冷却原因（含上游状态码与错误摘要）一并回显：否则调用方只看到「稍后重试」，
				// 无法知道是限流、超时还是凭证失效。
				const reasons = [
					...new Set(
						cooling
							.map((candidate) => this._effectiveCooldown(source, candidate.id, model)?.reason)
							.filter((reason): reason is string => typeof reason === "string" && reason.length > 0),
					),
				];
				const suffix = reasons.length > 0 ? `（最近失败：${reasons.join("；")}）` : "";
				throw ApiError.tooManyRequests(
					(model
						? `所有 ${source} 订阅账号在该模型（${model}）上都处于冷却中，请稍后重试`
						: `所有 ${source} 订阅账号都在冷却中，请稍后重试`) + suffix,
				);
			}
			throw ApiError.unavailable(`没有可用的 ${source} 订阅账号`);
		}
		// 先按 priority 分层，只在最小数值的层内选择；高层账号作为故障后备。
		const priority = Math.min(...usable.map((account) => account.priority ?? 0));
		const tier = usable.filter((account) => (account.priority ?? 0) === priority);
		// 选号池按错误史严格分组，而不是把「失败过」当成一个会过期的临时标签：
		// 上游 429 说明这个账号的配额刚刚被消耗，把它和从未失败的账号放进同一个池子，
		// 加权轮询就会照权重再次选到它，生产上表现为请求在账号间来回撞同一个限流账号。
		// 所以从未失败的账号整体优先；全员都失败过时，才按失败时间从远到近挑，
		// 保证最近失败的那个一定排最后。同组内再按亲和与权重分散，避免压死单个账号。
		const neverFailed = tier.filter((account) => !this._lastFailureAt.has(this._cooldownKey(source, account.id)));
		const pool = neverFailed.length > 0 ? neverFailed : this._oldestFailureGroup(source, tier);
		if (sessionKey && this._affinityTtlMs > 0) {
			const entry = this._affinity.get(this._key(source, sessionKey));
			if (entry && entry.expiresAt > now) {
				const matched = pool.find((account) => account.id === entry.accountId);
				if (matched) {
					this._noteSelection(source, matched.id);
					return {
						account: matched,
						affinity: true,
						...(quotaFallback ? { quotaFallback: true } : {}),
						...(pendingVerification === undefined ? {} : { pendingVerification: pendingVerification }),
					};
				}
			}
		}
		// `least-recently-used` 与别名层的同名规则保持一致：选最久没被用过的账号，
		// 而不是按权重轮询；`balanced` 沿用默认的平滑加权轮询，两者当前实现相同。
		// 消耗优先级：新会话（未命中亲和）先在分档最小的账号组里选；同组内仍按
		// 权重/LRU 分摊，高组被冷却或额度挡住时自然落到下一组。
		const group = this._byConsumptionBand(source, pool)[0]!;
		const account = allocation === "least-recently-used" ? this._leastRecentlyUsed(source, group) : this._weightedPick(source, group);
		this._noteSelection(source, account.id);
		if (sessionKey && this._affinityTtlMs > 0) {
			this._remember(source, sessionKey, account.id);
		}
		return {
			account: account,
			affinity: false,
			...(quotaFallback ? { quotaFallback: true } : {}),
			...(pendingVerification === undefined ? {} : { pendingVerification: pendingVerification }),
		};
	}

	/**
	 * 取出失败时间最远的一组账号。
	 *
	 * 只有整层账号都有失败记录时才会走到这里；`?? 0` 只是防御性兜底，
	 * 正常路径不会用它把未失败的账号混进这个组。
	 * @param source - 账号来源
	 * @param accounts - 候选
	 */
	private _oldestFailureGroup(source: SubscriptionSource, accounts: readonly SubscriptionAccount[]): readonly SubscriptionAccount[] {
		let oldest = Number.POSITIVE_INFINITY;
		for (const account of accounts) {
			oldest = Math.min(oldest, this._lastFailureAt.get(this._cooldownKey(source, account.id)) ?? 0);
		}
		return accounts.filter((account) => (this._lastFailureAt.get(this._cooldownKey(source, account.id)) ?? 0) === oldest);
	}

	/**
	 * 按消耗优先级把候选分成若干组，按分档从小到大排列。
	 *
	 * 没有注入分档钩子时整池为一组，行为与之前完全一致。同一分档内不排序，
	 * 由加权轮询或 LRU 决定具体账号，保证并发分摊不被优先级破坏。
	 * @param source - 账号来源
	 * @param accounts - 候选
	 */
	private _byConsumptionBand(
		source: SubscriptionSource,
		accounts: readonly SubscriptionAccount[],
	): readonly (readonly SubscriptionAccount[])[] {
		if (this._consumptionBand === undefined) {
			return [accounts];
		}
		const bands = new Map<number, SubscriptionAccount[]>();
		for (const account of accounts) {
			const band = this._consumptionBand(source, account.id);
			const group = bands.get(band);
			if (group) {
				group.push(account);
			} else {
				bands.set(band, [account]);
			}
		}
		return [...bands.entries()].sort((left, right) => left[0] - right[0]).map((entry) => entry[1]);
	}

	/**
	 * 清除会话亲和，强制下一次重新调度。
	 * @param source - 账号来源
	 * @param sessionKey - 会话键
	 */
	forget(source: SubscriptionSource, sessionKey: string): void {
		this._affinity.delete(this._key(source, sessionKey));
	}

	/**
	 * 记录账号失败并设置冷却窗口。
	 *
	 * 这是没有语义类别的旧入口：粒度与默认退避仍按状态码，供直接调用调度器的调用方
	 * 与历史测试使用。桥接层走 `markClassifiedFailure` 传入上游分类，避免把 403 一律
	 * 当成凭据问题。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 * @param status - 上游状态码
	 * @param retryAfterMs - 上游 Retry-After 换算的毫秒数
	 * @param model - 上游模型名；缺省按账号级冷却（调用方未提供模型时无法细分）
	 * @param detail - 上游错误摘要，拼进冷却原因，供后续「都在冷却中」的 429 回显真实原因
	 */
	markFailure(
		source: SubscriptionSource,
		accountId: string,
		status: number,
		retryAfterMs?: number,
		model?: string,
		detail?: string,
	): void {
		this._markCooled(
			{ source: source, accountId: accountId, status: status, retryAfterMs: retryAfterMs, model: model, detail: detail },
			failureCooldownScope(status, undefined),
		);
	}

	/**
	 * 记录一次已经分类的失败：粒度与默认退避由语义类别决定。
	 *
	 * 凭据与额度是账号级，模型权限、限流、上游故障是模型级；429 的 30 秒、5xx 的
	 * 10 秒和 403 权限的 60 秒默认退避也在这里统一。桥接层与恢复探针都走这个入口，
	 * 保证真实请求和探针不会各有一套归属。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 * @param status - 上游状态码
	 * @param kind - 上游失败语义
	 * @param options - 本次失败的模型、Retry-After 与摘要
	 */
	markClassifiedFailure(
		source: SubscriptionSource,
		accountId: string,
		status: number,
		kind: SubscriptionFailureKind,
		options: { readonly retryAfterMs?: number; readonly model?: string; readonly detail?: string } = {},
	): void {
		this._markCooled(
			{
				source: source,
				accountId: accountId,
				status: status,
				retryAfterMs: options.retryAfterMs,
				model: options.model,
				detail: options.detail,
				kind: kind,
			},
			failureCooldownScope(status, kind),
		);
	}

	/**
	 * 记录一次只影响单个模型的失败，并设置该模型的冷却窗口。
	 *
	 * 用于调用方已明确知道只是模型级问题、但不带语义类别的场景（历史调用）。带类别
	 * 的路径走 `markClassifiedFailure`，由它决定冷却归属。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 * @param status - 上游状态码
	 * @param retryAfterMs - 上游 Retry-After 换算的毫秒数
	 * @param model - 上游模型名
	 * @param detail - 上游错误摘要，拼进冷却原因
	 */
	markModelFailure(
		source: SubscriptionSource,
		accountId: string,
		status: number,
		retryAfterMs: number | undefined,
		model: string,
		detail?: string,
	): void {
		this._markCooled(
			{ source: source, accountId: accountId, status: status, retryAfterMs: retryAfterMs, model: model, detail: detail },
			"model",
		);
	}

	/**
	 * 写冷却窗口的公共实现；粒度由调用方决定。
	 * @param failure - 一次失败的归属信息
	 * @param scope - 冷却粒度
	 */
	private _markCooled(failure: CooledFailure, scope: SubscriptionCooldownScope): void {
		const { source, accountId, status, retryAfterMs, model, detail, kind } = failure;
		this._touchFailure(source, accountId);
		const duration = Math.max(0, retryAfterMs ?? defaultCooldownMs(status, kind));
		if (duration <= 0) {
			return;
		}
		const until = Date.now() + Math.min(duration, 15 * 60 * 1000);
		const reason = detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
		if (scope === "account" || model === undefined) {
			this._extendCooldown(this._cooldownKey(source, accountId), { until: until, reason: reason, status: status, kind: kind });
			return;
		}
		this._extendCooldown(this._modelCooldownKey(source, accountId, model), {
			until: until,
			reason: reason,
			status: status,
			model: model,
			kind: kind,
		});
	}

	/**
	 * 并发请求可能先报额度耗尽、再报短限流，短窗口不能提前解除长冷却。
	 * @param key - 账号或账号与模型的组合
	 * @param next - 新失败的冷却结论
	 */
	private _extendCooldown(key: string, next: SubscriptionAccountCooldown): void {
		if ((this._cooldown.get(key)?.until ?? 0) < next.until) {
			this._cooldown.set(key, next);
		}
	}

	/**
	 * 记录一次账号失败时间；不计冷却，只影响选号顺序。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 */
	private _touchFailure(source: SubscriptionSource, accountId: string): void {
		this._lastFailureAt.set(this._cooldownKey(source, accountId), Date.now());
		this._onStateChange?.(source, accountId);
	}

	/**
	 * 记录账号额度耗尽并设置较长冷却。
	 *
	 * 额度耗尽的恢复单位是额度窗口（小时/天级），不是 Retry-After，所以冷却比普通错误长；
	 * 目的不是精确等待恢复，而是让后续请求先改投还有额度的账号，避免同一会话被亲和
	 * 固定在一个空账号上反复失败。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 * @param reason - 展示用原因
	 * @param cooldownMs - 冷却毫秒数；缺省 30 分钟
	 */
	markExhausted(source: SubscriptionSource, accountId: string, reason: string, cooldownMs = 30 * 60 * 1000): void {
		this._touchFailure(source, accountId);
		// 上限放到 24 小时：周额度可能几天后才重置，60 分钟的硬上限会让同一个空账号
		// 每小时被重新试一次；精确的重置时间由额度闸门（QuotaAvailability）负责。
		const duration = Math.min(Math.max(cooldownMs, 60 * 1000), MAX_EXHAUSTED_COOLDOWN_MS);
		this._extendCooldown(this._cooldownKey(source, accountId), {
			until: Date.now() + duration,
			reason: reason,
			kind: "quota",
		});
	}

	/**
	 * 记录账号成功并清除冷却。
	 *
	 * 同时清账号级与该模型的模型级条目：能成功返回说明凭证有效，也说明这个模型
	 * 在该账号上已经恢复，没有理由继续拦着后续请求。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 * @param model - 本次成功的上游模型名
	 */
	markSuccess(source: SubscriptionSource, accountId: string, model?: string): void {
		this._cooldown.delete(this._cooldownKey(source, accountId));
		if (model) {
			this._cooldown.delete(this._modelCooldownKey(source, accountId, model));
		}
	}

	/**
	 * 当前请求同时受账号级和当前模型级冷却约束，按较晚到期的一项判断。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 * @param model - 上游模型名
	 */
	private _effectiveCooldown(source: SubscriptionSource, accountId: string, model?: string): SubscriptionAccountCooldown | undefined {
		const account = this._cooldown.get(this._cooldownKey(source, accountId));
		const specific = model ? this._cooldown.get(this._modelCooldownKey(source, accountId, model)) : undefined;
		return specific && (!account || specific.until > account.until) ? specific : account;
	}

	/**
	 * 请求或探测期间可能出现新的失败。发出前保存两级冷却的引用，防止迟到的成功清除新冷却。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 * @param model - 正在验证的模型
	 */
	captureCooldown(source: SubscriptionSource, accountId: string, model: string): () => boolean {
		const key = this._cooldownKey(source, accountId);
		const modelKey = this._modelCooldownKey(source, accountId, model);
		const account = this._cooldown.get(key);
		const specific = this._cooldown.get(modelKey);
		return () => this._cooldown.get(key) === account && this._cooldown.get(modelKey) === specific;
	}

	/**
	 * 构造失败不代表账号恢复，也不应伪造一次账号失败。保留待验证状态，稍后再探测。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 * @param model - 正在验证的模型
	 */
	deferRecoveryProbe(source: SubscriptionSource, accountId: string, model: string): void {
		const cooldown = this._effectiveCooldown(source, accountId, model);
		if (cooldown) {
			this._retryProbeAt.set(cooldown, Date.now() + DEFAULT_RECOVERY_PROBATION_MS);
		}
	}

	/**
	 * 读取账号当前的冷却状态。
	 *
	 * 账号级冷却与各模型级冷却都算「这个账号此刻不可用」，取最晚结束的一条；界面只需要
	 * 一个「什么时候能再用」的答案，模型级细节放在 `model` 里供提示语使用。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 * @param now - 当前时间
	 */
	cooldown(source: SubscriptionSource, accountId: string, now = Date.now()): SubscriptionAccountCooldown | undefined {
		const prefix = this._cooldownKey(source, accountId);
		let found: SubscriptionAccountCooldown | undefined;
		for (const [key, entry] of this._cooldown) {
			// 账号 ID 是十六进制摘要，短 ID 会是长 ID 的前缀；只认「完全相同」或「后面还有模型分隔符」。
			if (key !== prefix && !key.startsWith(prefix + "\0")) {
				continue;
			}
			if (entry.until <= now) {
				continue;
			}
			if (found === undefined || entry.until > found.until) {
				found = entry;
			}
		}
		return found;
	}

	/** 清空全部调度状态（账号增删后由管理面调用）。 */
	reset(): void {
		this._affinity.clear();
		this._weighted.clear();
		this._cooldown.clear();
		this._lastFailureAt.clear();
		this._lastSelectedAt.clear();
	}

	/**
	 * 用落盘状态恢复最近失败时间。
	 * @param states - 落盘状态
	 */
	hydrateState(states: readonly SubscriptionAccountSchedulerState[]): void {
		for (const state of states) {
			if (state.lastFailureAt === undefined || state.lastFailureAt <= 0) {
				continue;
			}
			this._lastFailureAt.set(this._cooldownKey(state.source, state.accountId), state.lastFailureAt);
		}
	}

	/**
	 * 读取账号最近失败时间。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 */
	lastFailureAt(source: SubscriptionSource, accountId: string): number | undefined {
		return this._lastFailureAt.get(this._cooldownKey(source, accountId));
	}

	private _key(source: SubscriptionSource, sessionKey: string): string {
		return `${source}\0${sessionKey}`;
	}

	private _cooldownKey(source: SubscriptionSource, accountId: string): string {
		return `${source}\0${accountId}`;
	}

	/**
	 * 模型级冷却键：同一账号下不同模型互不影响。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 * @param model - 上游模型名
	 */
	private _modelCooldownKey(source: SubscriptionSource, accountId: string, model: string): string {
		return `${source}\0${accountId}\0${model}`;
	}

	/**
	 * 记录一次真实选号，供 `least-recently-used` 判断谁最久没有被用过。
	 * @param source - 来源
	 * @param accountId - 账号 ID
	 */
	private _noteSelection(source: SubscriptionSource, accountId: string): void {
		this._selectionSequence += 1;
		this._lastSelectedAt.set(this._cooldownKey(source, accountId), this._selectionSequence);
	}

	/**
	 * 取最久没有被选中的账号；从未使用过的排在已使用的前面。
	 * @param source - 来源
	 * @param accounts - 候选（已按优先级、冷却与错误史分组筛过）
	 */
	private _leastRecentlyUsed(source: SubscriptionSource, accounts: readonly SubscriptionAccount[]): SubscriptionAccount {
		let selected = accounts[0]!;
		let oldest = Number.POSITIVE_INFINITY;
		for (const account of accounts) {
			const used = this._lastSelectedAt.get(this._cooldownKey(source, account.id)) ?? 0;
			if (used < oldest) {
				oldest = used;
				selected = account;
			}
		}
		return selected;
	}

	private _remember(source: SubscriptionSource, sessionKey: string, accountId: string): void {
		if (this._affinity.size >= this._maxAffinityEntries) {
			const oldest = this._affinity.keys().next().value;
			if (oldest !== undefined) {
				this._affinity.delete(oldest);
			}
		}
		this._affinity.set(this._key(source, sessionKey), { accountId: accountId, expiresAt: Date.now() + this._affinityTtlMs });
	}

	/**
	 * 平滑加权轮询：每次给每个候选增加 weight，选当前权重最大者并减去总权重。
	 * @param source - 来源
	 * @param accounts - 候选
	 */
	private _weightedPick(source: SubscriptionSource, accounts: readonly SubscriptionAccount[]): SubscriptionAccount {
		let state = this._weighted.get(source);
		if (!state) {
			state = { current: new Map<string, number>() };
			this._weighted.set(source, state);
		}
		const total = accounts.reduce((sum, account) => sum + account.weight, 0);
		let selected = accounts[0]!;
		let selectedWeight = Number.NEGATIVE_INFINITY;
		for (const account of accounts) {
			const weight = account.weight;
			const next = (state.current.get(account.id) ?? 0) + weight;
			state.current.set(account.id, next);
			if (next > selectedWeight) {
				selected = account;
				selectedWeight = next;
			}
		}
		state.current.set(selected.id, selectedWeight - total);
		return selected;
	}
}
