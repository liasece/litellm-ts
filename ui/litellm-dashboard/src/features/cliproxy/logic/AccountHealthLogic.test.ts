import { describe, expect, it } from "vitest";
import { accountHealthBadge } from "./AccountHealthLogic";
import type { Account, AccountHealth } from "../support/CliProxyModels";

const NOW = Date.parse("2026-11-29T12:00:00Z");

/** 造一个健康账号：默认没有任何当前问题。 */
function account(health: Partial<AccountHealth> = {}, overrides: Partial<Account> = {}): Account {
	return {
		auth_index: "acc-1",
		key: "acc-1.json",
		provider: "codex",
		email: "someone@example.com",
		disabled: false,
		weight: 1,
		health: {
			exhausted_until: null,
			exhausted_reason: null,
			cooldown_until: null,
			cooldown_reason: null,
			cooldown_status: null,
			cooldown_model: null,
			last_error: null,
			...health,
		},
		modified_at: "2026-11-29T11:00:00Z",
		...overrides,
	};
}

const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();

describe("账号卡片的当前状态行", () => {
	it("没有任何问题时不给状态行，卡片保持干净", () => {
		expect(accountHealthBadge(account(), NOW)).toBeNull();
	});

	it("供应商确认未订阅时显示未订阅状态，取消续订与订阅结束用不同语气", () => {
		const canceling = accountHealthBadge(account({}, { subscription_state: "canceling" }), NOW);
		expect(canceling).toMatchObject({ tone: "warning", label: "Unsubscribed", detail: "Cancels at period end" });

		const canceled = accountHealthBadge(
			account({}, { disabled: true, status: "disabled (subscription canceled)", subscription_state: "canceled" }),
			NOW,
		);
		expect(canceled).toMatchObject({ tone: "danger", label: "Unsubscribed", detail: "No active subscription" });
	});

	it("额度快照的取消状态优先于账号行里尚未刷新的旧状态", () => {
		const badge = accountHealthBadge(account(), NOW, "canceling");
		expect(badge).toMatchObject({ tone: "warning", label: "Unsubscribed", detail: "Cancels at period end" });
	});

	it("被禁用的账号排在最前，说明原因并保留刷新错误", () => {
		const badge = accountHealthBadge(
			account(
				{ last_error: { at: iso(-60_000), status: 429, detail: "rate limit", model: "m" } },
				{
					disabled: true,
					status: "disabled (invalid grant)",
					last_error: "invalid_grant: refresh token revoked",
				},
			),
			NOW,
		);
		expect(badge?.tone).toBe("danger");
		expect(badge?.label).toBe("Disabled");
		expect(badge?.detail).toBe("disabled (invalid grant)");
		expect(badge?.hint).toBe("invalid_grant: refresh token revoked");
	});

	it("额度耗尽优先于短暂限流，并给出重置倒计时", () => {
		const badge = accountHealthBadge(
			account({
				exhausted_until: iso(3 * 60 * 60 * 1000 + 12 * 60 * 1000),
				exhausted_reason: "额度窗口已用尽（周）",
				cooldown_until: iso(30_000),
				cooldown_reason: "HTTP 429: rate limit exceeded",
				cooldown_status: 429,
				cooldown_model: "gpt-5.1-codex-max",
			}),
			NOW,
		);
		expect(badge?.tone).toBe("warning");
		expect(badge?.label).toBe("Quota exhausted");
		expect(badge?.detail).toBe("resets in 3h 12m");
		expect(badge?.hint).toBe("额度窗口已用尽（周）");
	});

	it("限流冷却带上状态、剩余时间与被限流的模型", () => {
		const badge = accountHealthBadge(
			account({
				cooldown_until: iso(2 * 60 * 1000),
				cooldown_reason: "HTTP 429: rate limit exceeded",
				cooldown_status: 429,
				cooldown_model: "gpt-5.1-codex-max",
			}),
			NOW,
		);
		expect(badge?.tone).toBe("warning");
		expect(badge?.label).toBe("Rate limited");
		expect(badge?.detail).toBe("retrying in 2m");
		expect(badge?.hint).toBe("HTTP 429: rate limit exceeded · model gpt-5.1-codex-max");
	});

	it("额度耗尽的冷却没有状态码，标签仍是额度耗尽而不是限流", () => {
		const badge = accountHealthBadge(
			// 生产形态：429 + insufficient credits 被桥接层判成额度耗尽，冷却只留原因、不带状态码。
			account({
				cooldown_until: iso(28 * 60 * 1000),
				cooldown_reason: "额度耗尽",
				last_error: { at: iso(-10_000), status: 429, detail: "insufficient credits", model: "deepseek/deepseek-v4.1-flash" },
			}),
			NOW,
		);
		expect(badge?.tone).toBe("warning");
		expect(badge?.label).toBe("Quota exhausted");
		expect(badge?.detail).toBe("retrying in 28m");
		expect(badge?.hint).toBe("额度耗尽");
	});

	it("凭证类冷却用红色，和限流区分开", () => {
		const badge = accountHealthBadge(account({ cooldown_until: iso(60_000), cooldown_reason: "HTTP 401", cooldown_status: 401 }), NOW);
		expect(badge?.tone).toBe("danger");
		expect(badge?.label).toBe("Credential error");
	});

	it("模型权限冷却用权限分类的标签，不把 403 显示成凭据错误", () => {
		const badge = accountHealthBadge(
			account({
				cooldown_until: iso(60_000),
				cooldown_reason: "HTTP 403: permission_error",
				cooldown_status: 403,
				cooldown_model: "meta/muse-ember-1.1:free",
				cooldown_kind: "permission",
			}),
			NOW,
		);
		expect(badge?.tone).toBe("danger");
		expect(badge?.label).toBe("Model unavailable");
		expect(badge?.hint).toContain("model meta/muse-ember-1.1:free");
	});

	it("冷却结束后最近错误同样按上游语义分类，而不是按 403 状态码猜", () => {
		const badge = accountHealthBadge(
			account({
				last_error: {
					at: iso(-60_000),
					status: 403,
					kind: "permission",
					detail: "permission_error: free Muse Ember 1.1 window has ended",
					model: "meta/muse-ember-1.1:free",
				},
			}),
			NOW,
		);
		expect(badge?.label).toBe("Model unavailable");
		expect(badge?.tone).toBe("danger");
		expect(badge?.hint).toContain("model meta/muse-ember-1.1:free");
	});

	it("分类由后端给出，同一个状态码可以被上游识别为另一个原因", () => {
		const badge = accountHealthBadge(
			account({
				last_error: { at: iso(-60_000), status: 403, kind: "credential", detail: "token rejected", model: "m" },
			}),
			NOW,
		);
		expect(badge?.label).toBe("Credential error");
	});

	it("冷却结束后回落到最近一次失败，并显示发生了多久", () => {
		const badge = accountHealthBadge(
			account({
				cooldown_until: iso(-30_000),
				cooldown_status: 429,
				last_error: { at: iso(-4 * 60 * 1000), status: 500, detail: "upstream unavailable", model: "gpt-5.1" },
			}),
			NOW,
		);
		expect(badge?.label).toBe("Upstream error");
		expect(badge?.detail).toBe("4 minutes ago");
		expect(badge?.hint).toBe("upstream unavailable · model gpt-5.1");
	});

	it("额度耗尽时间已过就不再显示为耗尽", () => {
		const badge = accountHealthBadge(account({ exhausted_until: iso(-60_000), exhausted_reason: "额度窗口已用尽（周）" }), NOW);
		expect(badge).toBeNull();
	});
});
