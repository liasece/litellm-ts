import { ApiError } from "../../core/api/ApiError";
import { SubscriptionAccountScheduler } from "./scheduler";
import type { SubscriptionAccount } from "./types";

function account(id: string, overrides: Partial<SubscriptionAccount> = {}): SubscriptionAccount {
	return {
		id: id,
		source: "codex",
		key: `${id}.json`,

		disabled: false,
		weight: 1,
		priority: 0,
		raw: {},
		...overrides,
	};
}

it("只从最小 priority 层选账号，高层作为后备", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const primary = account("primary", { priority: 1, weight: 100 });
	const backup = account("backup", { priority: 2, weight: 1 });
	for (let index = 0; index < 10; index += 1) {
		expect(scheduler.select("codex", "", [primary, backup]).account.id).toBe("primary");
	}
	expect(scheduler.select("codex", "", [backup]).account.id).toBe("backup");
});

it("weight 0 的账号不参与调度", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const zero = account("zero", { weight: 0 });
	const active = account("active", { weight: 1 });
	for (let index = 0; index < 5; index += 1) {
		expect(scheduler.select("codex", "", [zero, active]).account.id).toBe("active");
	}
	expect(() => scheduler.select("codex", "", [zero])).toThrow(ApiError);
});

it("冷却结束后刚失败过的账号仍排在从未失败的账号之后，直到对方也有失败记录", () => {
	jest.useFakeTimers();
	try {
		jest.setSystemTime(new Date("2026-11-19T00:00:00Z"));
		const scheduler = new SubscriptionAccountScheduler();
		const first = account("first");
		const second = account("second");
		scheduler.markFailure("codex", "first", 429, 60_000);
		for (let index = 0; index < 5; index += 1) {
			expect(scheduler.select("codex", "", [first, second]).account.id).toBe("second");
		}
		// 冷却清掉、时间过去一天后仍不把流量还给失败过的账号：错误史不随时间过期，
		// 否则一次瞬时失败之后又会回到「每个请求都先撞同一个账号」的老问题。
		scheduler.markSuccess("codex", "first");
		jest.setSystemTime(new Date(Date.now() + 24 * 60 * 60 * 1000));
		expect(scheduler.select("codex", "", [first, second]).account.id).toBe("second");
		// 等 second 也失败过，整层都进入失败组，才按失败时间从远到近轮到 first。
		scheduler.markFailure("codex", "second", 429, 0);
		expect(scheduler.select("codex", "", [first, second]).account.id).toBe("first");
	} finally {
		jest.useRealTimers();
	}
});

it("从未失败过的账号优先于有失败记录的账号，高权重也抢不回流量", () => {
	jest.useFakeTimers();
	try {
		jest.setSystemTime(new Date("2026-11-19T00:00:00Z"));
		const scheduler = new SubscriptionAccountScheduler();
		const failed = account("failed", { weight: 100 });
		const clean = account("clean", { weight: 1 });
		scheduler.markFailure("codex", "failed", 429, 0);
		for (let index = 0; index < 20; index += 1) {
			expect(scheduler.select("codex", "", [failed, clean]).account.id).toBe("clean");
		}
		// 旧实现里的 5 分钟惩罚窗口到期后，失败账号会凭高权重立刻抢回流量；
		// 现在分组只看有没有失败记录，权重只在同组内分摊。
		jest.setSystemTime(new Date(Date.now() + 60 * 60 * 1000));
		for (let index = 0; index < 20; index += 1) {
			expect(scheduler.select("codex", "", [failed, clean]).account.id).toBe("clean");
		}
	} finally {
		jest.useRealTimers();
	}
});

it("从未失败过的账号优先于最近失败的账号", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const first = account("first");
	const second = account("second");
	const fresh = account("fresh");
	// retryAfter 0 只记失败时间、不设冷却：这里验证的是分组，不是冷却过滤。
	scheduler.markFailure("codex", "first", 429, 0);
	scheduler.markFailure("codex", "second", 429, 0);
	for (let index = 0; index < 5; index += 1) {
		expect(scheduler.select("codex", "", [first, second, fresh]).account.id).toBe("fresh");
	}
});

it("全部账号都刚失败过时，失败时间最远的先试", () => {
	jest.useFakeTimers();
	try {
		jest.setSystemTime(new Date("2026-11-19T00:00:00Z"));
		const scheduler = new SubscriptionAccountScheduler();
		const first = account("first");
		const second = account("second");
		const third = account("third");
		scheduler.markFailure("codex", "first", 429, 1);
		jest.setSystemTime(new Date(Date.now() + 1000));
		scheduler.markFailure("codex", "second", 429, 1);
		jest.setSystemTime(new Date(Date.now() + 1000));
		scheduler.markFailure("codex", "third", 429, 1);
		const accounts = [first, second, third];
		expect(scheduler.select("codex", "", accounts).account.id).toBe("first");
		// 再失败一次 first 就把它推到队尾，下一次轮到第二远的 second。
		scheduler.markFailure("codex", "first", 429, 1);
		expect(scheduler.select("codex", "", accounts).account.id).toBe("second");
	} finally {
		jest.useRealTimers();
	}
});

it("两个账号都失败过时选失败时间更远的，权重再高也不能插队", () => {
	jest.useFakeTimers();
	try {
		jest.setSystemTime(new Date("2026-11-19T00:00:00Z"));
		const scheduler = new SubscriptionAccountScheduler();
		const oldFailure = account("old-failure", { weight: 1 });
		const recentFailure = account("recent-failure", { weight: 100 });
		scheduler.markFailure("codex", "old-failure", 429, 0);
		jest.setSystemTime(new Date(Date.now() + 60_000));
		scheduler.markFailure("codex", "recent-failure", 429, 0);
		// 两个失败都在旧实现的 5 分钟惩罚窗口之外：旧实现会把它们当成平等的候选，
		// 由 100 比 1 的权重选中最近失败的账号；现在必须选失败时间更远的那个。
		jest.setSystemTime(new Date(Date.now() + 10 * 60 * 1000));
		for (let index = 0; index < 10; index += 1) {
			expect(scheduler.select("codex", "", [oldFailure, recentFailure]).account.id).toBe("old-failure");
		}
	} finally {
		jest.useRealTimers();
	}
});

it("失败时间相同的组内仍按权重分散，不会把流量压死在一个账号上", () => {
	jest.useFakeTimers();
	try {
		jest.setSystemTime(new Date("2026-11-19T00:00:00Z"));
		const scheduler = new SubscriptionAccountScheduler();
		const first = account("first");
		const second = account("second");
		scheduler.markFailure("codex", "first", 429, 0);
		scheduler.markFailure("codex", "second", 429, 0);
		const picked: string[] = [];
		for (let index = 0; index < 6; index += 1) {
			picked.push(scheduler.select("codex", "", [first, second]).account.id);
		}
		expect(picked.filter((id) => id === "first")).toHaveLength(3);
		expect(picked.filter((id) => id === "second")).toHaveLength(3);
	} finally {
		jest.useRealTimers();
	}
});

it("额度闸门挡住的账号不参与调度，全部被挡住时兜底放行", () => {
	const scheduler = new SubscriptionAccountScheduler({
		blocking: (source) => new Set(source === "codex" ? ["first"] : []),
	});
	const first = account("first");
	const second = account("second");
	for (let index = 0; index < 5; index += 1) {
		const selection = scheduler.select("codex", "", [first, second]);
		expect(selection.account.id).toBe("second");
		expect(selection.quotaFallback).toBeUndefined();
	}
	const blocked = new SubscriptionAccountScheduler({ blocking: () => new Set(["first", "second"]) });
	const fallback = blocked.select("codex", "", [first, second]);
	expect(fallback.quotaFallback).toBe(true);
});

it("重启后从落盘状态恢复最近失败时间", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const first = account("first");
	const second = account("second");
	scheduler.hydrateState([{ source: "codex", accountId: "first", lastFailureAt: Date.now() }]);
	for (let index = 0; index < 5; index += 1) {
		expect(scheduler.select("codex", "", [first, second]).account.id).toBe("second");
	}
	expect(scheduler.lastFailureAt("codex", "first")).toBeDefined();
});

it("全部账号冷却时返回 429", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const only = account("only");
	scheduler.markFailure("codex", "only", 429, 60_000);
	expect(() => scheduler.select("codex", "", [only])).toThrow(ApiError);
	try {
		scheduler.select("codex", "", [only]);
	} catch (error) {
		expect((error as ApiError).statusCode).toBe(429);
	}
});

it("429 只冷却被限流的模型，同账号其他模型仍可调度", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const only = account("only");
	scheduler.markFailure("opencode-go", "only", 429, 60_000, "hy4-flash-free");
	// 同一账号另一个模型不受影响：修复前按账号冷却，会把整个 Provider 拖下水
	expect(scheduler.select("opencode-go", "", [only], undefined, "deepseek-v4.1-flash").account.id).toBe("only");
	expect(() => scheduler.select("opencode-go", "", [only], undefined, "hy4-flash-free")).toThrow(ApiError);
	try {
		scheduler.select("opencode-go", "", [only], undefined, "hy4-flash-free");
	} catch (error) {
		expect((error as ApiError).statusCode).toBe(429);
		expect((error as ApiError).message).toContain("hy4-flash-free");
	}
});

it("凭证失败（401/403）仍按账号冷却，所有模型一起避开", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const only = account("only");
	scheduler.markFailure("opencode-go", "only", 401, undefined, "hy4-flash-free");
	expect(() => scheduler.select("opencode-go", "", [only], undefined, "deepseek-v4.1-flash")).toThrow(ApiError);
});

it("markSuccess 清掉该模型的冷却，其他模型冷却保持原样", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const only = account("only");
	scheduler.markFailure("opencode-go", "only", 429, 60_000, "model-a");
	scheduler.markFailure("opencode-go", "only", 429, 60_000, "model-b");
	scheduler.markSuccess("opencode-go", "only", "model-a");
	expect(scheduler.select("opencode-go", "", [only], undefined, "model-a").account.id).toBe("only");
	expect(() => scheduler.select("opencode-go", "", [only], undefined, "model-b")).toThrow(ApiError);
});

it("least-recently-used 轮流使用账号，而不是按权重反复选中同一个", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const heavy = account("heavy", { weight: 10 });
	const light = account("light", { weight: 1 });
	const third = account("third", { weight: 1 });
	// 加权轮询会一直落在 heavy；LRU 从没被用过的账号按候选顺序依次取。
	const picked: string[] = [];
	for (let index = 0; index < 3; index += 1) {
		picked.push(scheduler.select("codex", "", [heavy, light, third], undefined, undefined, "least-recently-used").account.id);
	}
	expect(picked).toEqual(["heavy", "light", "third"]);
});

it("least-recently-used 仍保留会话亲和", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const first = account("first");
	const second = account("second");
	expect(scheduler.select("codex", "session-1", [first, second], undefined, undefined, "least-recently-used").account.id).toBe("first");
	// 其他会话占用 second 后，同一会话仍应回到 first。
	expect(scheduler.select("codex", "session-2", [first, second], undefined, undefined, "least-recently-used").account.id).toBe("second");
	const again = scheduler.select("codex", "session-1", [first, second], undefined, undefined, "least-recently-used");
	expect(again.account.id).toBe("first");
	expect(again.affinity).toBe(true);
});
