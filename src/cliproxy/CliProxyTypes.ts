import { hostedProvider } from "../subscriptions/SubscriptionProviders";
import type { SubscriptionRateLimitSnapshot } from "../subscriptions/native/types";
import type { SubscriptionFailureKind } from "../shared/SubscriptionFailure";
import type { SubscriptionBillingState } from "../types/subscriptionSource";

/**
 * 判断部署是否由托管订阅运行时承载。
 *
 * 升级排空时要按这个判据把流量从 CLIProxy 上摘下来，所以判定必须与 ProviderRegistry
 * 选 provider 的规则一致：显式 custom_llm_provider 优先，其次看模型名前缀。
 * @param params - deployment 的 litellm_params
 */
export function isCliProxyDeploymentParams(params: { model?: unknown; custom_llm_provider?: unknown }): boolean {
	return hostedProvider(params) !== undefined;
}
export const CLIPROXY_CONFIG_PARAM = "cliproxy_settings";
export const CLIPROXY_DEFAULT_PORT = 8317;

/**
 *
 */
export type CliProxyProcessState = "unavailable" | "stopped" | "starting" | "running" | "degraded" | "stopping" | "updating" | "crash_loop";

/**
 *
 */
export interface CliProxyStoredSettings {
	/**
	 *
	 */
	readonly enabled: boolean;
	/**
	 * User-owned CLIProxy YAML fragment. LiteLLM adds the listener, auth directory,
	 * internal API key and management isolation fields when projecting the file.
	 */
	readonly config_yaml: string;
}

/**
 *
 */
export interface CliProxyRuntimeStatus {
	/**
	 *
	 */
	readonly available: boolean;
	/**
	 *
	 */
	readonly engine?: "subscriptions" | null;
	/**
	 *
	 */
	readonly enabled: boolean;
	/**
	 *
	 */
	readonly state: CliProxyProcessState;
	/**
	 *
	 */
	readonly version: string | null;
	/**
	 *
	 */
	readonly installed_versions: string[];
	/**
	 *
	 */
	readonly pid: number | null;
	/**
	 *
	 */
	readonly started_at: string | null;
	/**
	 *
	 */
	readonly uptime_seconds: number | null;
	/**
	 *
	 */
	readonly restart_count: number;
	/**
	 *
	 */
	readonly last_exit_code: number | null;
	/**
	 *
	 */
	readonly last_error: string | null;
	/**
	 *
	 */
	readonly config_hash: string | null;
	/**
	 *
	 */
	readonly health: "healthy" | "unhealthy" | "unknown";
	/**
	 * 是否处于升级前的降级/排空阶段（此时新请求不再进入 CLIProxy）。
	 */
	readonly draining: boolean;
	/**
	 * 当前在途的 CLIProxy 请求数，排空等待它归零。
	 */
	readonly in_flight_requests: number;
	/**
	 *
	 */
	readonly operation: string | null;
}

/** Public release metadata used by the managed update UI. */
export interface CliProxyLogEntry {
	/**
	 *
	 */
	readonly id: number;
	/**
	 *
	 */
	readonly timestamp: string;
	/**
	 *
	 */
	readonly stream: "stdout" | "stderr" | "system" | "oauth";
	/**
	 *
	 */
	readonly message: string;
}

/**
 * 账号当前的一次上游失败：管理面用它回答「刚才为什么失败」。
 *
 * 只描述最近一次真实上游响应，成功一次就清掉——卡片上的「当前的错误」不该在账号
 * 已经恢复正常后继续挂着。历史仍可在 Logs 里按账号查。
 */
export interface CliProxyAccountLastError {
	/** 观察时间（ISO）。 */
	readonly at: string;
	/** 上游状态码。 */
	readonly status: number;
	/** 上游失败的语义类别；界面据此显示原因，不对 403 一刀切。 */
	readonly kind: SubscriptionFailureKind;
	/** 上游错误摘要；供应商没给正文时为空。 */
	readonly detail: string | null;
	/** 本次请求的上游模型名。 */
	readonly model: string | null;
}

/**
 * 账号当前的运行状态：额度耗尽、调度冷却与最近一次错误。
 *
 * 三个截止时间都是绝对时间，界面自己算倒计时；原因字段直接来自运行时，界面只展示
 * 不解析，避免文案和调度逻辑各自维护一套判断。
 */
export interface CliProxyAccountHealth {
	/** 额度窗口耗尽的截止时间（ISO）；额度可用时为空。 */
	readonly exhausted_until: string | null;
	/** 额度耗尽原因，例如 `额度窗口已用尽（周）`。 */
	readonly exhausted_reason: string | null;
	/** 调度冷却截止时间（ISO）；没有冷却时为空。 */
	readonly cooldown_until: string | null;
	/** 冷却原因，例如 `HTTP 429: rate limit exceeded`。 */
	readonly cooldown_reason: string | null;
	/** 冷却对应的上游状态码；额度耗尽这类冷却为空。 */
	readonly cooldown_status: number | null;
	/** 冷却的失败语义类别；没有冷却或旧数据时为空。 */
	readonly cooldown_kind: SubscriptionFailureKind | null;
	/** 冷却对应的上游模型名；账号级冷却为空。 */
	readonly cooldown_model: string | null;
	/** 最近一次上游失败；成功后清空。 */
	readonly last_error: CliProxyAccountLastError | null;
}

/**
 *
 */
export interface CliProxyAccountSummary {
	/**
	 * 稳定账号 ID；管理面按它操作账号。
	 */
	readonly auth_index: string;
	/**
	 * 来源内账号键（沿用旧 auth 文件名），仅用于兼容旧链接与托管账号匹配。
	 */
	readonly key: string;
	/**
	 * 是否在回收站。
	 */
	readonly trashed: boolean;
	/**
	 * 回收站时间（ISO）；未回收为 null。
	 */
	readonly trashed_at: string | null;
	/**
	 *
	 */
	readonly provider: string;
	/**
	 *
	 */
	readonly email: string | null;
	/**
	 * 管理员设置的账号显示名；展示时优先于邮箱与 label。
	 */
	readonly display_name: string | null;
	/**
	 * 管理面自定义的账号标签；Key 型账号通常只有标签没有邮箱。
	 */
	readonly label: string | null;
	/**
	 *
	 */
	readonly disabled: boolean;
	/**
	 *
	 */
	readonly weight: number | null;
	/**
	 *
	 */
	readonly priority: number;
	/**
	 *
	 */
	readonly status: string | null;
	/**
	 *
	 */
	readonly last_error: string | null;
	/**
	 * 账号行保存的订阅状态；取消续订或未订阅时写入，正常订阅与未知状态为 null。
	 */
	readonly subscription_state?: SubscriptionBillingState | null;
	/**
	 *
	 */
	readonly refresh_failures: number;
	/**
	 *
	 */
	readonly rate_limit: SubscriptionRateLimitSnapshot | null;
	/**
	 * 当前的限速、额度耗尽与最近错误；见 {@link CliProxyAccountHealth}。
	 */
	readonly health: CliProxyAccountHealth;
	/**
	 * 消耗优先级分数（0..100）：由额度快照派生，由瓶颈窗口（最紧的一块额度窗口）决定——
	 * 瓶颈剩余额度越多、瓶颈越临近重置分数越高；新会话选号优先落在分数更高的账号上。
	 * 没有额度窗口数据时为 null。
	 * 见 `subscriptions/native/quota/consumptionPriority`。
	 */
	readonly consumption_priority: number | null;
	/**
	 *
	 */
	readonly modified_at: string;
}

/**
 *
 */
export interface CliProxyQuotaWindow {
	/**
	 *
	 */
	readonly id: string;
	/**
	 *
	 */
	readonly label: string;
	/**
	 *
	 */
	readonly used_percent: number | null;
	/**
	 *
	 */
	readonly remaining_percent: number | null;
	/**
	 *
	 */
	readonly resets_at: string | null;
}

/**
 *
 */
export interface CliProxyQuotaBalance {
	/**
	 *
	 */
	readonly label: string;
	/**
	 *
	 */
	readonly used: number;
	/**
	 *
	 */
	readonly limit: number;
	/**
	 *
	 */
	readonly unit: string;
}

/** Safe, provider-neutral quota data returned to the LiteLLM dashboard. */
export interface CliProxyAccountQuota {
	/**
	 *
	 */
	readonly provider: string;
	/**
	 *
	 */
	readonly plan: string | null;
	/**
	 *
	 */
	readonly subscription_expires_at: string | null;
	/**
	 *
	 */
	readonly windows: CliProxyQuotaWindow[];
	/**
	 *
	 */
	readonly balances: CliProxyQuotaBalance[];
	/**
	 * 额度接口返回的账号邮箱；仅部分 Key 型 Provider（当前为 CommandCode）提供。
	 */
	readonly email?: string | null;
	/**
	 * 供应商明确给出的订阅状态；CommandCode / OpenCode Go 提供。
	 * active 表示没有安排到期取消（自动续期），canceling 表示到期不续订。
	 */
	readonly subscription_state?: SubscriptionBillingState;
	/**
	 *
	 */
	readonly fetched_at: string;
}

/**
 *
 */
export type CliProxyOAuthProvider = "codex-device" | "codex" | "claude" | "antigravity" | "kimi" | "xai" | "deveco";

/**
 *
 */
export interface CliProxyOAuthSession {
	/**
	 *
	 */
	readonly id: string;
	/**
	 *
	 */
	readonly provider: CliProxyOAuthProvider;
	/**
	 *
	 */
	readonly state: "running" | "succeeded" | "failed" | "cancelled";
	/**
	 *
	 */
	readonly started_at: string;
	/**
	 *
	 */
	readonly finished_at: string | null;
	/**
	 *
	 */
	readonly exit_code: number | null;
	/**
	 *
	 */
	readonly output: string[];
}
