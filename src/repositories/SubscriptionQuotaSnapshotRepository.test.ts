import { SubscriptionQuotaSnapshotRepository } from "./SubscriptionQuotaSnapshotRepository";
import type { CliProxyAccountQuota } from "../cliproxy/CliProxyTypes";

/** 合法快照夹具：与额度接口响应同形。 */
const SNAPSHOT: CliProxyAccountQuota = {
	provider: "commandcode",
	plan: "GOAT",
	subscription_expires_at: null,
	windows: [{ id: "five_hour", label: "5 小时", used_percent: 90, remaining_percent: 10, resets_at: "2026-12-26T06:00:00Z" }],
	balances: [{ label: "计划额度", used: 17.5, limit: 70, unit: "USD" }],
	email: "ops@example.com",
	fetched_at: "2026-12-26T02:00:00Z",
};

/** 按 accountId 读取一行的 select 链桩。 */
function selectStub(rows: readonly unknown[]) {
	const limit = jest.fn().mockResolvedValue(rows);
	const where = jest.fn().mockReturnValue({ limit });
	const from = jest.fn().mockReturnValue({ where });
	return { db: { select: jest.fn().mockReturnValue({ from }) }, limit, where, from };
}

describe("SubscriptionQuotaSnapshotRepository", () => {
	it("upsert 按 accountId 覆盖写入整份快照", async () => {
		const onConflictDoUpdate = jest.fn().mockResolvedValue(undefined);
		const values = jest.fn().mockReturnValue({ onConflictDoUpdate });
		const db = { insert: jest.fn().mockReturnValue({ values }) };
		const repository = new SubscriptionQuotaSnapshotRepository(db as never);

		await repository.upsert("account-1", "commandcode", SNAPSHOT);

		expect(values).toHaveBeenCalledWith({ account_id: "account-1", provider: "commandcode", payload: SNAPSHOT });
		expect(onConflictDoUpdate).toHaveBeenCalledTimes(1);
	});

	it("读取返回存量快照", async () => {
		const { db } = selectStub([{ account_id: "account-1", provider: "commandcode", payload: SNAPSHOT }]);
		const repository = new SubscriptionQuotaSnapshotRepository(db as never);

		expect(await repository.get("account-1")).toEqual(SNAPSHOT);
	});

	it("没有行或 payload 形状损坏时当作没有快照", async () => {
		const empty = new SubscriptionQuotaSnapshotRepository(selectStub([]).db as never);
		expect(await empty.get("missing")).toBeUndefined();

		const broken = new SubscriptionQuotaSnapshotRepository(
			selectStub([{ account_id: "account-1", payload: { provider: "commandcode" } }]).db as never,
		);
		expect(await broken.get("account-1")).toBeUndefined();
	});
});
