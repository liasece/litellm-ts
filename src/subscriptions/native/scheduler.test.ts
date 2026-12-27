import { ApiError } from "../../core/api/ApiError";
import { DEFAULT_RECOVERY_PROBATION_MS } from "../../shared/RecoveryProbe";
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

it("没有语义类别的旧调用仍按状态码兜底：401 按账号冷却，所有模型一起避开", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const only = account("only");
	scheduler.markFailure("opencode-go", "only", 401, undefined, "hy4-flash-free");
	expect(() => scheduler.select("opencode-go", "", [only], undefined, "deepseek-v4.1-flash")).toThrow(ApiError);
});

it("分类后的 403 模型权限只冷却该模型，分类后的 401 凭据仍冷却整个账号", () => {
	const only = account("only");
	const permission = new SubscriptionAccountScheduler();
	permission.markClassifiedFailure("opencode-go", "only", 403, "permission", { model: "muse-ember-1.1-free" });
	expect(permission.cooldown("opencode-go", "only")?.kind).toBe("permission");
	expect(permission.select("opencode-go", "", [only], undefined, "subq-savant-1.4-free").account.id).toBe("only");
	expect(() => permission.select("opencode-go", "", [only], undefined, "muse-ember-1.1-free")).toThrow(ApiError);

	const credential = new SubscriptionAccountScheduler();
	credential.markClassifiedFailure("opencode-go", "only", 401, "credential", { model: "muse-ember-1.1-free" });
	expect(credential.cooldown("opencode-go", "only")?.kind).toBe("credential");
	expect(() => credential.select("opencode-go", "", [only], undefined, "subq-savant-1.4-free")).toThrow(ApiError);
});

it("地区限制的 403 可以按模型级冷却，同账号其他模型继续可调度", () => {
	const scheduler = new SubscriptionAccountScheduler();
	const only = account("only");
	// 显式指定粒度的旧入口继续可用；桥接层已按失败语义走 markClassifiedFailure。
	scheduler.markModelFailure("opencode-go", "only", 403, undefined, "muse-ember-1.1-free", "RegionError");
	expect(scheduler.select("opencode-go", "", [only], undefined, "subq-savant-1.4-free").account.id).toBe("only");
	expect(() => scheduler.select("opencode-go", "", [only], undefined, "muse-ember-1.1-free")).toThrow(ApiError);
	expect(scheduler.cooldown("opencode-go", "only")?.model).toBe("muse-ember-1.1-free");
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

it("cooldown 取账号级与各模型级里最晚结束的一条，并带上状态码与模型", () => {
	jest.useFakeTimers();
	try {
		jest.setSystemTime(new Date("2026-11-29T00:00:00Z"));
		const scheduler = new SubscriptionAccountScheduler();
		scheduler.markFailure("codex", "acc", 500, 5_000, "model-fast");
		scheduler.markFailure("codex", "acc", 429, 120_000, "model-slow");
		const cooldown = scheduler.cooldown("codex", "acc");
		expect(cooldown?.status).toBe(429);
		expect(cooldown?.model).toBe("model-slow");
		expect(cooldown?.reason).toBe("HTTP 429");
		// 账号级冷却（凭证失效）没有模型，原因里带状态码，供卡片提示语使用。
		scheduler.markFailure("codex", "credential", 401);
		const credential = scheduler.cooldown("codex", "credential");
		expect(credential?.status).toBe(401);
		expect(credential?.model).toBeUndefined();
		// 冷却到期后不再报告，避免卡片一直写着「限流中」。
		jest.setSystemTime(new Date("2026-11-29T00:10:00Z"));
		expect(scheduler.cooldown("codex", "acc")).toBeUndefined();
		expect(scheduler.cooldown("codex", "credential")).toBeUndefined();
	} finally {
		jest.useRealTimers();
	}
});

it("cooldown 不会把前缀相同的另一个账号的冷却算进来", () => {
	const scheduler = new SubscriptionAccountScheduler();
	// 账号 ID 是摘要，短 ID 可能是长 ID 的前缀；按前缀匹配会把别人的冷却显示到自己身上。
	scheduler.markFailure("codex", "abc", 429, 60_000, "model-a");
	scheduler.markFailure("codex", "abcdef", 429, 60_000, "model-b");
	expect(scheduler.cooldown("codex", "abc")?.model).toBe("model-a");
	expect(scheduler.cooldown("codex", "abcd")?.model).toBeUndefined();
});

it("同账号的迟到短退避不会缩短账号或模型的长冷却", () => {
	const scheduler = new SubscriptionAccountScheduler();
	scheduler.markExhausted("codex", "a", "额度耗尽", 3600000);
	const quota = scheduler.cooldown("codex", "a");
	scheduler.markFailure("codex", "a", 401);
	scheduler.markExhausted("codex", "a", "短暂不足", 60000);
	expect(scheduler.cooldown("codex", "a")).toEqual(quota);
	scheduler.markFailure("codex", "b", 429, 120000, "m");
	const model = scheduler.cooldown("codex", "b");
	scheduler.markFailure("codex", "b", 500, 10000, "m");
	expect(scheduler.cooldown("codex", "b")).toEqual(model);
});

describe("冷却到期后的账号恢复探针", () => {
	const MODEL = "model-recover";

	it("冷却到期先进入待验证：真实选号跳过它，并把账号 ID 带出选号结果", () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
			const scheduler = new SubscriptionAccountScheduler();
			const recovering = account("recovering");
			const healthy = account("healthy");
			// 两个账号都有失败记录，且待验证账号的失败更早：修复前它会被选成「失败时间最远」的那个。
			scheduler.markFailure("codex", "recovering", 429, 60_000, MODEL);
			jest.setSystemTime(new Date(Date.now() + 1000));
			scheduler.markFailure("codex", "healthy", 429, 0, MODEL);
			jest.setSystemTime(new Date(Date.now() + 60_000));

			const selection = scheduler.select("codex", "", [recovering, healthy], undefined, MODEL);
			expect(selection.account.id).toBe("healthy");
			expect(selection.pendingVerification).toEqual(["recovering"]);
		} finally {
			jest.useRealTimers();
		}
	});

	it("排除待验证账号后无人可用时 fail-open：放回候选，不再要求探针", () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
			const scheduler = new SubscriptionAccountScheduler();
			const only = account("only");
			scheduler.markFailure("codex", "only", 429, 60_000, MODEL);
			jest.setSystemTime(new Date(Date.now() + 60_001));

			const first = scheduler.select("codex", "", [only], undefined, MODEL);
			expect(first.account.id).toBe("only");
			// 不把账号交给探针：否则这个模型只剩一个账号时，每次请求都会先排除它再放回。
			expect(first.pendingVerification).toBeUndefined();
			// 后续请求也不能被这轮待验证永久挡住。
			expect(scheduler.select("codex", "", [only], undefined, MODEL).account.id).toBe("only");
		} finally {
			jest.useRealTimers();
		}
	});

	it("探针通过后清掉冷却与待验证，账号立刻回到轮转", () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
			const scheduler = new SubscriptionAccountScheduler();
			const recovering = account("recovering");
			const plain = account("plain");
			scheduler.markFailure("codex", "recovering", 429, 60_000, MODEL);
			jest.setSystemTime(new Date(Date.now() + 60_001));
			expect(scheduler.select("codex", "", [recovering, plain], undefined, MODEL).pendingVerification).toEqual(["recovering"]);

			// 探针成功的回写：真实成功一次就说明账号恢复了。
			scheduler.markSuccess("codex", "recovering", MODEL);
			const after = scheduler.select("codex", "", [recovering, plain], undefined, MODEL);
			expect(after.pendingVerification).toBeUndefined();
			expect(scheduler.cooldown("codex", "recovering")).toBeUndefined();
			expect(scheduler.select("codex", "", [recovering], undefined, MODEL).account.id).toBe("recovering");
		} finally {
			jest.useRealTimers();
		}
	});

	it("连续构造失败只延后探测，仍有后备就不放行，最后选择不受影响", () => {
		jest.useFakeTimers();
		try {
			const scheduler = new SubscriptionAccountScheduler();
			const recovering = account("recovering");
			const select = () => scheduler.selectForRequest("codex", "", [recovering], () => true, { model: MODEL });
			scheduler.markFailure("codex", "recovering", 429, 60_000, MODEL);
			jest.setSystemTime(Date.now() + 60_001);
			for (let attempt = 0; attempt < 4; attempt += 1) {
				expect(select()).toEqual({ account: undefined, pendingVerification: ["recovering"] });
				scheduler.deferRecoveryProbe("codex", recovering.id, MODEL);
				expect(select()).toEqual({ account: undefined, pendingVerification: [] });
				jest.setSystemTime(Date.now() + DEFAULT_RECOVERY_PROBATION_MS);
			}
			expect(scheduler.select("codex", "", [recovering], undefined, MODEL).account).toBe(recovering);
			expect(select().account).toBeUndefined();
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("消耗优先级分档", () => {
	it("新会话优先落在分档更高的账号上，同档内仍按权重分摊", () => {
		// high=档0、mid=档1、low=档2；三个账号权重相同，档0 应拿走全部新会话。
		const bands = new Map<string, number>([
			["high", 0],
			["mid", 1],
			["low", 2],
		]);
		const scheduler = new SubscriptionAccountScheduler({
			consumptionBand: (_source, accountId) => bands.get(accountId) ?? 1,
		});
		const accounts = [account("low"), account("mid"), account("high")];
		for (let index = 0; index < 6; index += 1) {
			expect(scheduler.select("codex", "", accounts).account.id).toBe("high");
		}
	});

	it("高分档账号被排除（冷却/额度挡住）时自然落到下一档", () => {
		const bands = new Map<string, number>([
			["high", 0],
			["mid", 1],
		]);
		const scheduler = new SubscriptionAccountScheduler({
			consumptionBand: (_source, accountId) => bands.get(accountId) ?? 1,
		});
		const high = account("high");
		const mid = account("mid");
		// 排除 high 后，新会话应落在 mid。
		expect(scheduler.select("codex", "", [high, mid], new Set(["high"])).account.id).toBe("mid");
	});

	it("会话亲和优先于消耗优先级：已钉在低档账号的会话不因高分档恢复而迁走", () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-25T00:00:00Z"));
			const bands = new Map<string, number>([
				["high", 0],
				["low", 2],
			]);
			const scheduler = new SubscriptionAccountScheduler({
				consumptionBand: (_source, accountId) => bands.get(accountId) ?? 1,
			});
			const high = account("high");
			const low = account("low");
			// high 冷却中：会话只能落到 low，并把亲和钉在 low 上。
			scheduler.markFailure("codex", "high", 429, 60_000);
			const first = scheduler.select("codex", "session-1", [high, low]);
			expect(first.account.id).toBe("low");
			// high 恢复后，同一会话仍留在 low——亲和优先于消耗优先级。
			scheduler.markSuccess("codex", "high");
			const again = scheduler.select("codex", "session-1", [high, low]);
			expect(again.account.id).toBe("low");
			expect(again.affinity).toBe(true);
			// 新会话没有亲和，才优先落在高分档的 high 上；此时 low 也有失败记录，
			// 错误史分组不会把刚被选过的 low 排到 high 前面。
			scheduler.markFailure("codex", "low", 429, 0);
			expect(scheduler.select("codex", "", [high, low]).account.id).toBe("high");
		} finally {
			jest.useRealTimers();
		}
	});

	it("没有注入分档钩子时行为不变：仍按权重平滑轮询", () => {
		const scheduler = new SubscriptionAccountScheduler();
		const first = account("first", { weight: 1 });
		const second = account("second", { weight: 1 });
		const picked = new Set<string>();
		for (let index = 0; index < 4; index += 1) {
			picked.add(scheduler.select("codex", "", [first, second]).account.id);
		}
		expect(picked.size).toBe(2);
	});
});
