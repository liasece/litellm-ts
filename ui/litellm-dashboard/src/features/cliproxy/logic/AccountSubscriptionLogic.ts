import { t } from "@/features/platform/i18n/Locale";
import type { SubscriptionState } from "../support/CliProxyModels";

/** 提供订阅状态的账号视图；订阅账号与 Usage 的最小账号结构都满足。 */
export interface SubscriptionStateSource {
	readonly subscription_state?: SubscriptionState | null;
}

/** 提供订阅状态的额度查询视图；管理面与 Usage 的额度状态都满足。 */
export interface SubscriptionQuotaStateSource {
	readonly status: "idle" | "loading" | "success" | "error";
	readonly data?: { readonly subscription_state?: SubscriptionState } | null;
}

/**
 * 账号当前有效的订阅状态。
 *
 * 额度接口成功返回时，它比账号行更新，优先使用；失败或加载中时 data 可能是上一次
 * 快照，不能盖过账号行里刚持久化的取消结论，因此先退回账号行。账号行只在供应商明确
 * 取消或未订阅时写入，正常订阅要由额度快照给出 active。
 * @param account - 账号
 * @param quota - 该账号的额度状态；未查询时为 undefined
 */
export function effectiveSubscriptionState(
	account: SubscriptionStateSource,
	quota?: SubscriptionQuotaStateSource,
): SubscriptionState | null {
	const fromAccount = account.subscription_state ?? null;
	const fromQuota = quota?.data?.subscription_state ?? null;
	return quota?.status === "success" ? (fromQuota ?? fromAccount) : (fromAccount ?? fromQuota);
}

/**
 * 续订状态的展示文案。
 *
 * 只有供应商明确给出 active / canceling 时才显示：active 表示供应商没有安排到期
 * 取消，按自动续期展示；canceling 表示当前周期仍有效、到期后不再续订。canceled
 * 已有“未订阅”提示与 health 徽标，不再重复一行续订状态。
 * @param state - 有效订阅状态
 */
export function subscriptionRenewalLabel(state: SubscriptionState | null | undefined): string | null {
	switch (state) {
		case "active":
			return t("Auto-renews");
		case "canceling":
			return t("Cancels at period end");
		default:
			return null;
	}
}

/**
 * 额度查询拿到新的订阅状态后，是否需要重新拉账号列表。
 *
 * 取消或未订阅时后端会同步账号的禁用状态，必须重取；从取消状态回到 active 时后端
 * 会清除自动禁用，也要重取，否则卡片已经显示自动续期，账号表却还停在未订阅。
 * 正常 active 对账号行里的 null 不算变化，避免每次刷新额度都多打一轮账号列表。
 * @param next - 本次额度返回的订阅状态
 * @param previous - 账号行上当前保存的订阅状态
 */
export function subscriptionStateNeedsAccountRefresh(
	next: SubscriptionState | null | undefined,
	previous: SubscriptionState | null | undefined,
): boolean {
	if (next === "canceling" || next === "canceled") {
		return (previous ?? null) !== next;
	}
	return next === "active" && (previous === "canceling" || previous === "canceled");
}
