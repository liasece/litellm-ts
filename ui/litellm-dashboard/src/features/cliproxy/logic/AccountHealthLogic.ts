import { t } from "@/features/platform/i18n/Locale";
import { relativeDetailDate } from "../../logs/logic/LogDetailsDisplayLogic";
import { formatShortResetCountdown } from "../../platform/logic/QuotaDisplayLogic";
import type { Account, AccountHealth } from "../support/CliProxyModels";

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
 * 上游状态码 → 人话标签。
 *
 * 卡片上不写裸状态码：用户关心的是「限流、凭证、上游故障」这三类处置方式，具体数字
 * 放进提示语，需要时还能对上日志。
 * @param status - 上游状态码
 */
function failureLabel(status: number): string {
	if (status === 429) return "Rate limited";
	if (status === 401 || status === 402 || status === 403) return t("Credential error");
	if (status >= 500) return t("Upstream error");
	return `HTTP ${status}`;
}

/**
 * 账号「现在有什么问题」，按处置优先级取一条。
 *
 * 优先级的理由：被禁用的账号根本不会被调度，要排在最前；额度耗尽比短暂限流更值得
 * 用户处理（换号或等窗口重置）；调度冷却说明此刻不能选它；最后才是「刚才失败过」。
 * 没有问题时返回 null，卡片据此完全不渲染这一行，默认状态保持干净。
 * @param account - 账号（含运行时汇总的 health）
 * @param now - 当前时间（毫秒时间戳）
 */
export function accountHealthBadge(account: Account, now = Date.now()): AccountHealthBadge | null {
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
			detail: `resets ${formatShortResetCountdown(health.exhausted_until, now) ?? "later"}`,
			hint: health.exhausted_reason ?? "",
		};
	}
	const cooldownUntil = health.cooldown_until ? Date.parse(health.cooldown_until) : Number.NaN;
	if (Number.isFinite(cooldownUntil) && cooldownUntil > now) {
		const detail = `retrying ${formatShortResetCountdown(health.cooldown_until, now) ?? "soon"}`;
		// 没有状态码的冷却是额度耗尽：这类冷却由错误正文判定（429 + insufficient credits 或
		// 周额度用尽），不是某个 HTTP 状态，所以不能按状态码取标签。
		if (health.cooldown_status === null) {
			return { tone: "warning", label: t("Quota exhausted"), detail: detail, hint: health.cooldown_reason ?? "" };
		}
		return {
			tone: health.cooldown_status === 401 || health.cooldown_status === 402 || health.cooldown_status === 403 ? "danger" : "warning",
			label: failureLabel(health.cooldown_status),
			detail: detail,
			hint: [health.cooldown_reason, health.cooldown_model ? `model ${health.cooldown_model}` : null].filter(Boolean).join(" · "),
		};
	}
	const error = health.last_error;
	if (error) {
		return {
			tone: error.status === 401 || error.status === 402 || error.status === 403 ? "danger" : "warning",
			label: failureLabel(error.status),
			detail: relativeDetailDate(error.at, now),
			hint: [error.detail, error.model ? `model ${error.model}` : null].filter(Boolean).join(" · "),
		};
	}
	return null;
}
