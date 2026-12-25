export interface RuntimeStatus {
	available: boolean;
	enabled: boolean;
	state: string;
	version: string | null;
	installed_versions: string[];
	pid: number | null;
	started_at: string | null;
	uptime_seconds: number | null;
	restart_count: number;
	last_exit_code: number | null;
	last_error: string | null;
	config_hash: string | null;
	health: string;
	operation: string | null;
}

import type { SubscriptionFailureKind } from "../../../../../../src/shared/SubscriptionFailure";
export type { SubscriptionFailureKind };

/** 账号最近一次上游失败；成功一次后服务端就清空。 */
export interface AccountLastError {
	/** 观察时间（ISO）。 */
	at: string;
	/** 上游状态码。 */
	status: number;
	/** 上游失败的语义类别；旧服务或旧载荷可能没有，界面会按状态码兜底。 */
	kind?: SubscriptionFailureKind;
	/** 上游错误摘要；供应商没给正文时为 null。 */
	detail: string | null;
	/** 本次请求的上游模型名。 */
	model: string | null;
}

/** 账号当前的限速、额度耗尽与最近错误；三个截止时间都是绝对时间，界面自己算倒计时。 */
export interface AccountHealth {
	/** 额度窗口耗尽的截止时间（ISO）；额度可用时为 null。 */
	exhausted_until: string | null;
	/** 额度耗尽原因。 */
	exhausted_reason: string | null;
	/** 调度冷却截止时间（ISO）；没有冷却时为 null。 */
	cooldown_until: string | null;
	/** 冷却原因，例如 `HTTP 429: rate limit exceeded`。 */
	cooldown_reason: string | null;
	/** 冷却对应的上游状态码；额度耗尽这类冷却为 null。 */
	cooldown_status: number | null;
	/** 冷却的失败语义类别；旧服务或旧载荷可能没有。 */
	cooldown_kind?: SubscriptionFailureKind | null;
	/** 冷却对应的上游模型名；账号级冷却为 null。 */
	cooldown_model: string | null;
	/** 最近一次上游失败。 */
	last_error: AccountLastError | null;
}

export interface Account {
	auth_index: string;
	/** 来源内账号键，仅用于托管账号匹配与兼容旧链接。 */
	key: string;
	/** 是否在回收站。 */
	trashed?: boolean;
	trashed_at?: string | null;
	provider: string;
	email: string | null;
	/** 管理员设置的显示名；展示时优先于邮箱与 label。 */
	display_name?: string | null;
	label?: string | null;
	disabled: boolean;
	weight: number | null;
	priority?: number;
	status?: string | null;
	/** 账号行保存的订阅状态；取消/未订阅时写入，正常订阅与未知状态为 null/缺省。 */
	subscription_state?: SubscriptionState | null;
	last_error?: string | null;
	refresh_failures?: number;
	rate_limit?: {
		capturedAt: string;
		limited: boolean;
		retryAfterSeconds?: number;
		headers: Record<string, string>;
	} | null;
	/** 当前的限速、额度耗尽与最近错误；卡片状态行与账号表都用它。 */
	health: AccountHealth;
	/**
	 * 消耗优先级分数（0..100）：由额度快照派生，由瓶颈窗口（最紧的一块额度窗口）决定——
	 * 瓶颈剩余额度越多、瓶颈越临近重置分数越高；新会话选号优先落在分数更高的账号上。
	 * 没有额度窗口数据时为 null。
	 */
	consumption_priority?: number | null;
	modified_at: string;
}

export interface CommandCodeAccount {
	index: number;
	label: string;
	key: string;
}

export interface QuotaWindow {
	id: string;
	label: string;
	used_percent: number | null;
	remaining_percent: number | null;
	resets_at: string | null;
}

export interface QuotaBalance {
	label: string;
	used: number;
	limit: number;
	unit: string;
}

/**
 * 供应商明确给出的订阅状态：active 表示没有安排到期取消（自动续期），
 * canceling 表示到期不续订，canceled 表示没有有效订阅。
 */
export type SubscriptionState = "active" | "canceling" | "canceled";

export interface AccountQuota {
	provider: string;
	plan: string | null;
	subscription_expires_at: string | null;
	windows: QuotaWindow[];
	balances: QuotaBalance[];
	email?: string | null;
	subscription_state?: SubscriptionState;
	fetched_at: string;
}

export interface AccountQuotaState {
	status: "idle" | "loading" | "success" | "error";
	data?: AccountQuota;
	error?: string;
}

export interface OAuthSession {
	id: string;
	provider: string;
	state: string;
	started_at: string;
	finished_at: string | null;
	exit_code: number | null;
	output: string[];
}

export interface CliProxyLogEntry {
	id: number;
	timestamp: string;
	stream: "stdout" | "stderr" | "system" | "oauth";
	message: string;
}
