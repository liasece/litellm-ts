import { t } from "@/features/platform/i18n/Locale";
import { relativeDetailDate } from "../../logs/logic/LogDetailsDisplayLogic";
import { formatShortResetCountdown } from "../../formatting/logic/QuotaDisplayLogic";
import type { Account, AccountHealth, SubscriptionFailureKind, SubscriptionState } from "../support/CliProxyModels";

/** 卡片状态行的语气：红色表示需要人工处理，橙色表示等一会儿会自己好。 */
export type AccountHealthTone = "danger" | "warning";

/** 卡片上的一行当前状态。 */
export interface AccountHealthBadge {
	/** 语气，决定颜色。 */
	readonly tone: AccountHealthTone;
	/** 短标签，例如 `Rate limited`。 */
	readonly label: string;
	/** 紧跟标签的补充信息，例如 `retrying in 2 minutes`。 */
	readonly detail: string;
	/** 悬停提示：上游原因、模型与原始错误。 */
	readonly hint: string;
}

/**
 * 旧服务载荷没有语义类别时，按 HTTP 语义给出兜底类别。
 *
 * 401 Unauthorized 才是凭据问题；403 Forbidden 是已认证但无权访问（例如模型权益
 * 结束或地区限制），不能显示成凭据错误。新后端都会返回 kind，这里只服务部署过渡
 * 与旧数据。
 * @param status - 上游状态码
 */
function legacyFailureKind(status: number): SubscriptionFailureKind {
	if (status === 401) return "credential";
	if (status === 402) return "quota";
	if (status === 403) return "permission";
	if (status === 429) return "rate_limit";
	if (status === 408 || status >= 500) return "upstream";
	return "request";
}

/**
 * 上游失败语义 → 人话标签。
 *
 * 标签只有后端分类这一个事实源：同样是 403，凭据、模型权限与额度耗尽分别显示不同
 * 的状态；状态码仍保留在提示语和日志里方便核对。普通请求错误保留 `HTTP N` 的原文。
 * @param kind - 上游失败语义
 * @param status - 上游状态码
 */
function failureLabel(kind: SubscriptionFailureKind, status: number | null): string {
	switch (kind) {
		case "credential":
			return t("Credential error");
		case "permission":
			return t("Model unavailable");
		case "quota":
			return t("Quota exhausted");
		case "rate_limit":
			return t("Rate limited");
		case "upstream":
			return t("Upstream error");
		case "request":
			return status === null ? t("Request rejected") : `HTTP ${status}`;
	}
}

/**
 * 语气跟随语义：凭据与权限错误需要人工处理，用红色；限流、额度与上游故障可等待恢复。
 * @param kind - 上游失败语义
 */
function failureTone(kind: SubscriptionFailureKind): AccountHealthTone {
	return kind === "credential" || kind === "permission" ? "danger" : "warning";
}

/**
 * 账号「现在有什么问题」，按处置优先级取一条。
 *
 * 优先级的理由：被禁用的账号根本不会被调度，要排在最前；额度耗尽比短暂限流更值得
 * 用户处理（换号或等窗口重置）；调度冷却说明此刻不能选它；最后才是「刚才失败过」。
 * 没有问题时返回 null，卡片据此完全不渲染这一行，默认状态保持干净。
 * @param account - 账号（含运行时汇总的 health）
 * @param now - 当前时间（毫秒时间戳）
 * @param subscriptionState - 有效订阅状态；额度快照可能比账号行更新
 */
export function accountHealthBadge(
	account: Account,
	now = Date.now(),
	subscriptionState: SubscriptionState | null | undefined = account.subscription_state,
): AccountHealthBadge | null {
	if (subscriptionState === "canceled" || subscriptionState === "canceling") {
		const canceling = subscriptionState === "canceling";
		return {
			tone: canceling ? "warning" : "danger",
			label: t("Unsubscribed"),
			detail: canceling ? t("Cancels at period end") : t("No active subscription"),
			hint: canceling
				? t("Renewal is canceled; the subscription stays active until the end of the current period.")
				: t("The provider reports no active subscription for this account. Renew it before using this account again."),
		};
	}
	if (account.disabled) {
		return {
			tone: "danger",
			label: t("Disabled"),
			detail: account.status ?? "excluded from routing",
			hint: account.last_error ?? "",
		};
	}
	const health: AccountHealth | undefined = account.health;
	if (!health) return null;
	const exhaustedUntil = health.exhausted_until ? Date.parse(health.exhausted_until) : Number.NaN;
	if (Number.isFinite(exhaustedUntil) && exhaustedUntil > now) {
		return {
			tone: "warning",
			label: t("Quota exhausted"),
			detail: t("resets {countdown}", { countdown: formatShortResetCountdown(health.exhausted_until, now) ?? t("later") }),
			hint: health.exhausted_reason ?? "",
		};
	}
	const cooldownUntil = health.cooldown_until ? Date.parse(health.cooldown_until) : Number.NaN;
	if (Number.isFinite(cooldownUntil) && cooldownUntil > now) {
		const detail = t("retrying {countdown}", { countdown: formatShortResetCountdown(health.cooldown_until, now) ?? t("soon") });
		// 旧载荷没有 cooldown_kind，额度耗尽的冷却也没有状态码；两者都从 quota 分支兜底。
		const kind = health.cooldown_kind ?? (health.cooldown_status === null ? "quota" : legacyFailureKind(health.cooldown_status));
		if (kind === "quota") {
			return { tone: "warning", label: t("Quota exhausted"), detail: detail, hint: health.cooldown_reason ?? "" };
		}
		return {
			tone: failureTone(kind),
			label: failureLabel(kind, health.cooldown_status),
			detail: detail,
			hint: [health.cooldown_reason, health.cooldown_model ? t("model {model}", { model: health.cooldown_model }) : null]
				.filter(Boolean)
				.join(" · "),
		};
	}
	const error = health.last_error;
	if (error) {
		const kind = error.kind ?? legacyFailureKind(error.status);
		return {
			tone: failureTone(kind),
			label: failureLabel(kind, error.status),
			detail: relativeDetailDate(error.at, now),
			hint: [error.detail, error.model ? `model ${error.model}` : null].filter(Boolean).join(" · "),
		};
	}
	return null;
}
