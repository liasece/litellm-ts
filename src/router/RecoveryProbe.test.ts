/**
 * 冷却到期恢复探针的测试。
 *
 * 覆盖两层：CooldownManager 的待验证状态机（纯时间戳，用假时钟推进），以及 Router
 * 选路时「扣住待验证目标、同时起一个后台探针」的行为（真实 fetch mock，验证探针请求体
 * 与不阻塞真实请求）。
 */
import { CooldownManager } from "./CooldownManager";
import { Router } from "./Router";
import { installMockFetch, mkDeployment, okResponse } from "./RouterTestHelpers";
import { RoutingStrategyName } from "../types/router";
import { RECOVERY_PROBE_PROMPT } from "../shared/RecoveryProbe";

describe("CooldownManager 待验证状态机", () => {
	let manager: CooldownManager;

	beforeEach(() => {
		jest.useFakeTimers();
		jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
		manager = new CooldownManager();
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	it("冷却到期后进入待验证，而不是直接放行", () => {
		manager.markFailed("dep-a", 1000, 500, "HTTP 500");
		expect(manager.isInCooldown("dep-a")).toBe(true);
		jest.advanceTimersByTime(1001);
		expect(manager.isInCooldown("dep-a")).toBe(false);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
	});

	it("待验证超时只允许再探测，不自动放行", () => {
		manager.markFailed("dep-a", 1000, 500, "HTTP 500");
		jest.advanceTimersByTime(1001);
		expect(manager.isInCooldown("dep-a")).toBe(false);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
		expect(manager.beginProbe("dep-a")).toBeDefined();
		jest.advanceTimersByTime(30_001);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
		expect(manager.beginProbe("dep-a")).toBeDefined();
	});

	it("同一目标同一时刻只允许一个探针在飞", () => {
		manager.markFailed("dep-a", 1000, 500, "HTTP 500");
		jest.advanceTimersByTime(1001);
		expect(manager.isInCooldown("dep-a")).toBe(false);
		expect(manager.beginProbe("dep-a")).toBeDefined();
		expect(manager.beginProbe("dep-a")).toBeUndefined();
	});

	it("探针通过后目标立刻回到轮转", () => {
		manager.markFailed("dep-a", 1000, 500, "HTTP 500");
		jest.advanceTimersByTime(1001);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
		manager.completeRecovery("dep-a", manager.beginProbe("dep-a")!);
		expect(manager.isRecoveryPending("dep-a")).toBe(false);
		expect(manager.isInCooldown("dep-a")).toBe(false);
	});

	it("探针失败按上一轮冷却翻倍并重新冷却", () => {
		manager.markFailed("dep-a", 1000, 500, "HTTP 500");
		jest.advanceTimersByTime(1001);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
		const next = manager.failRecovery("dep-a", 503, "HTTP 503", manager.beginProbe("dep-a")!);
		expect(next).toBe(2000);
		expect(manager.isInCooldown("dep-a")).toBe(true);
		expect(manager.getRemainingCooldown("dep-a")).toBeGreaterThan(1900);
	});

	it("探针构造失败后退避，到期仍需验证", () => {
		manager.markFailed("dep-a", 1000);
		jest.advanceTimersByTime(1001);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
		manager.abortProbe("dep-a", manager.beginProbe("dep-a")!);
		expect(manager.isInCooldown("dep-a")).toBe(true);
		jest.advanceTimersByTime(2001);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
	});

	it("clearCooldown 同时清掉待验证登记", () => {
		manager.markFailed("dep-a", 1000, 500, "HTTP 500");
		jest.advanceTimersByTime(1001);
		expect(manager.isRecoveryPending("dep-a")).toBe(true);
		manager.clearCooldown("dep-a");
		expect(manager.isRecoveryPending("dep-a")).toBe(false);
	});
});

describe("Router 冷却到期时的选路与探针", () => {
	let mockFetch: jest.Mock;

	beforeEach(() => {
		mockFetch = installMockFetch();
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	/**
	 * 读取 fetch 收到的 JSON 请求体。
	 * @param call - mock.calls 的一条记录
	 */
	function sentBody(call: unknown[] | undefined): Record<string, unknown> {
		return JSON.parse(String((call?.[1] as { body?: unknown } | undefined)?.body ?? "{}")) as Record<string, unknown>;
	}

	/**
	 * 让冷却到期，进入待验证窗口。
	 * @param router - 目标 Router
	 * @param key - deployment key
	 */
	function expireCooldown(router: Router, key: string): void {
		const manager = (router as unknown as { _cooldownManager: CooldownManager })._cooldownManager;
		manager.markFailed(key, 1, 500, "HTTP 500");
		const deadline = Date.now() + 5;
		while (Date.now() < deadline) {
			// 冷却 1ms，等到它过期即可；不阻塞事件循环。
		}
	}

	it("还有其它可用目标时扣住待验证目标，并只发一个后台探针", async () => {
		mockFetch.mockResolvedValue(okResponse({ id: "x", choices: [{ message: { content: "1" } }] }));
		const router = new Router({
			model_list: [
				mkDeployment("gpt-4", "gpt-4", { model_info: { id: "dep-a" } }),
				mkDeployment("gpt-4", "gpt-4", { model_info: { id: "dep-b" } }),
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		expireCooldown(router, "dep-a");
		const spy = jest.spyOn(router, "probeDeployment");

		const available = router.getAvailableDeployment("gpt-4");
		expect(available?.deployment.model_info?.["id"]).toBe("dep-b");
		await Promise.resolve();
		await Promise.resolve();
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[0]).toBe("dep-a");
		expect(spy.mock.calls[0]?.[1]).toEqual({ prompt: RECOVERY_PROBE_PROMPT });
	});

	it("探针请求带输出上限且不带思考字段", async () => {
		mockFetch.mockResolvedValue(okResponse({ id: "x", choices: [{ message: { content: "1" } }] }));
		const router = new Router({
			model_list: [
				mkDeployment("gpt-4", "gpt-4", {
					model_info: { id: "dep-a" },
					litellm_params: { model: "gpt-4", api_key: "test-key", thinking: { type: "disabled" } },
				}),
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		await router.probeDeployment("dep-a", { prompt: RECOVERY_PROBE_PROMPT });
		const body = sentBody(mockFetch.mock.calls[0]);
		expect(body["max_tokens"]).toBe(16);
		// 模型可能不接受「关闭思考」，探针必须摘掉这类字段，否则会把健康目标误判成不健康。
		expect(body["thinking"]).toBeUndefined();
		expect(JSON.stringify(body)).toContain(RECOVERY_PROBE_PROMPT);
	});

	it("全员待验证时放回轮转，同时仍然探针", async () => {
		const router = new Router({
			model_list: [mkDeployment("gpt-4", "gpt-4", { model_info: { id: "dep-a" } })],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		expireCooldown(router, "dep-a");
		const spy = jest.spyOn(router, "probeDeployment").mockResolvedValue({
			model_id: "dep-a",
			model_name: "gpt-4",
			status: "healthy",
			checked_at: new Date().toISOString(),
			latency_ms: 1,
		});
		const available = router.getAvailableDeployment("gpt-4");
		// 放行是为了不让整组没有部署，但这一刻最需要结论，探针照样要发。
		expect(available?.deployment.model_info?.["id"]).toBe("dep-a");
		await Promise.resolve();
		await Promise.resolve();
		expect(spy).toHaveBeenCalledTimes(1);
	});

	it("探针返回 5xx 时重新冷却目标", async () => {
		mockFetch.mockResolvedValue(new Response("{}", { status: 503 }));
		const router = new Router({
			model_list: [
				mkDeployment("gpt-4", "gpt-4", { model_info: { id: "dep-a" } }),
				mkDeployment("gpt-4", "gpt-4", { model_info: { id: "dep-b" } }),
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		expireCooldown(router, "dep-a");
		const manager = (router as unknown as { _cooldownManager: CooldownManager })._cooldownManager;
		router.getAvailableDeployment("gpt-4");
		for (let i = 0; i < 20 && !manager.isInCooldown("dep-a"); i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(manager.isInCooldown("dep-a")).toBe(true);
	});

	it("探针被 400 拒绝时不能恢复真实流量", async () => {
		mockFetch.mockResolvedValue(new Response(JSON.stringify({ error: "invalid params" }), { status: 400 }));
		const router = new Router({
			model_list: [
				mkDeployment("gpt-4", "gpt-4", { model_info: { id: "dep-a" } }),
				mkDeployment("gpt-4", "gpt-4", { model_info: { id: "dep-b" } }),
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		expireCooldown(router, "dep-a");
		const manager = (router as unknown as { _cooldownManager: CooldownManager })._cooldownManager;
		router.getAvailableDeployment("gpt-4");
		for (let i = 0; i < 20 && manager.isRecoveryPending("dep-a"); i += 1) {
			await new Promise((resolve) => setTimeout(resolve, 1));
		}
		expect(manager.isInCooldown("dep-a")).toBe(true);
		expect(manager.isRecoveryPending("dep-a")).toBe(false);
	});
});
