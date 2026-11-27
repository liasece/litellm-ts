/**
 * 别名目标分配与会话亲和的回归测试。
 *
 * 这里验证的是可观察行为：同一会话固定落在同一目标、不同会话被摊开、
 * 时段窗口优先于分配规则、没有请求作用域时退回配置顺序。
 * 分配状态必须跨请求存活，否则「均衡」会退化成每个请求都从第一个目标开始。
 */
import { FallbackHandler } from "./FallbackHandler";
import { Router } from "./Router";
import { RoutingStrategyName } from "../types/router";
import { SessionAffinityAliasAllocator } from "./AliasTargetAllocation";
import { currentRequestAliasAllocation, runWithRequestRoutingContext } from "./RequestRoutingContext";
import {
	DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
	MODEL_GROUP_ALIAS_ALLOCATIONS,
	getModelGroupAliasAllocation,
	validateModelGroupAliases,
} from "../shared/ModelGroupAlias";

const ALIAS = "free-model";

function handlerWith(allocation: "ordered" | "balanced" | "least-recently-used"): FallbackHandler {
	return new FallbackHandler(undefined, {
		[ALIAS]: { targets: ["upstream-a", "upstream-b"], allocation: allocation },
	});
}

/** 在独立的请求作用域里解析一次别名，模拟一次真实请求。 */
function resolveInRequest(handler: FallbackHandler, sessionKey: string, model = ALIAS): string {
	return runWithRequestRoutingContext(sessionKey, () => handler.resolveModelGroup(model));
}

describe("model group alias allocation contract", () => {
	it("accepts the declared strategies and defaults legacy forms to ordered", () => {
		for (const allocation of MODEL_GROUP_ALIAS_ALLOCATIONS) {
			expect(() => validateModelGroupAliases({ alias: { targets: ["a", "b"], allocation: allocation } })).not.toThrow();
		}
		expect(getModelGroupAliasAllocation("single")).toBe(DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION);
		expect(getModelGroupAliasAllocation(["a", "b"])).toBe(DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION);
		expect(getModelGroupAliasAllocation({ targets: ["a", "b"] })).toBe(DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION);
	});

	it("rejects an unknown strategy instead of silently balancing", () => {
		expect(() => validateModelGroupAliases({ alias: { targets: ["a", "b"], allocation: "random" } })).toThrow(/allocation/);
	});
});

describe("SessionAffinityAliasAllocator", () => {
	it("keeps a session on its target and spreads new sessions round-robin", () => {
		const allocator = new SessionAffinityAliasAllocator();
		const targets = ["a", "b"];
		expect(allocator.choose("free", targets, "balanced", "session-1")).toBe("a");
		expect(allocator.choose("free", targets, "balanced", "session-1")).toBe("a");
		expect(allocator.choose("free", targets, "balanced", "session-2")).toBe("b");
		expect(allocator.choose("free", targets, "balanced", "session-3")).toBe("a");
	});

	it("picks the target that served least recently", () => {
		const allocator = new SessionAffinityAliasAllocator();
		const targets = ["a", "b", "c"];
		expect(allocator.choose("free", targets, "least-recently-used", "session-1")).toBe("a");
		expect(allocator.choose("free", targets, "least-recently-used", "session-2")).toBe("b");
		expect(allocator.choose("free", targets, "least-recently-used", "session-3")).toBe("c");
		expect(allocator.choose("free", targets, "least-recently-used", "session-4")).toBe("a");
	});

	it("expires affinity after the TTL and can drop one session explicitly", () => {
		let now = 1_000;
		const allocator = new SessionAffinityAliasAllocator({ affinityTtlMs: 100, now: () => now });
		const targets = ["a", "b"];
		expect(allocator.choose("free", targets, "balanced", "session-1")).toBe("a");
		now += 101;
		// 亲和过期后重新参与轮转；游标在首次决策时已经前进，所以落到下一个目标。
		expect(allocator.choose("free", targets, "balanced", "session-1")).toBe("b");
		allocator.forgetSession("session-1");
		now += 1;
		expect(allocator.choose("free", targets, "balanced", "session-1")).toBe("a");
	});

	it("does not record affinity without a session key", () => {
		const allocator = new SessionAffinityAliasAllocator();
		const targets = ["a", "b"];
		expect(allocator.choose("free", targets, "balanced", "")).toBe("a");
		expect(allocator.choose("free", targets, "balanced", "")).toBe("b");
	});
});

describe("FallbackHandler allocation", () => {
	it("keeps the historical first-target behaviour by default and outside a request scope", () => {
		const legacy = new FallbackHandler(undefined, { [ALIAS]: { targets: ["upstream-a", "upstream-b"] } });
		expect(legacy.resolveModelGroup(ALIAS)).toBe("upstream-a");
		const balanced = handlerWith("balanced");
		// 没有请求作用域（健康检查、模型列表）时不分配，避免后台查询扰动前台会话的轮转。
		expect(balanced.resolveModelGroup(ALIAS)).toBe("upstream-a");
		expect(balanced.resolveModelGroup(ALIAS)).toBe("upstream-a");
	});

	it("spreads sessions across targets and keeps each session stable", () => {
		const handler = handlerWith("balanced");
		expect(resolveInRequest(handler, "session-1")).toBe("upstream-a");
		expect(resolveInRequest(handler, "session-1")).toBe("upstream-a");
		expect(resolveInRequest(handler, "session-2")).toBe("upstream-b");
	});

	it("moves the chosen target to the front of the fallback plan", () => {
		const handler = handlerWith("balanced");
		expect(resolveInRequest(handler, "session-1")).toBe("upstream-a");
		const plan = runWithRequestRoutingContext("session-2", () => {
			expect(handler.resolveModelGroup(ALIAS)).toBe("upstream-b");
			return handler.getFallbackPlan(ALIAS);
		});
		expect(plan.map((entry) => entry.resolvedModel)).toEqual(["upstream-a"]);
	});

	it("does not allocate while a schedule window decides the target", () => {
		const handler = new FallbackHandler(
			undefined,
			{
				[ALIAS]: {
					targets: ["upstream-a", "upstream-b"],
					allocation: "balanced",
					timezone: "UTC",
					schedule: [{ start: "00:00", end: "23:59", model: "night-target" }],
				},
			},
			undefined,
			undefined,
			undefined,
			new Date("2026-11-26T12:00:00Z"),
		);
		expect(resolveInRequest(handler, "session-1")).toBe("night-target");
		expect(resolveInRequest(handler, "session-2")).toBe("night-target");
	});

	it("forgets the session binding when a fallback is consumed", () => {
		const handler = handlerWith("balanced");
		expect(resolveInRequest(handler, "session-1")).toBe("upstream-a");
		// 目标失败换候选时调用；下一个请求重新参与分配，不会又被钉回失败目标。
		runWithRequestRoutingContext("session-1", () => handler.forgetSessionAliasAffinity());
		expect(resolveInRequest(handler, "session-1")).toBe("upstream-b");
	});

	it("exposes the strategy on the request for downstream account scheduling", () => {
		const handler = handlerWith("least-recently-used");
		runWithRequestRoutingContext("session-1", () => {
			handler.resolveModelGroup(ALIAS);
			expect(currentRequestAliasAllocation()).toBe("least-recently-used");
		});
		expect(currentRequestAliasAllocation()).toBeUndefined();
	});
});

describe("Router request scope", () => {
	function makeRouter(): Router {
		return new Router({
			model_list: ["upstream-a", "upstream-b"].map((name) => ({
				model_name: name,
				litellm_params: { model: "deepseek/deepseek-chat", custom_llm_provider: "deepseek", api_key: "test-key" },
				model_info: { id: name },
			})),
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
			model_group_alias: { [ALIAS]: { targets: ["upstream-a", "upstream-b"], allocation: "balanced" } },
		});
	}

	it("uses the request session key for alias allocation and keeps it per session", () => {
		const router = makeRouter();
		const resolve = (sessionKey: string): string =>
			router.runWithRequestRoutingParams(
				{ sessionKey: sessionKey, stream: false },
				() => router.resolveModelGroupWithTrace(ALIAS).resolvedModel,
			);
		expect(resolve("session-1")).toBe("upstream-a");
		expect(resolve("session-1")).toBe("upstream-a");
		expect(resolve("session-2")).toBe("upstream-b");
	});

	it("still spreads requests without a session key instead of pinning them to the first target", () => {
		const router = makeRouter();
		const resolve = (): string =>
			router.runWithRequestRoutingParams({ stream: false }, () => router.resolveModelGroupWithTrace(ALIAS).resolvedModel);
		expect([resolve(), resolve(), resolve()]).toEqual(["upstream-a", "upstream-b", "upstream-a"]);
	});
});
