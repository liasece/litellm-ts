/**
 * 消耗优先级评分与注册表的单元测试。
 *
 * 验证三件事：
 * 1. 评分口径——剩余额度越多、窗口越临近重置、越宽裕的账号分数越高；
 * 2. 没有额度窗口数据时返回 null（不知道，不按 0 处理）；
 * 3. 注册表只被成功快照刷新，拉取失败（error）不动已有分数。
 */

import { ConsumptionPriorityRegistry, consumptionBandForScore, consumptionPriorityScore, RESET_URGENCY_HOURS } from "./consumptionPriority";
import type { SubscriptionQuotaSnapshot } from "../types";

/** 固定基准时间，避免依赖真实时钟。 */
const NOW = Date.parse("2026-12-25T00:00:00Z");

/**
 * 构造额度快照。
 * @param windows - 窗口列表
 * @param extra - 其他字段
 */
function snapshot(
	windows: readonly { name: string; remainingFraction?: number; resetTime?: string }[],
	extra: Partial<SubscriptionQuotaSnapshot> = {},
): SubscriptionQuotaSnapshot {
	return { windows: windows, fetchedAt: new Date(NOW).toISOString(), ...extra };
}

/** 相对基准时间偏移若干小时后的 ISO 时间。 */
function hoursFromNow(hours: number): string {
	return new Date(NOW + hours * 60 * 60 * 1000).toISOString();
}

/** 评分输入：分数函数只读剩余比例与重置时间，这里不带窗口名。 */
function win(remainingFraction: number | undefined, resetTime?: string): { remainingFraction?: number; resetTime?: string } {
	return { remainingFraction, resetTime };
}

describe("consumptionPriorityScore", () => {
	it("剩余额度越多分数越高", () => {
		const low = consumptionPriorityScore([win(0.2)], NOW);
		const high = consumptionPriorityScore([win(0.9)], NOW);
		expect(high).toBeGreaterThan(low!);
	});

	it("同样宽裕时，越临近重置分数越高", () => {
		const far = consumptionPriorityScore([win(0.8, hoursFromNow(RESET_URGENCY_HOURS))], NOW);
		const near = consumptionPriorityScore([win(0.8, hoursFromNow(1))], NOW);
		expect(near).toBeGreaterThan(far!);
	});

	it("满额度且即将重置得满分", () => {
		const score = consumptionPriorityScore([win(1, hoursFromNow(0.5))], NOW);
		expect(score).toBe(100);
	});

	it("快用空的账号即使临近重置也只有低分，不会把新会话引过去", () => {
		const score = consumptionPriorityScore([win(0.05, hoursFromNow(0.5))], NOW);
		expect(score).not.toBeNull();
		expect(score!).toBeLessThan(30);
	});

	it("多窗口取最宽裕的窗口，临近重置的加成看所有窗口里最大的", () => {
		const score = consumptionPriorityScore([win(0.9, hoursFromNow(2)), win(0.4, hoursFromNow(100))], NOW);
		// headroom 取 0.9，stake 取 0.9 × 临近重置的加成；高于只看 weekly 的分数。
		const weeklyOnly = consumptionPriorityScore([win(0.4, hoursFromNow(100))], NOW);
		expect(score).toBeGreaterThan(weeklyOnly!);
	});

	it("没有任何窗口剩余数据时返回 null，而不是 0", () => {
		expect(consumptionPriorityScore([], NOW)).toBeNull();
		expect(consumptionPriorityScore([win(undefined)], NOW)).toBeNull();
	});

	it("剩余比例被夹进 0..1，非法值不影响分数", () => {
		const over = consumptionPriorityScore([win(5)], NOW);
		expect(over).toBe(100);
		const negative = consumptionPriorityScore([win(-1)], NOW);
		expect(negative).toBe(0);
	});
});

describe("consumptionBandForScore", () => {
	it("按阈值分档，null 按中档（中性）", () => {
		expect(consumptionBandForScore(null)).toBe(1);
		expect(consumptionBandForScore(80)).toBe(0);
		expect(consumptionBandForScore(45)).toBe(1);
		expect(consumptionBandForScore(10)).toBe(2);
	});
});

describe("ConsumptionPriorityRegistry", () => {
	it("成功快照刷新分数，调度分档随之变化", () => {
		const registry = new ConsumptionPriorityRegistry();
		registry.applySnapshot("codex", "a", snapshot([{ name: "weekly", remainingFraction: 0.9, resetTime: hoursFromNow(1) }]), NOW);
		expect(registry.score("codex", "a")).toBe(100);
		expect(registry.band("codex", "a")).toBe(0);
	});

	it("拉取失败（error）不动已有分数", () => {
		const registry = new ConsumptionPriorityRegistry();
		registry.applySnapshot("codex", "a", snapshot([{ name: "weekly", remainingFraction: 0.9 }]), NOW);
		const before = registry.score("codex", "a");
		registry.applySnapshot("codex", "a", snapshot([], { error: "upstream 500" }), NOW);
		expect(registry.score("codex", "a")).toBe(before);
	});

	it("成功但没有窗口数据时清掉旧分数，按中性处理", () => {
		const registry = new ConsumptionPriorityRegistry();
		registry.applySnapshot("codex", "a", snapshot([{ name: "weekly", remainingFraction: 0.9 }]), NOW);
		expect(registry.score("codex", "a")).not.toBeNull();
		registry.applySnapshot("codex", "a", snapshot([]), NOW);
		expect(registry.score("codex", "a")).toBeNull();
		expect(registry.band("codex", "a")).toBe(1);
	});

	it("账号被移除后分数清空", () => {
		const registry = new ConsumptionPriorityRegistry();
		registry.applySnapshot("codex", "a", snapshot([{ name: "weekly", remainingFraction: 0.9 }]), NOW);
		registry.remove("codex", "a");
		expect(registry.score("codex", "a")).toBeNull();
		expect(registry.band("codex", "a")).toBe(1);
	});

	it("不同来源的同名账号互不影响", () => {
		const registry = new ConsumptionPriorityRegistry();
		registry.applySnapshot("codex", "shared", snapshot([{ name: "weekly", remainingFraction: 0.9 }]), NOW);
		registry.applySnapshot("claude", "shared", snapshot([{ name: "weekly", remainingFraction: 0.1 }]), NOW);
		expect(registry.score("codex", "shared")).toBeGreaterThan(registry.score("claude", "shared")!);
	});
});
