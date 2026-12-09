/**
 * 上游停用账号的落库。
 *
 * 与「刷新失败」分开：令牌刷新失败说明客户端手里的凭据坏了，重新登录可以修好；上游停用
 * 说明这套凭据对应的服务访问被供应商关掉了，重新登录也可能立刻再被关。两种失败都要把
 * 账号从调度里摘掉，但账号卡片上必须能看出是哪一种，否则用户会去点「重新登录」而不是
 * 去申诉。
 */

import type { SubscriptionAccountStore } from "../accountStore";
import type { SubscriptionAccount } from "../types";

/** 上游停用后写入账号的状态文案。 */
const SUSPENDED_STATUS = "disabled (upstream suspension)";

/**
 * 把上游停用写入账号：禁用并记录原因。
 *
 * 这里不累加失败次数，因为停用不是一次「又失败了」，而是一个终态：次数会让人误以为
 * 多试几次就能恢复。
 * @param accounts - 账号仓库
 * @param account - 账号
 * @param reason - 停用原因，来自适配器对上游错误的判定
 */
export async function disableSuspendedAccount(
	accounts: SubscriptionAccountStore,
	account: SubscriptionAccount,
	reason: string,
): Promise<void> {
	await accounts.patchRaw(account.key, {
		disabled: true,
		status: SUSPENDED_STATUS,
		last_error: reason.slice(0, 500),
	});
}
