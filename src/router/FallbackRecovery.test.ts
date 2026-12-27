import { providerStreamChunkError } from "./RouterExecutor";
import { RoutingStrategyName } from "../types/router";
import { Router } from "./Router";
import { installMockFetch, mkDeployment, okResponse } from "./RouterTestHelpers";
import { hasRecoveryAlternative } from "./RecoveryRoute";
import { RECOVERY_PROBE_PROMPT } from "../shared/RecoveryProbe";
import { executeWithFallbackChain, ProviderUpstreamError } from "../proxy/AnthropicUpstreamDispatch";
import { createRequestTrace, runWithRequestTrace } from "../observability/RequestTrace";

describe("按这次请求剩余的 fallback 候选验证恢复", () => {
	const originalFetch = global.fetch;
	beforeEach(() => {
		jest.useFakeTimers();
	});
	afterEach(() => {
		jest.useRealTimers();
		jest.restoreAllMocks();
		global.fetch = originalFetch;
	});
	function chain(max = 4) {
		return new Router({
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			model_list: ["first", "middle", "last"].map((name) => mkDeployment(name, "openai/" + name)),
			model_group_alias: { cheap: { targets: ["first", "middle", "last"], recurse: false } },
			num_retries: 0,
			allowed_fails: 0,
			cooldown_time: 60,
			max_fallbacks: max,
		});
	}
	it("Messages 首跳冷却时，第二跳只发一次短探针，两个并发请求直接落到兄弟目标，验证后再恢复第二跳", async () => {
		const router = chain();
		router.markFailed("middle");
		jest.advanceTimersByTime(61_000);
		router.markFailed("first");
		let finish!: (result: Response) => void;
		const request = installMockFetch().mockImplementation(
			() =>
				new Promise<Response>((resolve) => {
					finish = resolve;
				}),
		);
		const dispatch = () =>
			executeWithFallbackChain(router, "cheap", undefined, undefined, async (attempt) => [
				attempt.deploymentKey,
				hasRecoveryAlternative(),
			]);
		const trace = createRequestTrace("POST", "messages");
		const result = await runWithRequestTrace(trace, () => Promise.all([dispatch(), dispatch()]));
		expect(result).toEqual([
			["last", false],
			["last", false],
		]);
		expect(request).toHaveBeenCalledTimes(1);
		expect(trace.attempts).toHaveLength(0);
		expect(JSON.parse(request.mock.calls[0]![1].body)).toMatchObject({
			model: "middle",
			messages: [{ role: "user", content: RECOVERY_PROBE_PROMPT }],
			max_tokens: 16,
		});
		finish(okResponse({ choices: [] }));
		await jest.advanceTimersByTimeAsync(1);
		expect(await dispatch()).toEqual(["middle", true]);
	});
	it("普通 Router 在中间目标探测失败时只把用户正文发给末尾目标", async () => {
		const router = chain();
		router.markFailed("middle");
		jest.advanceTimersByTime(61_000);
		router.markFailed("first");
		const request = installMockFetch().mockImplementation((_url: string, init: RequestInit) => {
			const payload = JSON.parse(String(init.body));
			return Promise.resolve(
				payload.model === "middle" ? okResponse({ error: "busy" }, 429) : okResponse({ choices: [{ message: { content: "ok" } }] }),
			);
		});
		const send = () => router.completion("cheap", [{ role: "user", content: "user payload" }]);
		await send();
		await jest.advanceTimersByTimeAsync(61_000);
		await send();
		expect(
			request.mock.calls.map((call) => {
				const body = JSON.parse(call[1].body);
				return [body.model, body.messages[0].content];
			}),
		).toEqual([
			["middle", RECOVERY_PROBE_PROMPT],
			["last", "user payload"],
			["first", RECOVERY_PROBE_PROMPT],
			["last", "user payload"],
		]);
	});
	it("没有可达的健康后备时允许最后选择，跳数上限之外的模型不算后备", async () => {
		const router = chain(2);
		router.markFailed("middle");
		jest.advanceTimersByTime(61_000);
		router.markFailed("first");
		installMockFetch().mockResolvedValue(okResponse({ choices: [] }));
		const result = await executeWithFallbackChain(router, "cheap", undefined, undefined, async (attempt) => [
			attempt.deploymentKey,
			hasRecoveryAlternative(),
		]);
		expect(result).toEqual(["middle", false]);
	});
	it("DevEco 流内明确账号暂停时跳过该部署，短请求 HTTP 200 里仍有错误也不恢复", async () => {
		const router = chain();
		const attempts: string[] = [];
		const event = {
			error: {
				type: "ModerationBannedWords",
				message: "Your account has been temporarily suspended due to multiple anomalous usage records.",
			},
		};
		const request = () =>
			executeWithFallbackChain(router, "cheap", undefined, undefined, async (attempt) => {
				attempts.push(attempt.deploymentKey);
				if (attempt.deploymentKey === "first") {
					throw providerStreamChunkError("deveco", event);
				}
				return attempt.deploymentKey;
			});
		await request();
		await request();
		expect(attempts).toEqual(["first", "middle", "middle"]);
		jest.advanceTimersByTime(61_000);
		const probe = installMockFetch().mockResolvedValue(okResponse(event));
		await request();
		await jest.advanceTimersByTimeAsync(1);
		await request();
		expect(probe).toHaveBeenCalledTimes(1);
		expect(attempts.slice(3)).toEqual(["middle", "middle"]);
	});
	it("仅有内容拒绝业务码时不把整个部署判为账号故障", async () => {
		const router = chain();
		const execute = jest.fn(async (attempt: { deploymentKey: string }) => {
			if (attempt.deploymentKey === "first") {
				throw providerStreamChunkError("deveco", { error: { type: "ModerationBannedWords", message: "Input rejected" } });
			}
			return attempt.deploymentKey;
		});
		await executeWithFallbackChain(router, "cheap", undefined, undefined, execute);
		expect(router.getAvailableDeployment("cheap")?.deployment.model_name).toBe("first");
	});
	it("连续相同 400 会跳过该部署，短探测通过但真实上下文再次被拒时立即回到冷却", async () => {
		const router = chain();
		const first = jest.fn();
		const send = () =>
			executeWithFallbackChain(router, "cheap", undefined, undefined, async (attempt) => {
				if (attempt.deploymentKey === "first") {
					first();
					throw new ProviderUpstreamError(400, "Provider 返回错误 (400): The provider rejected this request.");
				}
				return attempt.deploymentKey;
			});
		for (let i = 0; i < 5; i++) {
			expect(await send()).toBe("middle");
		}
		expect(first).toHaveBeenCalledTimes(3);
		jest.advanceTimersByTime(61_000);
		const probe = installMockFetch().mockResolvedValue(okResponse({ choices: [] }));
		await send();
		expect(first).toHaveBeenCalledTimes(3);
		await jest.advanceTimersByTimeAsync(1);
		await send();
		await jest.advanceTimersByTimeAsync(61_000);
		await send();
		expect(probe).toHaveBeenCalledTimes(1);
		expect(first).toHaveBeenCalledTimes(4);
	});
});
