import { requestJson } from "../../gateway/data/Requests";
import { parseCliProxyResponse } from "../api/CliProxyResponseSchemas";
import type { RuntimeStatus, Account, AccountQuota, CommandCodeAccount, CliProxyLogEntry, OAuthSession } from "../support/CliProxyModels";

function execute<T = unknown>(path: string, method = "GET", body?: unknown, signal?: AbortSignal) {
	return requestJson(path, { method, body: JSON.stringify(body), signal }, (value) => parseCliProxyResponse(path, method, value) as T);
}

const accountsPath = "/subscriptions/accounts";
const accountPath = (id: string) => accountsPath + "/" + encodeURIComponent(id);
const quotaPath = (id: string) => accountPath(id) + "/quota";
// 用量页只读取活跃账号。运维页另需回收站，两者不能共用列表快照。
export function querySubscriptionAccounts(includeTrashed: boolean, signal?: AbortSignal) {
	return requestJson(accountsPath + (includeTrashed ? "?include_trashed=true" : ""), { signal });
}
/**
 * 订阅页之外（例如上游账号配额页）的单字段账号更新。
 *
 * 响应只是确认，不包含账号；调用方要自己重取列表或回写本地行，让界面与服务端结论一致。
 */
export function updateSubscriptionAccount(id: string, changes: Record<string, unknown>, signal?: AbortSignal) {
	return requestJson(accountPath(id), { method: "PATCH", body: JSON.stringify(changes), signal });
}
export function querySubscriptionQuota(id: string, signal?: AbortSignal, refresh?: boolean) {
	return requestJson(quotaPath(id) + (refresh ? "?refresh=true" : ""), { signal });
}
const oauthPath = (id: string) => "/subscriptions/oauth/" + encodeURIComponent(id);
const managed = "/subscriptions/commandcode/accounts";

export function subscriptionData(signal: AbortSignal) {
	return {
		status: () => execute<RuntimeStatus>("/subscriptions/status", "GET", undefined, signal),
		accounts: async () =>
			parseCliProxyResponse(accountsPath, "GET", await querySubscriptionAccounts(true, signal)) as { data: Account[] },
		managed: () => execute<{ data: CommandCodeAccount[] }>(managed, "GET", undefined, signal),
		logs: (cursor?: number) =>
			execute<{ entries: CliProxyLogEntry[]; cursor: number }>(
				"/subscriptions/logs" + (cursor === undefined ? "" : "?after=" + cursor),
				"GET",
				undefined,
				signal,
			),
		quota: async (id: string, refresh?: boolean) =>
			parseCliProxyResponse(quotaPath(id), "GET", await querySubscriptionQuota(id, signal, refresh)) as AccountQuota,
		oauth: (id: string) => execute<OAuthSession>(oauthPath(id), "GET", undefined, signal),
		start: (provider: string) => execute<OAuthSession>("/subscriptions/oauth", "POST", { provider }, signal),
		submit: (id: string, input: string) => execute(oauthPath(id) + "/input", "POST", { input }, signal),
		add: (api_key: string, label: string) => execute(managed, "POST", { api_key, label }, signal),
		edit: (id: string, changes: Record<string, unknown>) => execute(accountPath(id), "PATCH", changes, signal),
		restore: (id: string) => execute(accountPath(id) + "/restore", "POST", undefined, signal),
		remove: (id: string) => execute(accountPath(id), "DELETE", undefined, signal),
		purge: (id: string) => execute(accountPath(id) + "/purge", "DELETE", undefined, signal),
	};
}
