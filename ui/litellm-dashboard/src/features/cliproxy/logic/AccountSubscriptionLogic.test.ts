import { describe, expect, it } from "vitest";
import type { Account, AccountQuotaState, SubscriptionState } from "../support/CliProxyModels";
import { effectiveSubscriptionState, subscriptionRenewalLabel, subscriptionStateNeedsAccountRefresh } from "./AccountSubscriptionLogic";

/** 造一个只关心订阅状态的账号；其余字段用最小合法值。 */
function account(subscriptionState?: SubscriptionState | null): Account {
	return {
		auth_index: "acc-1",
		key: "acc-1.json",
		provider: "commandcode",
		email: "someone@example.com",
		disabled: false,
		weight: 1,
		subscription_state: subscriptionState,
		health: {
			exhausted_until: null,
			exhausted_reason: null,
			cooldown_until: null,
			cooldown_reason: null,
			cooldown_status: null,
			cooldown_model: null,
			last_error: null,
		},
		modified_at: "2026-12-22T10:00:00Z",
	};
}

/** 造一个额度快照；只填订阅状态与展示所需的空额度。 */
function quota(subscriptionState: SubscriptionState): AccountQuotaState {
	return {
		status: "success",
		data: {
			provider: "commandcode",
			plan: "GOAT",
			subscription_expires_at: null,
			windows: [],
			balances: [],
			subscription_state: subscriptionState,
			fetched_at: "2026-12-22T10:00:00Z",
		},
	};
}

describe("订阅账号的自动续期状态", () => {
	it("供应商确认有效且未安排取消时显示自动续期，取消续订时显示到期不续订", () => {
		expect(subscriptionRenewalLabel("active")).toBe("Auto-renews");
		expect(subscriptionRenewalLabel("canceling")).toBe("Cancels at period end");
	});

	it("未订阅和未知状态不形成续订行，避免与未订阅提示重复", () => {
		expect(subscriptionRenewalLabel("canceled")).toBeNull();
		expect(subscriptionRenewalLabel(null)).toBeNull();
		expect(subscriptionRenewalLabel(undefined)).toBeNull();
	});

	it("额度快照优先于账号行缓存，快照缺失时退回账号行", () => {
		expect(effectiveSubscriptionState(account("canceling"), quota("active"))).toBe("active");
		expect(effectiveSubscriptionState(account("canceling"))).toBe("canceling");
		expect(effectiveSubscriptionState(account(null), { status: "idle" })).toBeNull();
	});

	it("额度失败时账号行的取消结论优先于旧快照，加载中仍可沿用上次的自动续期", () => {
		expect(effectiveSubscriptionState(account("canceling"), { ...quota("active"), status: "error" })).toBe("canceling");
		expect(effectiveSubscriptionState(account(null), { ...quota("active"), status: "loading" })).toBe("active");
	});

	it("取消、未订阅或续订恢复时才重取账号列表，普通自动续期不重复请求", () => {
		expect(subscriptionStateNeedsAccountRefresh("canceling", null)).toBe(true);
		expect(subscriptionStateNeedsAccountRefresh("canceled", "canceling")).toBe(true);
		expect(subscriptionStateNeedsAccountRefresh("active", "canceling")).toBe(true);
		expect(subscriptionStateNeedsAccountRefresh("active", "canceled")).toBe(true);
		expect(subscriptionStateNeedsAccountRefresh("active", null)).toBe(false);
		expect(subscriptionStateNeedsAccountRefresh("canceled", "canceled")).toBe(false);
	});
});
