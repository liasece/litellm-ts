import { describe, expect, it } from "vitest";
import { quotaAccountRows } from "./UsageQuotaRowsLogic";

const QUOTA = {
	provider: "opencode-go",
	plan: "Go",
	subscription_expires_at: null,
	windows: [],
	balances: [],
	fetched_at: "2026-12-18T00:00:00Z",
};

describe("上游账号配额行", () => {
	it("订阅取消续订或已结束时带出未订阅状态，正常订阅不带", () => {
		const rows = quotaAccountRows({
			providers: [],
			accounts: [
				{ auth_index: "canceled", key: "canceled.json", provider: "opencode-go", email: null, weight: 1 },
				{ auth_index: "active", key: "active.json", provider: "opencode-go", email: null, weight: 1, subscription_state: "active" },
			],
			quotas: {
				canceled: {
					status: "success",
					data: {
						...QUOTA,
						windows: [{ id: "w", label: "周", remaining_percent: 50, resets_at: null }],
						subscription_state: "canceling",
					},
				},
				active: { status: "success", data: { ...QUOTA, subscription_state: "active" } },
			},
			formatUsd: (value) => `$${value}`,
		});

		expect(rows.find((row) => row.key === "account-canceled")?.subscriptionState).toBe("canceling");
		expect(rows.find((row) => row.key === "account-active")?.subscriptionState).toBe("active");
	});

	it("额度刷新失败时用账号行的取消结论，没有账号行状态时才沿用上次快照的自动续期", () => {
		const rows = quotaAccountRows({
			providers: [],
			accounts: [
				{
					auth_index: "account-canceling",
					key: "canceling.json",
					provider: "opencode-go",
					email: null,
					weight: 1,
					subscription_state: "canceling",
				},
				{ auth_index: "account-active", key: "active.json", provider: "opencode-go", email: null, weight: 1 },
			],
			quotas: {
				"account-canceling": {
					status: "error",
					data: { ...QUOTA, subscription_state: "active" },
					error: "quota request timed out",
				},
				"account-active": {
					status: "error",
					data: { ...QUOTA, subscription_state: "active" },
					error: "quota request timed out",
				},
			},
			formatUsd: (value) => `$${value}`,
		});

		expect(rows.find((row) => row.key === "account-account-canceling")?.subscriptionState).toBe("canceling");
		expect(rows.find((row) => row.key === "account-account-active")?.subscriptionState).toBe("active");
	});

	it("订阅行带出调度权重并可编辑，内置 provider key 没有权重", () => {
		const rows = quotaAccountRows({
			providers: [
				{
					id: "builtin-1",
					provider: "opencode-go",
					label: "Go key",
					models: [],
					account_kind: "pay_as_you_go",
					plan: null,
					subscription_expires_at: null,
					windows: [],
					balances: [],
					fetched_at: "2026-12-18T00:00:00Z",
				},
			],
			accounts: [
				{ auth_index: "weighted", key: "weighted.json", provider: "opencode-go", email: null, weight: 5 },
				{ auth_index: "defaulted", key: "defaulted.json", provider: "opencode-go", email: null, weight: null },
			],
			quotas: {},
			formatUsd: (value) => `$${value}`,
		});

		const builtin = rows.find((row) => row.key === "builtin-builtin-1");
		expect(builtin?.authIndex).toBeNull();
		expect(builtin?.weight).toBeNull();
		expect(builtin?.weightEditable).toBe(false);

		const weighted = rows.find((row) => row.key === "account-weighted");
		expect(weighted?.authIndex).toBe("weighted");
		expect(weighted?.weight).toBe(5);
		expect(weighted?.weightEditable).toBe(true);

		const defaulted = rows.find((row) => row.key === "account-defaulted");
		expect(defaulted?.weight).toBeNull();
		expect(defaulted?.weightEditable).toBe(true);
	});
});
