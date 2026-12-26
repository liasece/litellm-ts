import type { LogEntry } from "../../logs/support/LogsModels";
import type { Account } from "../support/CliProxyModels";

/**
 * 打开某账号在途请求窗口所需的上下文。
 *
 * 账号表不一定有邮箱（Key 型 Provider 的身份写在额度快照里），所以显示名由卡片按自己
 * 已经拿到的事实算好后一起传下来，窗口标题和卡片标题才不会对不上。
 */
export interface ActiveRequestsTarget {
	readonly account: Account;
	/** 卡片上显示的账号名。 */
	readonly identity: string;
}

/**
 * 把在途请求按上游账号归集。
 *
 * 在途行的账号来自 `LiteLLM_ActiveRequests.upstream_account_*`（服务端记录上游交换时
 * 写入），账号 ID 就是订阅账号的 `auth_index`。这里只接收订阅账号的请求：Credential 型
 * 账号没有订阅卡片，混进来会让某个 ID 恰好相同的账号凭空多出几条请求。
 * @param requests - 当前在途请求快照
 * @param authIndex - 订阅账号 ID（`Account.auth_index`）
 */
export function activeRequestsForAccount(requests: readonly LogEntry[], authIndex: string): LogEntry[] {
	return requests.filter((request) => subscriptionAccountId(request) === authIndex);
}

function subscriptionAccountId(request: LogEntry) {
	const account = request.upstream_account;
	return account?.kind === "subscription" ? account.id : undefined;
}

/** 所有额度卡共享一遍统计，打开抽屉才提取对应行。 */
export function countActiveRequests(requests: readonly LogEntry[]): ReadonlyMap<string, number> {
	const counts = new Map<string, number>();
	for (const request of requests) {
		const id = subscriptionAccountId(request);
		if (id !== undefined) counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	return counts;
}
