/**
 * 原生订阅运行时管理器。
 *
 * 保留 Dashboard 与旧管理 API 需要的账号、额度、目录、日志、OAuth 会话语义，
 * 但不再启动 Go 子进程、不维护 CPA 配置、不暴露插件管理面。
 */

import { ApiError } from "../../core/api/ApiError";
import { logger } from "../../core/utils/logger";
import type { ConfigRepository } from "../../repositories/ConfigRepository";
import {
	SUBSCRIPTION_PROVIDERS,
	isSubscriptionProvider,
	type SubscriptionProvider as SubscriptionProviderId,
} from "../../types/providerName";
import { SubscriptionAccountKeys, type KeySubscription, type SavedSubscriptionKey } from "../SubscriptionAccountKeys";
import { normalizeAccountDisplayName, normalizeAccountEmail } from "../accountEmail";
import { LEGACY_ACCOUNT_IMPORT_STATE_PARAM, SubscriptionAccountStore, defaultSubscriptionAuthDir } from "./accountStore";
import { codexExpiryMs } from "./auth/codexOAuth";
import { disableInvalidAccount, isTerminalRefreshFailure } from "./auth/refreshFailure";
import { SubscriptionAccountScheduler } from "./scheduler";
import { SubscriptionBridge, type SubscriptionProviderLookup } from "./bridge";
import { setSubscriptionRequestHandler } from "../../router/SubscriptionDispatch";
import type {
	SubscriptionAccount,
	SubscriptionCatalogModel,
	SubscriptionLoginSession,
	SubscriptionProviderAdapter,
	SubscriptionSource,
} from "./types";
import { catalogForSource } from "./catalog/catalog";
import { QuotaAvailability } from "./quota/QuotaAvailability";
import { ConsumptionPriorityRegistry } from "./quota/consumptionPriority";
import type { StoredAccountState, SubscriptionAccountStatePersistence } from "./quota/accountStatePersistence";
import { bridgeSnapshotOf, isQuotaCredentialRejection, quotaForAccount } from "./quota/quota";
import type { SubscriptionQuotaSnapshotPersistence } from "./quota/quotaSnapshotPersistence";
import {
	commandCodeAccountFilename,
	extractManagedCommandCodeAccounts,
	importLegacyManagedConfig,
	parseUserConfig,
	projectCommandCodeAccounts,
	projectSavedKeyAccounts,
	savedKeyAccountFilename,
	serializeUserConfig,
	setManagedCommandCodeAccounts,
	SUBSCRIPTION_SETTINGS_PARAM,
	type ManagedCommandCodeAccount,
} from "./managedAccounts";
import type {
	CliProxyAccountHealth,
	CliProxyAccountQuota,
	CliProxyAccountSummary,
	CliProxyOAuthProvider,
	CliProxyOAuthSession,
	CliProxyRuntimeStatus,
	CliProxyStoredSettings,
} from "../../cliproxy/CliProxyTypes";
import type { SubscriptionBillingState } from "../../types/subscriptionSource";

/** 运行时构造依赖。 */
export interface SubscriptionRuntimeOptions {
	/** 账号仓库；缺省按 auth 目录创建。 */
	readonly accounts?: SubscriptionAccountStore;
	/** Provider 适配器集合。 */
	readonly providers: SubscriptionProviderLookup;
	/** 覆盖 auth 目录。 */
	readonly authDir?: string;
	/** 会话亲和有效期。 */
	readonly affinityTtlMs?: number;
	/** 调度状态持久化；提供后重启不再用失败请求重新探路。 */
	readonly schedulerState?: SubscriptionAccountStatePersistence;
	/** 额度快照持久化；提供后额度接口读取即返回存量快照，新鲜度交给周期刷新。 */
	readonly quotaSnapshot?: SubscriptionQuotaSnapshotPersistence;
}

/** 日志环形缓冲条目。 */
interface RuntimeLog {
	readonly id: number;
	readonly timestamp: string;
	readonly stream: "stdout" | "stderr" | "system" | "oauth";
	readonly message: string;
}

/** OAuth 会话包装。 */
interface OAuthEntry {
	readonly provider: CliProxyOAuthProvider;
	readonly source: SubscriptionSource;
	readonly startedAt: string;
	session: SubscriptionLoginSession;
	finishedAt: string | null;
}

/** 日志最大条数。 */
const MAX_LOGS = 2_000;
/** 后台刷新间隔。 */
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
/** 额度快照刷新间隔：额度耗尽是小时/天级事实，分钟级刷新足够，不必跟着请求走。 */
const QUOTA_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
/** 调度状态落盘延迟：把同一批失败合并成一次写入。 */
const STATE_FLUSH_DELAY_MS = 1_000;
/** 供应商确认订阅已结束时的账号状态文案（与 disabled 一起展示）。 */
const SUBSCRIPTION_CANCELED_STATUS = "disabled (subscription canceled)";

/**
 * 原生订阅运行时。
 */
export class SubscriptionRuntimeManager {
	private readonly _repository: ConfigRepository;
	private readonly _accounts: SubscriptionAccountStore;
	private readonly _scheduler: SubscriptionAccountScheduler;
	private readonly _providers: SubscriptionProviderLookup;
	private readonly _bridge: SubscriptionBridge;
	private readonly _accountKeys: SubscriptionAccountKeys;
	private readonly _oauth = new Map<string, OAuthEntry>();
	private readonly _logs: RuntimeLog[] = [];
	private readonly _refreshing = new Set<string>();
	private _refreshingQuota = false;
	private _settings: CliProxyStoredSettings = { enabled: true, config_yaml: "" };
	private _settingsLoaded = false;
	private _startedAt: string | null = null;
	private _refreshTimer: ReturnType<typeof setInterval> | undefined;
	private readonly _lastBackgroundRefresh = new Map<string, number>();
	private _logId = 0;
	private _lastError: string | null = null;
	private _activeRequestProbe: (() => number) | undefined;
	private _operation: string | null = null;
	/** 额度闸门：额度确定用尽的账号在被选中前就跳过。 */
	private readonly _quota = new QuotaAvailability();
	/** 消耗优先级：由额度快照派生，新会话选号时优先落在分档更高的账号上。 */
	private readonly _consumption = new ConsumptionPriorityRegistry();
	private readonly _schedulerState: SubscriptionAccountStatePersistence | undefined;
	private readonly _quotaSnapshot: SubscriptionQuotaSnapshotPersistence | undefined;
	/** 待落盘的账号（`provider\0accountId`）；同一批失败合并成一次写入。 */
	private readonly _dirtyStates = new Set<string>();
	private _flushTimer: ReturnType<typeof setTimeout> | undefined;
	private _quotaTimer: ReturnType<typeof setInterval> | undefined;

	constructor(repository: ConfigRepository, masterKey: string | undefined, options: SubscriptionRuntimeOptions) {
		this._repository = repository;
		this._accounts = options.accounts ?? new SubscriptionAccountStore({ authDir: options.authDir ?? defaultSubscriptionAuthDir() });
		this._schedulerState = options.schedulerState;
		this._quotaSnapshot = options.quotaSnapshot;
		this._scheduler = new SubscriptionAccountScheduler({
			affinityTtlMs: options.affinityTtlMs,
			loadAccounts: (source) => this._accounts.list(source),
			blocking: (source, now) => this._quota.blocked(source, now),
			consumptionBand: (source, accountId) => this._consumption.band(source, accountId),
			onStateChange: (source, accountId) => this._markStateDirty(source, accountId),
		});
		this._providers = options.providers;
		this._bridge = new SubscriptionBridge({
			accounts: this._accounts,
			scheduler: this._scheduler,
			providers: this._providers,
			quota: this._quota,
			onStateChange: (source, accountId) => this._markStateDirty(source, accountId),
			isEnabled: () => this._settings.enabled,
		});
		this._accountKeys = new SubscriptionAccountKeys(repository, masterKey);
		// 执行处理器必须在监听前就可用；设置与账号投影可以稍后在 warmUp 中完成。
		setSubscriptionRequestHandler((request, options) => this._bridge.execute(request, options));
	}

	/** 账号仓库（管理面直接使用）。 */
	get accounts(): SubscriptionAccountStore {
		return this._accounts;
	}

	/** 当前设置。 */
	get settings(): CliProxyStoredSettings {
		return this._settings;
	}

	/** 用户 YAML 配置对象。 */
	get userConfig(): Record<string, unknown> {
		try {
			return parseUserConfig(this._settings.config_yaml);
		} catch {
			return {};
		}
	}

	/** 执行桥。 */
	get bridge(): SubscriptionBridge {
		return this._bridge;
	}

	/**
	 * 注册在途请求探针。
	 * @param probe - 返回在途请求数
	 */
	setActiveRequestProbe(probe: () => number): void {
		this._activeRequestProbe = probe;
	}

	/**
	 * 初始化：加载设置、投影托管账号、注册执行处理器并启动后台刷新。
	 */
	async initialize(): Promise<void> {
		const importState = await this._repository.getParam(LEGACY_ACCOUNT_IMPORT_STATE_PARAM);
		if (importState?.["completed"] !== true) {
			const imported = await this._accounts.importLegacyFiles();
			if (imported.imported > 0 || imported.trashed > 0) {
				this.appendSystemLog(
					`已从旧 auth 目录导入 ${imported.imported} 个账号、${imported.trashed} 个回收站账号（跳过 ${imported.skipped} 个已存在或无法解析的文件）`,
				);
			}
			await this._repository.upsertParam(LEGACY_ACCOUNT_IMPORT_STATE_PARAM, {
				completed: true,
				completed_at: new Date().toISOString(),
			});
		}
		await this._loadSettings();
		await this._projectManagedAccounts();
		await this._restoreSchedulerState();
		this._startedAt = new Date().toISOString();
		this.appendSystemLog("原生订阅运行时已启动");
		this._refreshTimer = setInterval(() => {
			void this._refreshExpiringAccounts();
		}, REFRESH_INTERVAL_MS);
		this._refreshTimer.unref();
		this._quotaTimer = setInterval(() => {
			void this._refreshQuotaSnapshots();
		}, QUOTA_REFRESH_INTERVAL_MS);
		this._quotaTimer.unref();
		void this._refreshExpiringAccounts();
		// 额度快照启动时先拉一遍：重启后不必用真实请求重新发现「哪些账号这周没额度」。
		void this._refreshQuotaSnapshots();
		this._warmUpProviders();
	}

	/**
	 * 让各适配器预热只影响请求身份、不影响功能的外部状态。
	 *
	 * 结果不阻塞启动：预热失败只意味着这一轮继续用回退值，请求照常能走。
	 */
	private _warmUpProviders(): void {
		for (const adapter of this._providers.list()) {
			if (adapter.warmUp === undefined) {
				continue;
			}
			void adapter.warmUp().catch((error: unknown) => {
				logger.warn("订阅 Provider 预热失败", {
					source: adapter.source,
					error: error instanceof Error ? error.message : String(error),
				});
			});
		}
	}

	/**
	 * 关闭：注销处理器与定时器。
	 */
	shutdown(): void {
		if (this._refreshTimer !== undefined) {
			clearInterval(this._refreshTimer);
			this._refreshTimer = undefined;
		}
		if (this._quotaTimer !== undefined) {
			clearInterval(this._quotaTimer);
			this._quotaTimer = undefined;
		}
		if (this._flushTimer !== undefined) {
			clearTimeout(this._flushTimer);
			this._flushTimer = undefined;
		}
		setSubscriptionRequestHandler(undefined);
		this.appendSystemLog("原生订阅运行时已停止");
	}

	/**
	 * 运行时状态。
	 */
	status(): CliProxyRuntimeStatus {
		const active = this._activeRequestProbe?.() ?? 0;
		return {
			available: true,
			engine: "subscriptions",
			enabled: this._settings.enabled,
			state: this._settings.enabled ? "running" : "stopped",
			version: "native",
			installed_versions: [],
			pid: process.pid,
			started_at: this._startedAt,
			uptime_seconds: this._startedAt === null ? null : Math.max(0, Math.floor((Date.now() - Date.parse(this._startedAt)) / 1000)),
			restart_count: 0,
			last_exit_code: null,
			last_error: this._lastError,
			config_hash: null,
			health: this._settings.enabled ? "healthy" : "unknown",
			draining: false,
			in_flight_requests: active,
			operation: this._operation,
		};
	}

	/**
	 * 更新启用状态与用户 YAML；不再投影 CPA 配置。
	 * @param settings - 新设置
	 */
	async saveSettings(settings: CliProxyStoredSettings): Promise<CliProxyRuntimeStatus> {
		const next: CliProxyStoredSettings = {
			enabled: settings.enabled !== false,
			config_yaml: settings.config_yaml ?? "",
		};
		// 校验 YAML，避免把损坏的配置持久化。
		parseUserConfig(next.config_yaml);
		await this._repository.upsertParam(SUBSCRIPTION_SETTINGS_PARAM, next);
		this._settings = next;
		this._settingsLoaded = true;
		await this._projectManagedAccounts();
		this.appendSystemLog(`订阅运行时已${next.enabled ? "启用" : "停用"}`);
		return this.status();
	}

	/**
	 * 只切换启用状态。
	 * @param enabled - 是否启用
	 */
	async setEnabled(enabled: boolean): Promise<CliProxyRuntimeStatus> {
		return this.saveSettings({ enabled: enabled, config_yaml: this._settings.config_yaml });
	}

	/**
	 * 列出账号（含回收站）。
	 * @param options - 过滤
	 */
	async listAccounts(options: { includeTrashed?: boolean } = {}): Promise<CliProxyAccountSummary[]> {
		const active = await this._accounts.list();
		const result: CliProxyAccountSummary[] = [];
		for (const account of active) {
			result.push(await this._summary(account));
		}
		if (options.includeTrashed) {
			for (const account of await this._accounts.listTrashed()) {
				result.push(await this._summary(account, true));
			}
		}
		return result.sort((left, right) => left.key.localeCompare(right.key));
	}

	/**
	 * 更新订阅账号。
	 *
	 * 所有字段先校验再落盘，避免一次请求里的非法字段让其他字段只写了一半。API key
	 * 属于各来源的配置事实源：OpenCode Go / OpenKodo 在加密保存的密钥记录里，托管的
	 * CommandCode 账号在 config_yaml 里，只有找不到来源记录的历史账号才直接写账号正文。
	 * CommandCode 的账号 ID 由 API key 派生，换 key 会生成新账号并把旧行移入回收站，
	 * 因此其它管理字段要在换号之后应用到新账号上。
	 * @param ref - 账号 ID 或账号键
	 * @param patch - 变更
	 */
	async updateAccount(
		ref: string,
		patch: {
			disabled?: boolean;
			weight?: number | null;
			priority?: number | null;
			email?: string | null;
			displayName?: string | null;
			apiKey?: string;
		},
	): Promise<void> {
		let account = await this._accountByRef(ref);
		// 先校验所有字段再落盘：非法字段不能让同一次请求里的其他字段只写了一半。
		const email = patch.email === undefined ? undefined : normalizeAccountEmail(patch.email);
		const displayName = patch.displayName === undefined ? undefined : normalizeAccountDisplayName(patch.displayName);
		if (
			patch.weight !== undefined &&
			patch.weight !== null &&
			(!Number.isFinite(patch.weight) || patch.weight < 0 || patch.weight > 1_000_000)
		) {
			throw ApiError.badRequest("订阅账号权重必须在 0-1000000 之间");
		}
		if (
			patch.priority !== undefined &&
			patch.priority !== null &&
			(!Number.isInteger(patch.priority) || patch.priority < -1_000_000 || patch.priority > 1_000_000)
		) {
			throw ApiError.badRequest("订阅账号优先级必须是 -1000000 到 1000000 之间的整数");
		}
		const apiKey = patch.apiKey === undefined ? undefined : normalizeSubscriptionApiKey(patch.apiKey);
		if (apiKey !== undefined && !KEYED_ACCOUNT_SOURCES.has(account.source)) {
			throw ApiError.badRequest("OAuth 订阅账号的凭据需通过重新登录更新");
		}
		if (apiKey !== undefined) {
			account = await this._rotateSubscriptionKey(account, apiKey);
		}
		if (displayName !== undefined) {
			await this._accounts.setDisplayName(account.id, displayName);
		}
		if (patch.disabled !== undefined) {
			await this._accounts.setDisabled(account.id, patch.disabled);
			if (!patch.disabled) {
				await this._accounts.patchRaw(account.id, {
					status: null,
					last_error: null,
					refresh_failures: null,
				});
			}
		}
		if (patch.weight !== undefined) {
			await this._accounts.setWeight(account.id, patch.weight);
		}
		if (patch.priority !== undefined) {
			await this._accounts.patchRaw(account.id, { priority: patch.priority });
		}
		if (email !== undefined) {
			await this._accounts.setEmail(account.id, email);
		}
		this._scheduler.reset();
		this.appendSystemLog(`订阅账号 ${account.key} 已更新`);
	}

	/**
	 * 轮换 API key 型账号的凭据。
	 *
	 * 返回值可能是换号后的新账号（CommandCode 的账号 ID 由 key 派生）。调用方随后把
	 * 其它管理字段写到返回的账号上，不能继续用旧快照。
	 * @param account - 轮换前的账号
	 * @param apiKey - 已校验的新 key
	 */
	private async _rotateSubscriptionKey(account: SubscriptionAccount, apiKey: string): Promise<SubscriptionAccount> {
		if (await this._accounts.hasApiKey(account.source, apiKey, account.key)) {
			throw ApiError.conflict("该订阅账号已存在");
		}
		await this._accountKeys.load();
		const saved = this._accountKeys
			.list()
			.find((entry) => entry.provider === account.source && savedKeyAccountFilename(entry.provider, entry.id) === account.key);
		if (saved) {
			await this.saveSubscriptionKey(account.source as KeySubscription, saved.id, saved.label, apiKey);
			const updated = await this._accounts.findById(account.id);
			if (!updated) {
				throw ApiError.notFound("订阅账号不存在");
			}
			return updated;
		}
		if (account.source === "commandcode") {
			const entries = commandCodeEntries(this.userConfig);
			const index = entries.findIndex(
				(entry) => typeof entry["api-key"] === "string" && commandCodeAccountFilename(entry["api-key"] as string) === account.key,
			);
			if (index >= 0) {
				const metadata = accountMetadataForKeyRotation(account);
				await this.updateCommandCodeAccount(index, { apiKey: apiKey });
				const next = await this._accounts.findByKey(commandCodeAccountFilename(apiKey), "commandcode");
				if (!next) {
					throw ApiError.unavailable("CommandCode 账号更新后未找到新账号");
				}
				await this._accounts.patchRaw(next.id, metadata);
				return (await this._accounts.findById(next.id)) ?? next;
			}
		}
		await this._accounts.patchRaw(account.id, { api_key: apiKey });
		return (await this._accounts.findById(account.id)) ?? account;
	}

	/**
	 * 移入回收站。
	 * @param ref - 账号 ID 或账号键
	 */
	async trashAccount(ref: string): Promise<void> {
		const account = await this._accountByRef(ref);
		await this._accounts.archive(account.id);
		this._scheduler.reset();
		this.appendSystemLog(`订阅账号 ${account.key} 已移入回收站`);
	}

	/**
	 * 从回收站恢复。
	 * @param ref - 账号 ID 或账号键
	 */
	async restoreAccount(ref: string): Promise<void> {
		const account = await this._accountByRef(ref, true);
		await this._accounts.restore(account.id);
		this._scheduler.reset();
		this.appendSystemLog(`订阅账号 ${account.key} 已恢复`);
	}

	/**
	 * 彻底删除回收站里的账号。
	 *
	 * 账号行删除后不可恢复，所以要求先进入回收站；同时移除它在配置里的来源（托管的
	 * CommandCode 条目或已保存的 OpenCode key），否则下次投影会把账号重新建出来。
	 * @param ref - 账号 ID 或账号键
	 */
	async purgeAccount(ref: string): Promise<void> {
		const account = await this._accountByRef(ref, true);
		if (account.trashedAt === undefined) {
			throw ApiError.conflict("请先将订阅账号移入回收站");
		}
		await this._detachAccountSource(account);
		// 旧目录虽然只是冷备份，但若留着，永久删除后仍可能被回滚或后续导入恢复。
		await this._accounts.removeLegacyBackups(account.key);
		await this._accounts.remove(account.id);
		this._consumption.remove(account.source, account.id);
		this._scheduler.reset();
		this.appendSystemLog(`订阅账号 ${account.key} 已彻底删除`);
	}

	/**
	 * 查询账号额度。
	 *
	 * 缺省返回落库的存量快照：配额页打开与轮询不再逐账号等上游响应，刷新页面也能立刻
	 * 看到上次的额度。只有显式 refresh（管理面手动刷新）或从未拉取过才穿透上游；
	 * 穿透成功后落库，供下一次读取。
	 * @param authIndex - 账号 ID
	 * @param options - refresh 表示强制走真实上游并更新存量快照
	 */
	async getAccountQuota(authIndex: string, options: { refresh?: boolean } = {}): Promise<CliProxyAccountQuota> {
		const account = (await this._accounts.list()).find((candidate) => candidate.id === authIndex);
		if (!account) {
			throw ApiError.notFound("订阅账号不存在");
		}
		if (!options.refresh && this._quotaSnapshot !== undefined) {
			const stored = await this._quotaSnapshot.get(account.id);
			if (stored !== undefined) {
				return stored;
			}
		}
		const quota = await this._withQuotaCredentialRetry(account, async (current) => {
			const credential = await this._adapter(current.source).auth.ensureCredential(current);
			return await quotaForAccount(current.source, current, credential);
		});
		await this._applySubscriptionState(account, quota.subscription_state);
		await this._rememberQuotaEmail(account, quota.email);
		// 卡片手动查询也刷新消耗优先级：与周期刷新同一口径，谁先拿到事实谁先更新。
		this._consumption.applyQuota(account.source, account.id, quota);
		await this._persistQuotaSnapshot(account, quota);
		return quota;
	}

	/**
	 * 额度快照落库；失败只记日志，不影响调度与本次查询结果。
	 * @param account - 快照归属账号
	 * @param quota - 管理面同形的额度结果
	 */
	private async _persistQuotaSnapshot(account: SubscriptionAccount, quota: CliProxyAccountQuota): Promise<void> {
		if (this._quotaSnapshot === undefined) {
			return;
		}
		try {
			await this._quotaSnapshot.upsert(account.id, account.source, quota);
		} catch (error: unknown) {
			this.appendSystemLog(`额度快照落盘失败（${account.key}）：${messageOf(error)}`);
		}
	}

	/**
	 * 按供应商确认的订阅状态更新账号。
	 *
	 * 订阅已结束（CommandCode 取消后账单接口返回 data: null）时，账号已经没有可用
	 * 套餐；不禁用会继续被调度，每个请求都先撞一次上游的余额错误。反过来，如果
	 * 用户续订成功而账号仍是这条自动禁用状态，要恢复调度，不能让它永久停着。
	 * 其他原因造成的 disabled 不动，管理员显式禁用也不会被这里覆盖。
	 * @param account - 查询额度前的账号快照
	 * @param state - 供应商明确给出的订阅状态；无法判定时缺省
	 */
	private async _applySubscriptionState(account: SubscriptionAccount, state: SubscriptionBillingState | undefined): Promise<void> {
		if (state === undefined) {
			return;
		}
		const autoDisabled = account.disabled && account.status === SUBSCRIPTION_CANCELED_STATUS;
		const patch: Record<string, unknown> = {};
		let log: string | undefined;
		if (state === "active") {
			if (account.subscriptionState !== undefined) {
				patch["subscription_state"] = null;
			}
			if (autoDisabled) {
				Object.assign(patch, { disabled: false, status: null, last_error: null });
				log = `订阅账号 ${account.key} 的订阅已恢复，重新参与调度`;
			}
		} else if (state === "canceling") {
			if (account.subscriptionState !== "canceling") {
				patch["subscription_state"] = "canceling";
				log = `订阅账号 ${account.key} 已取消续订，当前周期内仍可使用`;
			}
			if (autoDisabled) {
				Object.assign(patch, { disabled: false, status: null, last_error: null });
			}
		} else {
			if (account.subscriptionState !== "canceled") {
				patch["subscription_state"] = "canceled";
			}
			if (!account.disabled) {
				Object.assign(patch, { disabled: true, status: SUBSCRIPTION_CANCELED_STATUS, last_error: "subscription canceled" });
				log = `订阅账号 ${account.key} 的订阅已取消，已禁用并停止调度`;
			}
		}
		if (Object.keys(patch).length === 0) {
			return;
		}
		await this._accounts.patchRaw(account.id, patch);
		this._scheduler.reset();
		if (log !== undefined) {
			this.appendSystemLog(log);
		}
	}

	/**
	 * 把额度接口返回的账号邮箱回写到订阅账号。
	 *
	 * CommandCode 这类 Key 型 Provider 创建账号时只有 API key，whoami 是唯一能给出
	 * 真实账号身份的来源。管理面可以临时用额度响应展示邮箱，但 Usage 的账号维度只读
	 * `LiteLLM_SubscriptionAccount.payload`，不回写就会永远显示管理员填的默认 label，
	 * 多个账号甚至共用同一个 `commandcode/CommandCode` 名称。
	 *
	 * 只在账号还没有邮箱时补写，管理员手动登记的值优先；额度是辅助信息，回写失败
	 * 不能影响额度查询本身。
	 * @param account - 刚查询过额度的账号快照
	 * @param email - 额度接口返回的邮箱；可能为空
	 */
	private async _rememberQuotaEmail(account: SubscriptionAccount, email: string | null | undefined): Promise<void> {
		if (!email || account.email?.trim()) {
			return;
		}
		let normalized: string | null;
		try {
			normalized = normalizeAccountEmail(email);
		} catch {
			// 上游返回了不符合邮箱形状的值：不写入，避免污染账号身份与 Usage 标签。
			return;
		}
		if (!normalized) {
			return;
		}
		try {
			await this._accounts.setEmail(account.id, normalized);
		} catch (error: unknown) {
			this.appendSystemLog(`回写账号邮箱失败（${account.key}）：${messageOf(error)}`);
		}
	}

	/**
	 * 列出某个订阅 Provider 的模型。
	 * @param provider - 公开 provider
	 */
	async listSubscriptionModels(provider: SubscriptionProviderId): Promise<string[]> {
		const source = SUBSCRIPTION_PROVIDERS[provider].source;
		const models = this._providers.get(source) ? await this._providers.get(source)!.catalog() : catalogForSource(source);
		return models.map((model) => model.id).sort();
	}

	/**
	 * 列出全部订阅模型。
	 */
	async listModels(): Promise<string[]> {
		const result = new Set<string>();
		for (const source of Object.keys(SUBSCRIPTION_PROVIDERS) as SubscriptionProviderId[]) {
			try {
				for (const model of await this.listSubscriptionModels(source)) {
					result.add(model);
				}
			} catch (error) {
				this.appendSystemLog(`模型目录刷新失败（${source}）：${messageOf(error)}`);
			}
		}
		return [...result].sort();
	}

	/**
	 * 列出单个 Provider 的模型元数据。
	 * @param provider - 公开 provider
	 */
	async catalog(provider: SubscriptionProviderId): Promise<readonly SubscriptionCatalogModel[]> {
		return this._adapter(SUBSCRIPTION_PROVIDERS[provider].source).catalog();
	}

	/**
	 * 读取日志。
	 * @param after - 只返回 id 大于该值的日志
	 */
	logs(after = 0): { entries: RuntimeLog[]; cursor: number } {
		const entries = this._logs.filter((entry) => entry.id > after);
		return { entries: entries, cursor: this._logs.at(-1)?.id ?? after };
	}

	/**
	 * 追加系统日志。
	 * @param message - 内容
	 * @param stream - 日志流
	 */
	appendSystemLog(message: string, stream: RuntimeLog["stream"] = "system"): void {
		this._logId += 1;
		this._logs.push({ id: this._logId, timestamp: new Date().toISOString(), stream: stream, message: message });
		if (this._logs.length > MAX_LOGS) {
			this._logs.splice(0, this._logs.length - MAX_LOGS);
		}
	}

	/**
	 * 列出保存的 API key。
	 * @param provider - key 来源
	 */
	async listSavedKeys(provider: KeySubscription): Promise<SavedSubscriptionKey[]> {
		await this._accountKeys.load();
		const archived = new Set(
			(await this._accounts.list(undefined, true)).filter((account) => account.trashedAt !== undefined).map((account) => account.key),
		);
		return this._accountKeys
			.list()
			.filter((entry) => entry.provider === provider && !archived.has(savedKeyAccountFilename(provider, entry.id)));
	}

	/**
	 * 保存/轮换 API key。
	 * @param provider - key 来源
	 * @param id - 记录 ID
	 * @param label - 展示名
	 * @param key - 新 key
	 */
	async saveSubscriptionKey(
		provider: KeySubscription,
		id: string | undefined,
		label: string,
		key?: string,
	): Promise<SavedSubscriptionKey[]> {
		await this._accountKeys.load();
		if (key) {
			const duplicate = await this._accounts.hasApiKey(provider, key.trim());
			if (duplicate) {
				throw ApiError.conflict("该订阅账号已存在");
			}
		}
		const entry = await this._accountKeys.save(provider, id, label, key);
		// 显式重新保存同一密钥是对已撤销账号的恢复；恢复失败（例如键被别的行占用）不覆盖保存结果。
		await this._accounts.restore(savedKeyAccountFilename(provider, entry.id)).catch((error: unknown) => {
			if (!(error instanceof ApiError) || error.statusCode !== 404) {
				throw error;
			}
		});
		await projectSavedKeyAccounts(this._accounts, this._accountKeys);
		this._scheduler.reset();
		this.appendSystemLog(`订阅密钥 ${label} 已保存`);
		return this.listSavedKeys(provider);
	}

	/**
	 * 撤销 API key：归档 auth 文件，保留加密记录以便恢复。
	 * @param provider - key 来源
	 * @param id - 记录 ID
	 */
	async revokeSubscriptionKey(provider: KeySubscription, id: string): Promise<void> {
		await this._accountKeys.load();
		const entry = this._accountKeys.list().find((record) => record.id === id && record.provider === provider);
		if (!entry) {
			throw ApiError.notFound("订阅账号不存在");
		}
		await this._accounts.archive(savedKeyAccountFilename(provider, entry.id));
		this._scheduler.reset();
		this.appendSystemLog(`订阅密钥 ${entry.label} 已移入回收站`);
	}

	/**
	 * 列出托管的 CommandCode 账户。
	 */
	async listCommandCodeAccounts(): Promise<{ index: number; label: string; key: string }[]> {
		return extractManagedCommandCodeAccounts(this.userConfig).map((account, index) => ({
			index: index,
			label: account.label,
			key: commandCodeAccountFilename(account.apiKey),
		}));
	}

	/**
	 * 新增 CommandCode 账户。
	 * @param key - API key
	 * @param label - 展示名
	 */
	async addCommandCodeAccount(key: unknown, label?: unknown): Promise<{ index: number; label: string; key: string }[]> {
		const account = normalizeCommandCodeAccount(key, label);
		const config = this.userConfig;
		if (extractManagedCommandCodeAccounts(config).some((entry) => entry.apiKey === account.apiKey)) {
			throw ApiError.conflict("该 CommandCode API key 已存在");
		}
		const entries = commandCodeEntries(config);
		entries.push({ "api-key": account.apiKey, label: account.label });
		await this._saveCommandCodeEntries(config, entries);
		return this.listCommandCodeAccounts();
	}

	/**
	 * 修改 CommandCode 账户。
	 * @param index - 配置数组下标
	 * @param patch - key/label
	 */
	async updateCommandCodeAccount(
		index: number,
		patch: { apiKey?: unknown; label?: unknown },
	): Promise<{ index: number; label: string; key: string }[]> {
		const config = this.userConfig;
		const entries = commandCodeEntries(config);
		if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
			throw ApiError.notFound("CommandCode 账户不存在");
		}
		const entry = entries[index]!;
		if (patch.apiKey !== undefined) {
			const account = normalizeCommandCodeAccount(patch.apiKey, entry["label"]);
			if (entries.some((candidate, position) => position !== index && candidate["api-key"] === account.apiKey)) {
				throw ApiError.conflict("该 CommandCode API key 已存在");
			}
			entry["api-key"] = account.apiKey;
		}
		if (patch.label !== undefined) {
			entry["label"] = normalizeCommandCodeAccount(entry["api-key"], patch.label).label;
		}
		await this._saveCommandCodeEntries(config, entries);
		return this.listCommandCodeAccounts();
	}

	/**
	 * 删除 CommandCode 账户。
	 * @param index - 配置数组下标
	 */
	async deleteCommandCodeAccount(index: number): Promise<{ index: number; label: string; key: string }[]> {
		const config = this.userConfig;
		const entries = commandCodeEntries(config);
		if (!Number.isInteger(index) || index < 0 || index >= entries.length) {
			throw ApiError.notFound("CommandCode 账户不存在");
		}
		entries.splice(index, 1);
		await this._saveCommandCodeEntries(config, entries);
		return this.listCommandCodeAccounts();
	}

	/**
	 * 启动 OAuth 登录。
	 * @param provider - 公开登录来源
	 */
	async startOAuth(provider: CliProxyOAuthProvider): Promise<CliProxyOAuthSession> {
		const source = oauthSource(provider);
		const adapter = this._adapter(source);
		const auth = adapter.auth;
		const start =
			provider === "codex-device"
				? ((auth as SubscriptionAuthHandlerWithDevice).startDeviceLogin ?? auth.startLogin)
				: auth.startLogin;
		if (!start) {
			throw ApiError.badRequest(`${adapter.displayName} 不支持交互式登录`);
		}
		const session = await start.call(auth);
		this._oauth.set(session.id, {
			provider: provider,
			source: source,
			startedAt: new Date().toISOString(),
			session: session,
			finishedAt: null,
		});
		this._pruneOAuth();
		return this._oauthView(session.id);
	}

	/**
	 * 查询 OAuth 会话。
	 * @param id - 会话 ID
	 */
	async getOAuthSession(id: string): Promise<CliProxyOAuthSession> {
		const entry = this._oauth.get(id);
		if (!entry) {
			throw ApiError.notFound("OAuth 会话不存在");
		}
		const auth = this._adapter(entry.source).auth;
		if (entry.session.state === "pending" && auth.pollLogin) {
			entry.session = await auth.pollLogin(id);
			if (entry.session.state !== "pending" && entry.finishedAt === null) {
				entry.finishedAt = new Date().toISOString();
				if (entry.session.state === "success") {
					this._scheduler.reset();
				}
				this.appendSystemLog(`OAuth ${entry.provider} ${entry.session.state === "success" ? "成功" : "失败"}`, "oauth");
			}
		}
		return this._oauthView(id);
	}

	/**
	 * 向 OAuth 会话提交输入。
	 * @param id - 会话 ID
	 * @param input - 用户输入
	 */
	async sendOAuthInput(id: string, input: string): Promise<CliProxyOAuthSession> {
		const entry = this._oauth.get(id);
		if (!entry) {
			throw ApiError.notFound("OAuth 会话不存在");
		}
		const auth = this._adapter(entry.source).auth;
		if (!auth.submitLoginInput) {
			throw ApiError.badRequest("当前登录流程不接受输入");
		}
		entry.session = await auth.submitLoginInput(id, input);
		if (entry.session.state !== "pending" && entry.finishedAt === null) {
			entry.finishedAt = new Date().toISOString();
			// 手动回调登录没有 pollLogin，结算发生在 input 这一步；成功时同样要清掉
			// 账号级冷却与旧分配，否则新账号可能被上一轮的失败状态挡在调度之外。
			if (entry.session.state === "success") {
				this._scheduler.reset();
			}
			this.appendSystemLog(`OAuth ${entry.provider} ${entry.session.state === "success" ? "成功" : "失败"}`, "oauth");
		}
		return this._oauthView(id);
	}

	/**
	 * 交给桥接层执行原始操作（图片/WS 等 passthrough 端点使用）。
	 */
	get providerLookup(): SubscriptionProviderLookup {
		return this._providers;
	}

	private _adapter(source: SubscriptionSource): SubscriptionProviderAdapter {
		const adapter = this._providers.get(source);
		if (!adapter) {
			throw ApiError.unavailable(`订阅 Provider 未启用：${source}`);
		}
		return adapter;
	}

	private async _summary(account: SubscriptionAccount, trashed = false): Promise<CliProxyAccountSummary> {
		return {
			auth_index: account.id,
			key: account.key,
			trashed: trashed || account.trashedAt !== undefined,
			trashed_at: account.trashedAt ?? null,
			provider: account.source,
			email: account.email ?? null,
			display_name: account.displayName ?? null,
			label: account.label ?? null,
			disabled: account.disabled,
			weight: account.raw["weight"] === undefined ? null : account.weight,
			priority: account.priority ?? 0,
			status: account.status ?? null,
			subscription_state: account.subscriptionState ?? null,
			last_error: account.lastError ?? null,
			refresh_failures: account.refreshFailures ?? 0,
			rate_limit: this._bridge.rateLimit(account.id) ?? null,
			health: this._accountHealth(account),
			consumption_priority: this._consumption.score(account.source, account.id),
			modified_at: account.updatedAt ?? new Date().toISOString(),
		};
	}

	/**
	 * 汇总账号当前的限速与错误事实。
	 *
	 * 三个来源各自回答一件事：额度闸门说「额度窗口用完了，等到什么时候」，调度器说
	 * 「刚被上游拒绝，冷却到什么时候」，桥接层说「最近一次真实失败是什么」。它们都活在
	 * 进程里，重启后只剩额度闸门能靠落盘状态恢复，其余从头观察——账号列表本来就是一
	 * 个「现在」的视图，宁可空着也不回放旧事实。
	 * @param account - 订阅账号
	 */
	private _accountHealth(account: SubscriptionAccount): CliProxyAccountHealth {
		const now = Date.now();
		const quota = this._quota.state(account.source, account.id, now);
		const cooldown = this._scheduler.cooldown(account.source, account.id, now);
		const error = this._bridge.lastError(account.id);
		return {
			exhausted_until: quota === undefined ? null : new Date(quota.exhaustedUntil).toISOString(),
			exhausted_reason: quota?.reason ?? null,
			cooldown_until: cooldown === undefined ? null : new Date(cooldown.until).toISOString(),
			cooldown_reason: cooldown?.reason ?? null,
			cooldown_status: cooldown?.status ?? null,
			cooldown_kind: cooldown?.kind ?? null,
			cooldown_model: cooldown?.model ?? null,
			last_error:
				error === undefined
					? null
					: {
							at: new Date(error.at).toISOString(),
							status: error.status,
							kind: error.kind,
							detail: error.detail ?? null,
							model: error.model ?? null,
						},
		};
	}

	/**
	 * 移除账号在配置里的来源，避免彻底删除后被投影重建。
	 * @param account - 已回收的账号
	 */
	private async _detachAccountSource(account: SubscriptionAccount): Promise<void> {
		const config = this.userConfig;
		const entries = commandCodeEntries(config);
		const managedIndex = entries.findIndex(
			(entry) => typeof entry["api-key"] === "string" && commandCodeAccountFilename(entry["api-key"]) === account.key,
		);
		if (managedIndex >= 0) {
			entries.splice(managedIndex, 1);
			await this._saveCommandCodeEntries(config, entries);
			return;
		}
		await this._accountKeys.load();
		const saved = this._accountKeys.list().find((entry) => savedKeyAccountFilename(entry.provider, entry.id) === account.key);
		if (saved) {
			await this._accountKeys.remove(saved.provider, saved.id);
		}
	}

	private async _accountByRef(ref: string, includeTrashed = false): Promise<SubscriptionAccount> {
		const value = typeof ref === "string" ? ref.trim() : "";
		if (!value || value.includes("\0") || value.includes("/") || value.includes("..")) {
			throw ApiError.badRequest("订阅账号标识无效");
		}
		const account = (await this._accounts.findById(value)) ?? (await this._accounts.findByKey(value, undefined, includeTrashed));
		if (!account || (!includeTrashed && account.trashedAt !== undefined)) {
			throw ApiError.notFound("订阅账号不存在");
		}
		return account;
	}

	private async _loadSettings(): Promise<void> {
		if (this._settingsLoaded) {
			return;
		}
		const stored = await this._repository.getParam(SUBSCRIPTION_SETTINGS_PARAM);
		if (stored && typeof stored["enabled"] === "boolean") {
			this._settings = {
				enabled: stored["enabled"],
				config_yaml: typeof stored["config_yaml"] === "string" ? stored["config_yaml"] : "",
			};
		} else {
			const legacy = await importLegacyManagedConfig(this._accounts.authDir);
			if (legacy !== undefined) {
				this._settings = { enabled: true, config_yaml: legacy };
				await this._repository.upsertParam(SUBSCRIPTION_SETTINGS_PARAM, this._settings);
			}
		}
		this._settingsLoaded = true;
	}

	private async _projectManagedAccounts(): Promise<void> {
		await projectCommandCodeAccounts(this._accounts, extractManagedCommandCodeAccounts(this.userConfig));
		await projectSavedKeyAccounts(this._accounts, this._accountKeys);
	}

	private async _saveCommandCodeEntries(config: Record<string, unknown>, entries: Record<string, unknown>[]): Promise<void> {
		setManagedCommandCodeAccounts(config, entries);
		await this.saveSettings({ enabled: this._settings.enabled, config_yaml: serializeUserConfig(config) });
	}

	/**
	 * 恢复上次进程留下的调度状态。
	 *
	 * 额度耗尽的账号在启动时就直接进入不可用集合，不必等第一个请求撞上去；最近失败
	 * 时间也一并恢复，重启后的选号顺序与重启前连续。
	 */
	private async _restoreSchedulerState(): Promise<void> {
		if (this._schedulerState === undefined) {
			return;
		}
		try {
			const states = await this._schedulerState.list();
			if (states.length === 0) {
				return;
			}
			const now = Date.now();
			const exhausted = states.filter((state) => state.exhaustedUntil !== undefined && state.exhaustedUntil > now);
			this._quota.hydrate(
				exhausted.map((state) => ({
					source: state.source,
					accountId: state.accountId,
					exhaustedUntil: state.exhaustedUntil as number,
					reason: state.reason ?? "额度耗尽",
					observedAt: now,
				})),
				now,
			);
			this._scheduler.hydrateState(
				states.map((state) => ({
					source: state.source,
					accountId: state.accountId,
					...(state.lastFailureAt === undefined ? {} : { lastFailureAt: state.lastFailureAt }),
				})),
			);
			if (exhausted.length > 0) {
				this.appendSystemLog(`已恢复 ${exhausted.length} 个额度耗尽的账号状态，启动后直接跳过`);
			}
		} catch (error: unknown) {
			this.appendSystemLog(`恢复调度状态失败：${messageOf(error)}`);
		}
	}

	/**
	 * 标记账号状态需要落盘；短延迟合并同一批失败，避免每个请求一次写。
	 * @param source - 订阅来源
	 * @param accountId - 账号 ID
	 */
	private _markStateDirty(source: SubscriptionSource, accountId: string): void {
		if (this._schedulerState === undefined) {
			return;
		}
		this._dirtyStates.add(`${source}\0${accountId}`);
		if (this._flushTimer !== undefined) {
			return;
		}
		this._flushTimer = setTimeout(() => {
			this._flushTimer = undefined;
			void this._flushSchedulerState();
		}, STATE_FLUSH_DELAY_MS);
		this._flushTimer.unref();
	}

	/** 把待写状态合并成一次 upsert；失败只记日志，不影响请求链路。 */
	private async _flushSchedulerState(): Promise<void> {
		const persistence = this._schedulerState;
		if (persistence === undefined || this._dirtyStates.size === 0) {
			return;
		}
		const dirty = [...this._dirtyStates];
		this._dirtyStates.clear();
		const now = Date.now();
		const states: StoredAccountState[] = [];
		for (const key of dirty) {
			const separator = key.indexOf("\0");
			if (separator <= 0) {
				continue;
			}
			const source = key.slice(0, separator) as SubscriptionSource;
			const accountId = key.slice(separator + 1);
			const entry = this._quota.state(source, accountId, now);
			const lastFailureAt = this._scheduler.lastFailureAt(source, accountId);
			states.push({
				source: source,
				accountId: accountId,
				...(lastFailureAt === undefined ? {} : { lastFailureAt: lastFailureAt }),
				...(entry === undefined ? {} : { exhaustedUntil: entry.exhaustedUntil, reason: entry.reason }),
			});
		}
		try {
			await persistence.upsert(states);
		} catch (error: unknown) {
			this.appendSystemLog(`写入调度状态失败：${messageOf(error)}`);
		}
	}

	/**
	 * 刷新各账号额度快照。
	 *
	 * 串行逐账号查询：额度接口对每个账号要打 1~3 个上游请求，并发会把十几条请求同时
	 * 打出去；而且这里的目的是「几分钟后的事实」，不需要低延迟。
	 */
	private async _refreshQuotaSnapshots(): Promise<void> {
		if (this._refreshingQuota) {
			return;
		}
		this._refreshingQuota = true;
		try {
			for (const adapter of this._providers.list()) {
				let accounts: readonly SubscriptionAccount[];
				try {
					accounts = await this._accounts.list(adapter.source);
				} catch {
					continue;
				}
				for (const account of accounts) {
					if (account.disabled && account.status !== SUBSCRIPTION_CANCELED_STATUS) {
						continue;
					}
					try {
						// 取管理面同形的额度结果：一份落库供接口读取即返回，一份转桥接层形状喂调度注册表。
						const quota = await this._withQuotaCredentialRetry(account, async (current) => {
							const credential = await this._adapter(current.source).auth.ensureCredential(current);
							return await quotaForAccount(current.source, current, credential);
						});
						await this._rememberQuotaEmail(account, quota.email);
						await this._applySubscriptionState(account, quota.subscription_state);
						await this._persistQuotaSnapshot(account, quota);
						const snapshot = bridgeSnapshotOf(quota);
						this._consumption.applySnapshot(adapter.source, account.id, snapshot);
						const before = this._quota.state(adapter.source, account.id) !== undefined;
						const after = this._quota.applySnapshot(adapter.source, account.id, snapshot) !== undefined;
						if (before !== after) {
							this._markStateDirty(adapter.source, account.id);
						}
					} catch (error: unknown) {
						// 拉不到额度只说明不知道，不能当成「有额度」也不能当成「没额度」。
						this.appendSystemLog(`额度查询失败（${account.key}）：${messageOf(error)}`);
					}
				}
			}
		} finally {
			this._refreshingQuota = false;
		}
	}

	/**
	 * 额度接口判定凭据失效时刷新一次再重试。
	 *
	 * 上游会在本地到期时间之前就作废 access token，典型场景是同一 ChatGPT 账号在别处
	 * 重新登录、refresh token 被轮换，而账号上记录的 `expired` 仍然是十天后。推理路径
	 * 遇到 401/403 会刷新凭据再重发（见 `SubscriptionBridge`），额度路径原先没有这一步：
	 * 一次作废就让额度卡片一直报 401，直到本地到期时间或有人手工重新登录才自愈。
	 *
	 * 刷新只写库，不会改动手里的账号快照，所以必须重新读一遍账号行；否则
	 * `ensureCredential` 仍按旧 `expired` 判定「未过期」并原样返回旧 token，重试必然再 401。
	 * 刷新本身失败时把两个原因都带上：上游原文说明「为什么这次不行」，刷新失败说明
	 * 「为什么自愈没发生」，只看其中一个都会把排查带偏。
	 * @param account - 账号快照
	 * @param run - 用给它的账号查一次额度
	 * @returns 首次成功或刷新重试后的结果
	 * @throws ApiError 不是凭证类失败时抛原始错误；刷新失败时抛出合并后的原因
	 */
	private async _withQuotaCredentialRetry<T>(
		account: SubscriptionAccount,
		run: (account: SubscriptionAccount) => Promise<T>,
	): Promise<T> {
		try {
			return await run(account);
		} catch (error: unknown) {
			if (!isQuotaCredentialRejection(error)) {
				throw error;
			}
			try {
				await this._adapter(account.source).auth.refresh(account);
			} catch (refreshError: unknown) {
				throw ApiError.unavailable(`${messageOf(error)}；刷新凭据失败：${messageOf(refreshError)}`);
			}
			const refreshed = (await this._accounts.findByKey(account.key).catch(() => undefined)) ?? account;
			return await run(refreshed);
		}
	}

	private async _refreshExpiringAccounts(): Promise<void> {
		for (const adapter of this._providers.list()) {
			let accounts: readonly SubscriptionAccount[];
			try {
				accounts = await this._accounts.list(adapter.source);
			} catch {
				continue;
			}
			for (const account of accounts) {
				if (account.disabled || this._refreshing.has(account.id)) {
					continue;
				}
				const now = Date.now();
				const lead = this._refreshLeadMs(account);
				const expiry = this._refreshExpiry(account);
				if (expiry !== undefined) {
					if (expiry - now > lead) {
						continue;
					}
				} else if (now - (this._lastBackgroundRefresh.get(account.id) ?? 0) < 30 * 60 * 1000) {
					// 没有到期字段的账号按较慢节奏刷新，避免每个 tick 都打 token 端点。
					continue;
				}
				this._lastBackgroundRefresh.set(account.id, now);
				this._refreshing.add(account.id);
				const refresh = adapter.auth.refreshForRequest
					? adapter.auth.refreshForRequest(account, {})
					: adapter.auth.refresh(account);
				void refresh
					.catch(async (error: unknown) => {
						if (isTerminalRefreshFailure(error)) {
							await disableInvalidAccount(this._accounts, account, error).catch(() => undefined);
							this.appendSystemLog(`账号凭据已失效，已自动禁用（${account.key}）：${messageOf(error)}`);
							return;
						}
						this.appendSystemLog(`凭据刷新失败（${account.key}）：${messageOf(error)}`);
					})
					.finally(() => this._refreshing.delete(account.id));
			}
		}
	}

	/**
	 * 该账号的后台刷新提前量。
	 * @param account - 账号
	 */
	private _refreshLeadMs(account: SubscriptionAccount): number {
		if (account.source === "codex") {
			return account.raw["use_siwc"] === true ? 5 * 60 * 1000 : 96 * 60 * 60 * 1000;
		}
		return 10 * 60 * 1000;
	}

	/**
	 * 计算后台刷新应参考的到期时间；Codex SIWC 需要看嵌套分区。
	 * @param account - 账号
	 */
	private _refreshExpiry(account: SubscriptionAccount): number | undefined {
		if (account.source === "codex" && account.raw["use_siwc"] === true) {
			const siwc = account.raw["siwc"];
			if (siwc && typeof siwc === "object" && !Array.isArray(siwc)) {
				const expiry = codexExpiryMs(siwc as Record<string, unknown>);
				if (expiry !== undefined) {
					return expiry;
				}
			}
		}
		return account.expiresAt;
	}

	private _oauthView(id: string): CliProxyOAuthSession {
		const entry = this._oauth.get(id);
		if (!entry) {
			throw ApiError.notFound("OAuth 会话不存在");
		}
		const state = entry.session.state === "success" ? "succeeded" : entry.session.state === "error" ? "failed" : "running";
		const output = [...entry.session.output];
		if (entry.session.state === "error" && entry.session.error) {
			// 手动回调登录的失败发生在提交输入这一步，不会进入 pollLogin 的日志路径；
			// 如果不把原因带进 output，Dashboard 只能看到最初的登录说明。
			output.push(`错误：${entry.session.error}`);
		}
		return {
			id: id,
			provider: entry.provider,
			state: state,
			started_at: entry.startedAt,
			finished_at: entry.finishedAt,
			exit_code: state === "succeeded" ? 0 : state === "failed" ? 1 : null,
			output: output,
		};
	}

	private _pruneOAuth(): void {
		if (this._oauth.size <= 32) {
			return;
		}
		for (const [id, entry] of this._oauth) {
			if (entry.session.state !== "pending") {
				this._oauth.delete(id);
			}
			if (this._oauth.size <= 32) {
				return;
			}
		}
	}
}

/** 带设备码登录的扩展鉴权接口。 */
interface SubscriptionAuthHandlerWithDevice {
	startDeviceLogin?: () => Promise<SubscriptionLoginSession>;
}

/** 使用 API key 凭据的订阅来源；只有这些来源允许在管理面轮换 key。 */
const KEYED_ACCOUNT_SOURCES = new Set<SubscriptionSource>(["commandcode", "opencode-go", "openkodo"]);

/**
 * 校验新的订阅 API key。
 * @param value - 请求里的 key
 * @throws {ApiError} key 为空、过长或包含控制字符时抛出
 */
function normalizeSubscriptionApiKey(value: string): string {
	const apiKey = typeof value === "string" ? value.trim() : "";
	if (!apiKey || apiKey.length > 8_192 || [...apiKey].some((character) => character.charCodeAt(0) < 0x20)) {
		throw ApiError.badRequest("请填写有效的订阅 API key");
	}
	return apiKey;
}

/**
 * CommandCode 换 key 会把账号行换成新的派生 ID，换号前把管理员设置带过去。
 * @param account - 换号前的账号
 */
function accountMetadataForKeyRotation(account: SubscriptionAccount): Record<string, unknown | null> {
	return {
		display_name: account.displayName ?? null,
		email: account.email ?? null,
		weight: Object.hasOwn(account.raw, "weight") ? account.weight : null,
		priority: Object.hasOwn(account.raw, "priority") ? account.priority : null,
		disabled: account.disabled ? true : null,
	};
}

/**
 * 登录来源到账号来源。
 * @param provider - 公开登录来源
 * @throws {ApiError} 不支持的 OAuth Provider
 */
function oauthSource(provider: CliProxyOAuthProvider): SubscriptionSource {
	switch (provider) {
		case "codex":
		case "codex-device":
			return "codex";
		case "claude":
			return "claude";
		case "antigravity":
			return "antigravity";
		case "kimi":
			return "kimi";
		case "xai":
			return "xai";
		case "deveco":
			return "deveco";
		default:
			throw ApiError.badRequest("不支持的 OAuth Provider");
	}
}

/**
 * 归一化 CommandCode 账户。
 * @param keyValue - API key
 * @param labelValue - label
 * @throws {ApiError} key 不是字符串或为空
 */
function normalizeCommandCodeAccount(keyValue: unknown, labelValue: unknown): ManagedCommandCodeAccount {
	if (typeof keyValue !== "string") {
		throw ApiError.badRequest("CommandCode API key 必须是字符串");
	}
	const apiKey = keyValue.trim();
	if (!apiKey || apiKey.length > 8_192 || [...apiKey].some((character) => character.charCodeAt(0) < 0x20)) {
		throw ApiError.badRequest("请填写有效的 CommandCode API key");
	}
	const label = typeof labelValue === "string" && labelValue.trim() ? labelValue.trim() : "CommandCode";
	if (label.length > 256) {
		throw ApiError.badRequest("CommandCode 账户名称过长");
	}
	return { apiKey: apiKey, label: label };
}

/**
 * 读取 CommandCode 原始条目。
 * @param config - 用户配置
 */
function commandCodeEntries(config: Record<string, unknown>): Record<string, unknown>[] {
	const plugins = config["plugins"];
	if (!isPlainRecord(plugins)) {
		return [];
	}
	const managed = plugins["managed-accounts"];
	if (!isPlainRecord(managed)) {
		return [];
	}
	const raw = managed["commandcode"];
	if (Array.isArray(raw)) {
		return raw.filter(isPlainRecord).map((entry) => ({ ...entry }));
	}
	return isPlainRecord(raw) ? [{ ...raw }] : [];
}

/**
 * 普通对象判定。
 * @param value - 待判定值
 */
function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 错误转文本。
 * @param error - 错误
 */
function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * 公开 provider 校验。
 * @param value - 待判定值
 * @throws {ApiError} 不是订阅 Provider
 */
export function assertSubscriptionProvider(value: string): SubscriptionProviderId {
	if (!isSubscriptionProvider(value)) {
		throw ApiError.notFound("未知订阅 Provider");
	}
	return value;
}
