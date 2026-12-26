import { reactive } from "vue";
import { logsApi } from "../../logs/data/LogsData";
import notificationManager from "../../notifications/logic/NotificationManager";
import type { LogEntry } from "../../logs/support/LogsModels";
import { subscriptionData } from "../data/CliProxyData";
import { subscriptionAccountUpdatePayload } from "../logic/AccountEditLogic";
import { subscriptionStateNeedsAccountRefresh } from "../logic/AccountSubscriptionLogic";
import type {
	Account,
	AccountQuotaState,
	CommandCodeAccount,
	CliProxyLogEntry,
	OAuthSession,
	RuntimeStatus,
} from "../support/CliProxyModels";

export function createCliProxyStore() {
	const state = reactive({
		status: null as RuntimeStatus | null,
		accounts: [] as Account[],
		commandCodeAccounts: [] as CommandCodeAccount[],
		commandCodeLabel: "",
		commandCodeKey: "",
		editingAccount: null as Account | null,
		editingAccountName: "",
		editingAccountEmail: "",
		editingAccountApiKey: "",
		editingAccountWeight: null as number | null,
		editingAccountPriority: null as number | null,
		editingAccountEnabled: true,
		logs: [] as CliProxyLogEntry[],
		logCursor: 0,
		/**
		 * 当前仍在处理的请求（来自 `/spend/logs/ui/active`）；账号卡片按
		 * `upstream_account.id` 把它们挂到各自账号下。
		 */
		activeRequests: [] as LogEntry[],
		loading: true,
		busy: null as string | null,
		activeTab: "overview",
		oauthSession: null as OAuthSession | null,
		oauthInput: "",
		quotaStates: {} as Record<string, AccountQuotaState>,
	});
	const lifetime = new AbortController();
	const data = subscriptionData(lifetime.signal);
	let disposed = false;
	let editVersion = 0;
	let oauthVersion = 0;
	let timer: ReturnType<typeof setInterval> | undefined;
	let logsFetchInFlight: number | null = null;
	let quotaLoadedOnce = false;
	let logsRequestGeneration = 0,
		loadVersion = 0,
		accountsVersion = 0,
		managedVersion = 0,
		statusVersion = 0;
	const notify = (type: "error" | "success", message: string) => {
		if (disposed) return;
		notificationManager[type](message);
	};
	const fail = (error: unknown) =>
		error instanceof Error && error.name === "AbortError"
			? undefined
			: notify("error", error instanceof Error ? error.message : String(error));
	const refreshStatus = async () => {
		const current = ++statusVersion;
		const value = await data.status();
		if (!disposed && statusVersion === current) state.status = value;
	};
	const refreshAccounts = async () => {
		const current = ++accountsVersion;
		const value = await data.accounts();
		if (!disposed && accountsVersion === current) {
			state.accounts = value.data;
			if (state.accounts.length && !quotaLoadedOnce) {
				quotaLoadedOnce = true;
				void refreshAllQuotas();
			}
		}
	};
	const refreshCommandCodeAccounts = async () => {
		const current = ++managedVersion;
		const value = await data.managed();
		if (!disposed && managedVersion === current) state.commandCodeAccounts = value.data;
	};
	/**
	 * 刷新在途请求快照。
	 *
	 * 失败只影响卡片下方的实时列表，所以这里自己吞掉错误：账号、额度与控制按钮照常可用，
	 * 下一轮轮询会重试。刷新间隔跟页面轮询一致，不额外开定时器。
	 */
	const refreshActiveRequests = async () => {
		try {
			const rows = await logsApi.active(lifetime.signal);
			if (!disposed) state.activeRequests = rows;
		} catch {
			/* 下一轮轮询重试，页面其他部分不受影响。 */
		}
	};
	const refreshLogs = async () => {
		if (logsFetchInFlight !== null && Date.now() - logsFetchInFlight < 10_000) return;
		const request = Date.now();
		const generation = ++logsRequestGeneration;
		logsFetchInFlight = request;
		try {
			const value = await data.logs(state.logCursor);
			if (!disposed && generation === logsRequestGeneration) {
				state.logCursor = value.cursor;
				if (value.entries.length) state.logs = [...state.logs, ...value.entries].slice(-2000);
			}
		} finally {
			if (logsFetchInFlight === request) logsFetchInFlight = null;
		}
	};
	const reloadLogs = async () => {
		state.busy = "logs refresh";
		const generation = ++logsRequestGeneration;
		try {
			const value = await data.logs();
			if (!disposed && generation === logsRequestGeneration) {
				state.logs = value.entries;
				state.logCursor = value.cursor;
			}
		} catch (error) {
			fail(error);
		} finally {
			if (!disposed) state.busy = null;
		}
	};
	const loadQuota = async (account: Account, refresh = false) => {
		if (disposed || state.quotaStates[account.auth_index]?.status === "loading") return;
		const previous = state.quotaStates[account.auth_index]?.data;
		const previousSubscriptionState = state.accounts.find(
			(candidate) => candidate.auth_index === account.auth_index,
		)?.subscription_state;
		state.quotaStates[account.auth_index] = { status: "loading", data: previous };
		try {
			const value = await data.quota(account.auth_index, refresh);
			if (disposed) return;
			const email = value.email?.trim();
			if (email) {
				const target = state.accounts.find((candidate) => candidate.auth_index === account.auth_index);
				if (target) target.email = email;
			}
			if (!disposed) state.quotaStates[account.auth_index] = { status: "success", data: value };
			// 供应商确认取消/未订阅时后端会同步禁用，续订恢复时又会清除自动禁用；两种
			// 方向都要立即重取账号列表，让状态列和启用开关与卡片上的结论一致。
			if (subscriptionStateNeedsAccountRefresh(value.subscription_state, previousSubscriptionState))
				void refreshAccounts().catch(fail);
		} catch (error) {
			if (!disposed)
				state.quotaStates[account.auth_index] = {
					status: "error",
					data: previous,
					error: error instanceof Error ? error.message : String(error),
				};
		}
	};
	const refreshAllQuotas = async (refresh = false) => {
		await Promise.all(state.accounts.filter((account) => !account.trashed).map((account) => loadQuota(account, refresh)));
	};
	const load = async () => {
		if (disposed) return;
		const latest = ++loadVersion,
			accountsRead = ++accountsVersion,
			managedRead = ++managedVersion,
			statusRead = ++statusVersion;
		const generation = ++logsRequestGeneration;
		state.loading = true;
		try {
			const [status, accounts, managed, logs] = await Promise.all([data.status(), data.accounts(), data.managed(), data.logs()]);
			if (disposed || latest !== loadVersion) return;
			if (statusRead === statusVersion) state.status = status;
			if (accountsRead === accountsVersion) state.accounts = accounts.data;
			if (managedRead === managedVersion) state.commandCodeAccounts = managed.data;
			if (generation === logsRequestGeneration) {
				state.logs = logs.entries;
				state.logCursor = logs.cursor;
			}
			void refreshActiveRequests();
			if (state.accounts.length && !quotaLoadedOnce) {
				quotaLoadedOnce = true;
				void refreshAllQuotas();
			}
		} catch (error) {
			fail(error);
		} finally {
			if (!disposed && latest === loadVersion) state.loading = false;
		}
	};
	const startOAuth = async (provider: string) => {
		state.busy = "oauth-" + provider;
		try {
			const version = ++oauthVersion;
			const next = await data.start(provider);
			if (!disposed && version === oauthVersion) state.oauthSession = next;
		} catch (error) {
			fail(error);
		} finally {
			state.busy = null;
		}
	};
	const sendOAuthInput = async () => {
		if (!state.oauthSession) return;
		try {
			const { oauthSession, oauthInput } = state;
			await data.submit(oauthSession.id, oauthInput);
			if (!disposed && state.oauthSession?.id === oauthSession.id && state.oauthInput === oauthInput) state.oauthInput = "";
		} catch (error) {
			fail(error);
		}
	};
	const addCommandCodeAccount = async () => {
		state.busy = "add commandcode account";
		try {
			const { commandCodeKey, commandCodeLabel } = state;
			await data.add(commandCodeKey, commandCodeLabel);
			if (disposed) return;
			if (state.commandCodeKey === commandCodeKey && state.commandCodeLabel === commandCodeLabel) {
				state.commandCodeKey = "";
				state.commandCodeLabel = "";
			}
			await Promise.all([refreshAccounts(), refreshCommandCodeAccounts()]);
			notify("success", "CommandCode account added");
		} catch (error) {
			fail(error);
		} finally {
			state.busy = null;
		}
	};
	const openAccountEdit = (account: Account) => {
		editVersion++;
		state.editingAccount = account;
		state.editingAccountName = account.display_name ?? "";
		state.editingAccountEmail = account.email ?? "";
		state.editingAccountApiKey = "";
		state.editingAccountWeight = account.weight;
		state.editingAccountPriority = account.priority ?? 0;
		state.editingAccountEnabled = !account.disabled;
	};
	const closeAccountEdit = () => {
		editVersion++;
		state.editingAccount = null;
		state.editingAccountApiKey = "";
	};
	const saveAccountEdit = async () => {
		if (!state.editingAccount) return;
		const payload = subscriptionAccountUpdatePayload(
			{
				displayName: state.editingAccountName,
				email: state.editingAccountEmail,
				apiKey: state.editingAccountApiKey,
				weight: state.editingAccountWeight,
				priority: state.editingAccountPriority,
				enabled: state.editingAccountEnabled,
			},
			state.editingAccount,
		);
		if (Object.keys(payload).length === 0) {
			closeAccountEdit();
			return;
		}
		state.busy = "edit subscription account";
		try {
			const version = editVersion;
			const draft = () => [
				state.editingAccountName,
				state.editingAccountEmail,
				state.editingAccountApiKey,
				state.editingAccountWeight,
				state.editingAccountPriority,
				state.editingAccountEnabled,
			];
			const before = draft();
			await data.edit(state.editingAccount.auth_index, payload);
			if (disposed) return;
			if (version === editVersion && draft().every((value, index) => value === before[index])) closeAccountEdit();
			await Promise.all([refreshAccounts(), refreshCommandCodeAccounts()]);
			notify("success", "Subscription account updated");
		} catch (error) {
			fail(error);
		} finally {
			state.busy = null;
		}
	};
	const updateAccount = async (account: Account, changes: Record<string, unknown>) => {
		try {
			await data.edit(account.auth_index, changes);
			await refreshAccounts();
		} catch (error) {
			fail(error);
		}
	};
	const accountName = (account: Account) => account.display_name?.trim() || account.email?.trim() || account.label?.trim() || account.key;
	const removeAccount = async (account: Account) => {
		try {
			// 托管 CommandCode 账号与其它来源走同一条两步删除：先回收（保留配置来源，
			// 可恢复），再从回收站彻底删除（purge 才会移除配置里的条目）。
			const trashed = account.trashed === true;
			await (trashed ? data.restore(account.auth_index) : data.remove(account.auth_index));
			notify("success", "Account " + accountName(account) + (trashed ? " restored" : " moved to trash"));
			await refreshAccounts();
		} catch (error) {
			fail(error);
		}
	};
	/** 彻底删除：只对回收站里的账号开放，连同配置里的来源一起删除，避免下次投影重建。 */
	const purgeAccount = async (account: Account) => {
		const managed = state.commandCodeAccounts.some((item) => item.key === account.key);
		try {
			await data.purge(account.auth_index);
			notify("success", "Account " + accountName(account) + " permanently deleted");
			await Promise.all([refreshAccounts(), managed ? refreshCommandCodeAccounts() : Promise.resolve()]);
		} catch (error) {
			fail(error);
		}
	};
	const poll = async () => {
		if (disposed || state.loading || state.busy === "logs refresh") return;
		void refreshStatus().catch(() => undefined);
		void refreshLogs().catch(() => undefined);
		void refreshActiveRequests();
		const version = oauthVersion;
		const session = state.oauthSession;
		if (session?.state === "running") {
			try {
				const value = await data.oauth(session.id);
				if (disposed || version !== oauthVersion || state.oauthSession?.id !== session.id) return;
				state.oauthSession = value;
				if (value.state !== "running") await refreshAccounts();
			} catch {
				/* The next poll retries while the existing output stays visible. */
			}
		}
	};
	const start = () => {
		if (disposed || timer !== undefined) return;
		void load();
		timer = setInterval(() => void poll(), 2000);
	};
	const dispose = () => {
		disposed = true;
		lifetime.abort();
		state.loading = false;
		state.busy = null;
		state.quotaStates = {};
		state.oauthSession = null;
		state.oauthInput = "";
		state.activeRequests = [];
		state.accounts = [];
		state.commandCodeAccounts = [];
		state.logs = [];
		state.commandCodeKey = "";
		closeAccountEdit();
		if (timer !== undefined) clearInterval(timer);
	};
	return {
		state,
		start,
		dispose,
		load,
		refreshAccounts,
		refreshCommandCodeAccounts,
		refreshLogs,
		reloadLogs,
		refreshAllQuotas,
		loadQuota,
		startOAuth,
		sendOAuthInput,
		addCommandCodeAccount,
		openAccountEdit,
		closeAccountEdit,
		saveAccountEdit,
		updateAccount,
		removeAccount,
		purgeAccount,
	};
}
export type CliProxyStore = ReturnType<typeof createCliProxyStore>;
