/**
 * 订阅账号调度。
 *
 * 默认行为对齐旧运行时的 `session-affinity: true` + 轮询 + 关闭冷却：
 * 同一会话优先复用上次账号，否则按权重平滑轮询。凭据过期不在这里过滤，
 * 由鉴权层在发送前刷新；只有显式禁用/归档的账号不参与调度。
 */

import { ApiError } from "../../core/api/ApiError";
import type { ModelGroupAliasAllocation } from "../../shared/ModelGroupAlias";
import { DEFAULT_RECOVERY_PROBE_FAIL_OPEN_LIMIT } from "../../shared/RecoveryProbe";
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
	 * 调用方在真实请求选定账号之后，为这些账号各发一个后台探针；探针的结论决定它们是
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

/**
 * 一个账号在一轮冷却到期后的待验证状态。
 *
 * 之所以要单独记，而不用「冷却是否到期」直接推导：判定待验证的时刻在冷却到期之后，
 * 每来一个请求都会重新看到「已到期」，如果只看冷却就会反复登记同一轮验证，真实请求
 * 也永远进不了轮转。`settled` 表示这轮已经放行且不再探测（探针构造不出来、或者整个
 * 模型只剩它），要等下一次真实失败写下新冷却才会重新开启。
 */
interface ProbationState {
	/** 等待后台探针结果；这段时间账号不参与真实选号。 */
	awaiting: boolean;
	/** 这轮冷却已经放行、不再发探针。 */
	settled: boolean;
	/** 连续探针构造失败次数；构造成功即清零，见 failOpenRecoveryProbe 的说明。 */
	constructFailures: number;
}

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
	/** 冷却到期后的待验证状态；只在进程内，重启后随冷却一起从零观察。 */
	private readonly _probation = new Map<string, ProbationState>();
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
		const now = Date.now();
		// 账号级冷却（凭证失效、额度耗尽）与模型级冷却（该模型被上游限流/5xx）取较大者：
		// 前者说明整个账号不可用，后者只说明这个模型暂时不可用。
		const coolingUntil = (accountId: string): number =>
			Math.max(
				this._cooldown.get(this._cooldownKey(source, accountId))?.until ?? 0,
				model ? (this._cooldown.get(this._modelCooldownKey(source, accountId, model))?.until ?? 0) : 0,
			);
		const available = candidates.filter(
			(account) => !account.disabled && account.weight > 0 && !exclude?.has(account.id) && coolingUntil(account.id) <= now,
		);
		// 冷却已经到期的账号先登记为待验证：它们不能再让下一个真实请求去试错。登记放在选号里
		// 而不是冷却写入时，是因为只有选号这一刻能确定冷却确实过去了，也不必额外起定时器。
		const awaiting = new Set<string>();
		for (const account of available) {
			const until = coolingUntil(account.id);
			if (until <= 0 || until > now) {
				continue;
			}
			this._enterProbation(source, account.id);
			if (this._isAwaitingProbe(source, account.id)) {
				awaiting.add(account.id);
			}
		}
		// 待验证账号不参与选号；但排除后一个都不剩时（例如这个模型只挂着一个账号）必须
		// 放回候选，否则会把整个模型判死。这种 fail-open 场景不发探针，等下一次真实失败再触发。
		const probation = available.filter((account) => awaiting.has(account.id));
		const stable = probation.length === 0 ? available : available.filter((account) => !awaiting.has(account.id));
		// 额度闸门：额度已经确定用尽的账号直接不参与；但如果它把所有人都挡住了，说明这份
		// 额度视图很可能已经过期或不准确（额度接口抖动、多窗口口径不同），此时宁可试一次
		// 也不要把整个模型判死，由调用方记录告警并触发一次额度刷新。
		const blocked = this._blocking?.(source, now);
		const base = stable.length > 0 ? stable : probation;
		const open = blocked === undefined || blocked.size === 0 ? base : base.filter((account) => !blocked.has(account.id));
		const quotaFallback = open.length === 0 && base.length > 0;
		const usable = quotaFallback ? base : open;
		const pendingVerification = stable.length > 0 && probation.length > 0 ? probation.map((account) => account.id) : undefined;
		if (usable.length === 0) {
			const cooling = candidates.filter((account) => coolingUntil(account.id) > now);
			if (cooling.length > 0) {
				// 冷却原因（含上游状态码与错误摘要）一并回显：否则调用方只看到「稍后重试」，
				// 无法知道是限流、超时还是凭证失效。
				const reasons = [
					...new Set(
						cooling
							.map(
								(candidate) =>
									this._cooldown.get(this._cooldownKey(source, candidate.id))?.reason ??
									(model ? this._cooldown.get(this._modelCooldownKey(source, candidate.id, model))?.reason : undefined),
							)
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
		// 新冷却开始，上一轮的待验证结论作废：等这轮冷却到期后重新看探针结果，
		// 否则一个刚被上游再次拒绝的账号会被旧的 settled 状态直接放回轮转。
		this._releaseProbation(source, accountId);
		const duration = Math.max(0, retryAfterMs ?? defaultCooldownMs(status, kind));
		if (duration <= 0) {
			return;
		}
		const until = Date.now() + Math.min(duration, 15 * 60 * 1000);
		const reason = detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
		if (scope === "account" || model === undefined) {
			this._cooldown.set(this._cooldownKey(source, accountId), { until: until, reason: reason, status: status, kind: kind });
			return;
		}
		this._cooldown.set(this._modelCooldownKey(source, accountId, model), {
			until: until,
			reason: reason,
			status: status,
			model: model,
			kind: kind,
		});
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
		this._releaseProbation(source, accountId);
		// 上限放到 24 小时：周额度可能几天后才重置，60 分钟的硬上限会让同一个空账号
		// 每小时被重新试一次；精确的重置时间由额度闸门（QuotaAvailability）负责。
		const duration = Math.min(Math.max(cooldownMs, 60 * 1000), MAX_EXHAUSTED_COOLDOWN_MS);
		this._cooldown.set(this._cooldownKey(source, accountId), {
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
		// 一次真实成功（含探针通过）说明这个账号确实恢复了，连同构造失败计数一起清掉：
		// 下一次再出问题时应当重新获得完整的探针机会。
		this._probation.delete(this._cooldownKey(source, accountId));
	}

	/**
	 * 判断账号是否还在等待探针结论。
	 *
	 * 选号结果已经带出待验证账号，但管理面和测试需要单独查询某个账号此刻是否被挡住；
	 * 只读，不推进状态。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 */
	awaitingRecoveryProbe(source: SubscriptionSource, accountId: string): boolean {
		return this._isAwaitingProbe(source, accountId);
	}

	/**
	 * 探针已经成功构造并发往上游，连续构造失败计数归零。
	 *
	 * 能走到发送这一步就说明请求形状、协议与模型映射都是对的；后面无论上游返回 2xx 还是
	 * 5xx，都不该再算「构造失败」。计数只用来限制那些注定构造不出来的账号反复消耗探针名额。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 */
	resetRecoveryProbeFailures(source: SubscriptionSource, accountId: string): void {
		const key = this._cooldownKey(source, accountId);
		const state = this._probation.get(key);
		if (state === undefined || state.constructFailures === 0) {
			return;
		}
		this._probation.set(key, { awaiting: state.awaiting, settled: state.settled, constructFailures: 0 });
	}

	/**
	 * 探针构造失败时按「未验证」放行账号。
	 *
	 * 构造失败（本地异常、协议不支持、model 找不到）说明的是探针自己有问题，不是账号不健康，
	 * 所以这里不碰冷却、不碰最近失败时间，只结束这一轮待验证并累计连续失败次数。次数用尽后
	 * 账号在后续冷却到期时直接放行，不再探测，避免为一个永远构造不出探针的账号反复做无用功。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 * @returns 累计后的连续构造失败次数
	 */
	failOpenRecoveryProbe(source: SubscriptionSource, accountId: string): number {
		const key = this._cooldownKey(source, accountId);
		const failures = (this._probation.get(key)?.constructFailures ?? 0) + 1;
		this._probation.set(key, { awaiting: false, settled: true, constructFailures: failures });
		return failures;
	}

	/**
	 * 把一个刚冷却到期的账号登记为待验证。
	 *
	 * 只登记，不改冷却：冷却条目本身保留到下一次 markSuccess/markFailure 覆盖，这样
	 * `cooldown()` 与账号卡片在待验证期间仍然能看到「刚刚到期」的原因，排查时能对上。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 */
	private _enterProbation(source: SubscriptionSource, accountId: string): void {
		const key = this._cooldownKey(source, accountId);
		const state = this._probation.get(key);
		if (state?.awaiting === true || state?.settled === true) {
			return;
		}
		const failures = state?.constructFailures ?? 0;
		// 连续构造失败已经用满放行预算：这轮直接放行，不再拦截请求，也不再发注定失败的探针。
		const exhausted = failures >= DEFAULT_RECOVERY_PROBE_FAIL_OPEN_LIMIT;
		this._probation.set(key, { awaiting: !exhausted, settled: exhausted, constructFailures: failures });
	}

	/**
	 * 结束一轮待验证但保留构造失败计数。
	 *
	 * 新的失败写下新冷却之后，这一轮的 awaits/settled 都不能复用；但构造失败次数要留下来，
	 * 否则一个「每次都构造失败」的账号会在每次冷却到期后重新拿到满额探针，问题永远暴露不出来。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 */
	private _releaseProbation(source: SubscriptionSource, accountId: string): void {
		const key = this._cooldownKey(source, accountId);
		const state = this._probation.get(key);
		if (state === undefined) {
			return;
		}
		if (state.constructFailures === 0) {
			this._probation.delete(key);
			return;
		}
		this._probation.set(key, { awaiting: false, settled: false, constructFailures: state.constructFailures });
	}

	/**
	 * 读取账号当前是否在待验证。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 */
	private _isAwaitingProbe(source: SubscriptionSource, accountId: string): boolean {
		return this._probation.get(this._cooldownKey(source, accountId))?.awaiting === true;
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
		this._probation.clear();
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
