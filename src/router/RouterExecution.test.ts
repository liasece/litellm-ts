/**
 * Router 执行链测试
 *
 * 拆分自 Router.test.ts：
 *   - _getRetryPolicyOverride per-error category
 *   - _executeWithFallback with mock fetch
 *   - DIFF-RT-02/RT-04: RouterRateLimitErrorBasic + cooldown_time/cooldown_list
 *   - DIFF-MOCK-01: mock_testing_* str-to-bool 转换
 *   - DIFF-004: per-deployment num_retries 覆盖
 *   - DIFF-015: mock_testing_fallbacks 抛 InternalServerError
 */
import { setImmediate as nextTurn } from "node:timers/promises";
import { Router } from "./Router";
import { runWithClientSignal } from "./RequestRoutingContext";
import type { Deployment } from "../types/router";
import { RoutingStrategyName } from "../types/router";
import { RateLimitError, AuthenticationError, BadRequestError } from "../core/api/RouterErrors";
import { installMockFetch, mkDeployment, okResponse, errorResponse } from "./RouterTestHelpers";
import { logger } from "../core/utils/logger";
import { getRetryPolicyOverrideDelegate } from "./RouterTestDelegates";
import { getUpstreamLogContext } from "./UpstreamLogContext";

let mockFetch: jest.Mock;

beforeEach(() => {
	mockFetch = installMockFetch();
});

describe("Router execution chain", () => {
	it.each(["HTTP 503", "network error"])(
		"disconnect during retry backoff after %s frees the only slot without a failure",
		async (source) => {
			if (source === "HTTP 503") mockFetch.mockResolvedValueOnce(errorResponse(503));
			else mockFetch.mockRejectedValueOnce(new TypeError("network error"));
			const deployment = mkDeployment("local");
			deployment.litellm_params.max_parallel_requests = 1;
			const onFailure = jest.fn();
			let retry!: () => void;
			const retrying = new Promise<void>((resolve) => {
				retry = resolve;
			});
			const router = new Router({
				model_list: [deployment],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 1,
				retry_after: 2,
				router_callbacks: { onRetry: () => retry(), onFailure: onFailure },
			});
			const client = new AbortController();
			const request = runWithClientSignal(client.signal, () =>
				router.completion("local", [{ role: "user", content: "hi" }], { stream: true }),
			).catch((error: unknown) => error);
			// onRetry 同步触发，回到这里时单部署的非零退避已经开始。
			await Promise.race([retrying, request]);
			expect(router.getActiveRequestCount()).toBe(1);
			client.abort(new DOMException("client aborted", "AbortError"));
			const outcome = await Promise.race([request, nextTurn()]);
			expect(router.getActiveRequestCount()).toBe(0);
			expect(outcome).toBe(client.signal.reason);
			expect(mockFetch).toHaveBeenCalledTimes(1);
			expect(onFailure).not.toHaveBeenCalled();
		},
	);

	describe("_getRetryPolicyOverride", () => {
		it("AuthenticationError → AuthenticationErrorRetries", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				retry_policy: {
					AuthenticationErrorRetries: 5,
					RateLimitErrorRetries: 3,
				},
			});
			const exc = new AuthenticationError("auth");
			const r = getRetryPolicyOverrideDelegate(
				exc,
				(router as unknown as { _retryPolicy: import("../types/router").RetryPolicy | undefined })._retryPolicy,
				"gpt-4",
				undefined,
			);
			expect(r).toBe(5);
		});

		it("RateLimitError → RateLimitErrorRetries", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				retry_policy: { RateLimitErrorRetries: 7 },
			});
			const exc = new RateLimitError("rate");
			const r = getRetryPolicyOverrideDelegate(
				exc,
				(router as unknown as { _retryPolicy: import("../types/router").RetryPolicy | undefined })._retryPolicy,
				"gpt-4",
				undefined,
			);
			expect(r).toBe(7);
		});

		it("BadRequestError → BadRequestErrorRetries", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				retry_policy: { BadRequestErrorRetries: 2 },
			});
			const exc = new BadRequestError("bad");
			const r = getRetryPolicyOverrideDelegate(
				exc,
				(router as unknown as { _retryPolicy: import("../types/router").RetryPolicy | undefined })._retryPolicy,
				"gpt-4",
				undefined,
			);
			expect(r).toBe(2);
		});

		it("ContextWindowExceededError → undefined (PY 无 CW 字段)", () => {
			const { ContextWindowExceededError } = require("../core/api/RouterErrors") as typeof import("../core/api/RouterErrors");
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				retry_policy: { BadRequestErrorRetries: 5 },
			});
			const exc = new ContextWindowExceededError("cw");
			const r = getRetryPolicyOverrideDelegate(
				exc,
				(router as unknown as { _retryPolicy: import("../types/router").RetryPolicy | undefined })._retryPolicy,
				"gpt-4",
				undefined,
			);
			expect(r).toBeUndefined();
		});

		it("5xx 错误不通过 regex 检测 (RETRY-001: 5xx 走 BadRequestErrorRetries 当类型为 BadRequestError)", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				retry_policy: { BadRequestErrorRetries: 4 },
			});
			// BadRequestError 兜底 5xx → 4
			const exc = new BadRequestError("Provider returned 503: something");
			const r = getRetryPolicyOverrideDelegate(
				exc,
				(router as unknown as { _retryPolicy: import("../types/router").RetryPolicy | undefined })._retryPolicy,
				"gpt-4",
				undefined,
			);
			expect(r).toBe(4);
		});

		it("5xx 裸 Error（无类型）→ undefined，RETRY-001 移除 regex 检测", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				retry_policy: { BadRequestErrorRetries: 4 },
			});
			// message 含 503 字符串 — 之前会被 regex 误判
			const exc = new Error("Provider returned 503: something") as Error;
			const r = getRetryPolicyOverrideDelegate(
				exc,
				(router as unknown as { _retryPolicy: import("../types/router").RetryPolicy | undefined })._retryPolicy,
				"gpt-4",
				undefined,
			);
			// 裸 Error 不匹配任何 policy 类别 → undefined，回退到默认 maxRetries
			expect(r).toBeUndefined();
		});

		it("未配置 retry_policy → undefined (回退到默认 maxRetries)", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 3,
			});
			const exc = new RateLimitError("rate");
			const r = getRetryPolicyOverrideDelegate(
				exc,
				(router as unknown as { _retryPolicy: import("../types/router").RetryPolicy | undefined })._retryPolicy,
				"gpt-4",
				undefined,
			);
			expect(r).toBeUndefined();
		});
	});
	describe("_executeWithFallback with mock fetch", () => {
		it("成功路径：返回 transformed response", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "chat-1",
					object: "chat.completion",
					created: 1,
					model: "gpt-4",
					choices: [{ index: 0, message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
				}),
			);

			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});

			const result = await router.completion("gpt-4", [{ role: "user", content: "hi" }]);
			expect(result.id).toBe("chat-1");
			const choices = result.choices as Array<{ message: { content: string } }>;
			expect(choices[0]!.message.content).toBe("hi");
		});

		it("DeepSeek 成功结果携带不可枚举的真实 OpenAI 上游请求响应", async () => {
			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "chat-deepseek-trace",
					object: "chat.completion",
					created: 1,
					model: "deepseek-v4-flash",
					choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
				}),
			);
			const router = new Router({
				model_list: [
					{
						model_name: "deepseek-v4-flash",
						litellm_params: {
							model: "deepseek/deepseek-v4-flash",
							custom_llm_provider: "deepseek",
							api_key: "provider-key",
						},
						model_info: { id: "deepseek-deployment" },
					},
				],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});

			const result = await router.completion("deepseek-v4-flash", [
				{ role: "developer", content: "Follow instructions" },
				{ role: "user", content: "hello" },
			]);
			const upstream = getUpstreamLogContext(result);

			expect(upstream).toMatchObject({
				request: {
					url: "https://api.deepseek.com/chat/completions",
					headers: { Authorization: "Bearer provider-key" },
					body: {
						model: "deepseek-v4-flash",
						messages: [
							{ role: "developer", content: "Follow instructions" },
							{ role: "user", content: "hello" },
						],
					},
				},
				response: {
					status_code: 200,
					body: { id: "chat-deepseek-trace" },
				},
			});
			expect(JSON.stringify(result)).not.toContain("provider-key");
			expect(JSON.stringify(result)).not.toContain("upstream_request");
		});

		it("成功结果携带 alias 解析轨迹，deployment retry 不重复追加", async () => {
			mockFetch.mockResolvedValueOnce(errorResponse(500, { error: "retry" })).mockResolvedValueOnce(
				okResponse({
					id: "chat-alias",
					object: "chat.completion",
					created: 1,
					model: "model-a",
					choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);
			const router = new Router(
				{
					model_list: [mkDeployment("model-a")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					num_retries: 1,
				},
				{ "alias-a": "alias-b", "alias-b": "model-a" },
			);

			const result = await router.completion("alias-a", [{ role: "user", content: "hi" }]);
			expect(result._fallbackModels).toEqual(["alias-a"]);
			expect(result._fallbackDepth).toBe(0);
			expect(result._modelResolutionChain).toEqual([
				{
					fallback_index: 0,
					input_model: "alias-a",
					resolved_model: "model-a",
					resolution_path: ["alias-a", "alias-b", "model-a"],
				},
			]);
		});

		it("mock_testing_fallbacks=true → 抛 InternalServerError 并触发 fallback chain", async () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4"), mkDeployment("gpt-4-fb")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				fallbacks: [{ "gpt-4": ["gpt-4-fb"] }],
			});

			// 第二次 fetch (gpt-4-fb) 成功
			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "fb-1",
					object: "chat.completion",
					created: 1,
					model: "gpt-4-fb",
					choices: [{ index: 0, message: { role: "assistant", content: "fb-ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);

			const result = await router.acompletion("gpt-4", [{ role: "user", content: "hi" }], {
				mock_testing_fallbacks: true,
			});
			expect(result.id).toBe("fb-1");
			// _provider 应是 fallback model_name
			expect((result as unknown as { _provider: string })._provider).toBe("gpt-4-fb");
		});

		it("mock_testing_context_fallbacks=true → 抛 ContextWindowExceededError 走 cw_fallbacks", async () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4"), mkDeployment("gpt-4-cw")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				context_window_fallbacks: { "gpt-4": ["gpt-4-cw"] },
			});

			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "cw-1",
					object: "chat.completion",
					created: 1,
					model: "gpt-4-cw",
					choices: [{ index: 0, message: { role: "assistant", content: "cw-ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);

			const result = await router.acompletion("gpt-4", [{ role: "user", content: "hi" }], {
				mock_testing_context_fallbacks: true,
			});
			expect(result.id).toBe("cw-1");
		});

		it("mock_testing_content_policy_fallbacks=true → 抛 ContentPolicyViolationError 走 cp_fallbacks", async () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4"), mkDeployment("gpt-4-cp")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				content_policy_fallbacks: { "gpt-4": ["gpt-4-cp"] },
			});

			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "cp-1",
					object: "chat.completion",
					created: 1,
					model: "gpt-4-cp",
					choices: [{ index: 0, message: { role: "assistant", content: "cp-ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);

			const result = await router.acompletion("gpt-4", [{ role: "user", content: "hi" }], {
				mock_testing_content_policy_fallbacks: true,
			});
			expect(result.id).toBe("cp-1");
		});
	});
	describe("DIFF-RT-02/RT-04: Router healthy=0 抛 RouterRateLimitErrorBasic 带 cooldown_time + cooldown_list", () => {
		it("模型不存在（不在 model_list 且无 fallback）→ 400 Invalid model name（PY ProxyModelNotFoundError）", async () => {
			const router = new Router({
				model_list: [],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});
			// 消息文本对齐 PY route_llm_request ProxyModelNotFoundError 实测格式（dict repr + 400: 状态码）
			await expect(router.completion("nonexistent-model", [{ role: "user", content: "hi" }])).rejects.toMatchObject({
				name: "ApiError",
				statusCode: 400,
				errorType: "None",
				param: "None",
				message:
					"{'error': '/chat/completions: Invalid model name passed in model=nonexistent-model. " +
					"Call `/v1/models` to view available models for your key.'}",
			});
		});

		it("模型存在但全部署冷却 + 无 fallback → 429 cooldown_time > 0 + cooldown_list 存在", async () => {
			// 用 cooldown_time=1s 让 deployment 全部冷却
			const router = new Router({
				model_list: [mkDeployment("only-model")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				cooldown_time: 1,
			});
			// 手动 markFailed 触发冷却
			(router as unknown as { _cooldownManager: { markFailed: (k: string, t: number) => void } })._cooldownManager.markFailed(
				"only-model",
				5000,
			);
			await expect(router.completion("only-model", [{ role: "user", content: "hi" }])).rejects.toMatchObject({
				name: "RouterRateLimitErrorBasic",
			});
			try {
				await router.completion("only-model", [{ role: "user", content: "hi" }]);
			} catch (err) {
				const e = err as { cooldown_time?: number; cooldown_list?: unknown[]; message: string };
				expect(e.cooldown_time).toBeGreaterThan(0);
				expect(Array.isArray(e.cooldown_list)).toBe(true);
				expect(e.cooldown_list!.length).toBeGreaterThan(0);
				// 消息含冷却列表与配置冷却时长（markFailed 5000ms → 5 秒）
				expect(e.message).toContain("Try again in 5 seconds. Passed model=only-model.");
				expect(e.message).toContain("cooldown_list=['only-model']");
				// 字段与文案必须同源：客户端自动重试读的 Retry-After 由 cooldown_time 换算，
				// 两者不一致时下游要么等错时长，要么完全拿不到提示。
				expect((e.cooldown_time as number) / 1000).toBe(5);
			}
		});
		it("冷却短路错误带 cooldown_context（触发冷却的上游状态码与原文）", async () => {
			const router = new Router({
				model_list: [mkDeployment("ctx-model")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				cooldown_time: 5,
			});
			(
				router as unknown as {
					_cooldownManager: { markFailed: (key: string, ms: number, status?: number, message?: string) => void };
				}
			)._cooldownManager.markFailed("ctx-model", 5000, 429, "upstream says: rate limited");
			try {
				await router.completion("ctx-model", [{ role: "user", content: "hi" }]);
			} catch (err) {
				// 预检短路没有自己的上游交换；诊断字段是这唯一 429 的归因线索，
				// 缺失时 Dashboard 只能看到一句 "No deployments available"。
				const e = err as { cooldown_context?: Array<Record<string, unknown>> };
				expect(e.cooldown_context).toEqual([
					expect.objectContaining({
						deployment_id: "ctx-model",
						status_code: 429,
						error_message: "upstream says: rate limited",
						cooldown_seconds: 5,
					}),
				]);
				expect(Date.parse(String(e.cooldown_context![0]!.started_at))).toBeGreaterThan(0);
			}
		});
	});
	describe("冷却缺省时长：失败路径取 router.cooldown_time（而非 retry_after 的 0ms）", () => {
		it("provider 500 失败后 deployment 按 cooldown_time 冷却，后续请求 429 不再打 fetch", async () => {
			const router = new Router({
				model_list: [mkDeployment("cool-model")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				cooldown_time: 60,
				// 生产配置同款：allowed_fails=0 首次失败即冷却；
				// 未配置 retry_after：修复前冷却缺省时长为 retryAfter*1000=0ms（空操作），
				// 修复后对齐 PY `_time_to_cooldown = self.cooldown_time`（60s）
				allowed_fails: 0,
			});
			// Router 构造器将 num_retries=0 视为缺省（2 次重试），首次请求会打多次 fetch，
			// 故断言第二次请求后 fetch 次数不再增长
			mockFetch.mockImplementation(() => Promise.resolve(errorResponse(500, { error: "boom" })));
			await expect(router.completion("cool-model", [{ role: "user", content: "hi" }])).rejects.toThrow();
			const fetchCallsAfterFirstCompletion = mockFetch.mock.calls.length;
			expect(fetchCallsAfterFirstCompletion).toBeGreaterThan(0);
			// 第二次请求：deployment 在冷却中 → 429 no-deployments（模型存在但全冷却）
			await expect(router.completion("cool-model", [{ role: "user", content: "hi" }])).rejects.toMatchObject({
				name: "RouterRateLimitErrorBasic",
			});
			expect(mockFetch.mock.calls.length).toBe(fetchCallsAfterFirstCompletion);
		});

		it("provider 400 JSON 反序列化错误保留客户端状态且不会冷却 deployment", async () => {
			const deployment: Deployment = {
				model_name: "deepseek-v4-flash",
				litellm_params: {
					model: "deepseek-v4-flash",
					api_key: "test-key",
					num_retries: 0,
				},
				model_info: { id: "deepseek-v4-flash-deployment" },
			};
			const router = new Router({
				model_list: [deployment],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				cooldown_time: 60,
				allowed_fails: 0,
			});
			mockFetch.mockImplementation(() =>
				Promise.resolve(
					errorResponse(400, {
						error: {
							message:
								"Failed to deserialize the JSON body into the target type: " +
								"messages[1].role: unknown variant `developer`, expected one of " +
								"`system`, `user`, `assistant`, `tool`, `latest_reminder` at line 1 column 1904",
							type: "invalid_request_error",
							param: null,
							code: "invalid_request_error",
						},
					}),
				),
			);

			await expect(router.completion("deepseek-v4-flash", [{ role: "user", content: "hi" }])).rejects.toMatchObject({
				name: "BadRequestError",
				status_code: 400,
			});
			await expect(router.completion("deepseek-v4-flash", [{ role: "user", content: "hi" }])).rejects.toMatchObject({
				name: "BadRequestError",
				status_code: 400,
			});
			expect(mockFetch).toHaveBeenCalledTimes(2);
		});

		it("流式 provider 400 保留错误体和状态，不被二次 TypeError 覆盖", async () => {
			mockFetch.mockResolvedValueOnce(
				errorResponse(400, {
					error: {
						message: "messages[0].role: developer is invalid",
						type: "invalid_request_error",
					},
				}),
			);
			const router = new Router({
				model_list: [mkDeployment("stream-model")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});

			let caught: unknown;
			try {
				await router.completion("stream-model", [{ role: "user", content: "hi" }], { stream: true });
			} catch (error) {
				caught = error;
			}

			expect(caught).toMatchObject({
				name: "BadRequestError",
				status_code: 400,
			});
			expect((caught as Error).message).toContain("developer is invalid");
		});
	});

	describe("流内对象型错误块的可观测性", () => {
		it("错误块是对象时抛出上游原话，而不是 [object Object]", async () => {
			const sse = [
				'data: {"id":"chatcmpl-err","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}',
				'data: {"error":{"message":"The `reasoning_text` in the thinking mode must be passed back to the API."}}',
				"",
			].join("\n\n");
			mockFetch.mockResolvedValueOnce(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
			const router = new Router({
				model_list: [mkDeployment("stream-error-model")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});

			let caught: unknown;
			try {
				const result = await router.completion("stream-error-model", [{ role: "user", content: "hi" }], { stream: true });
				for await (const chunk of result["stream"] as AsyncIterable<unknown>) {
					void chunk;
				}
			} catch (error) {
				caught = error;
			}

			expect(caught).toBeInstanceOf(Error);
			expect((caught as Error).message).toContain("reasoning_text");
			expect((caught as Error).message).not.toContain("[object Object]");
		});

		it("流式 fallback 候选失败留 warn，不静默丢弃", async () => {
			const warn = jest.spyOn(logger, "warn").mockImplementation(() => logger);
			try {
				const sse = 'data: {"error":{"type":"api_error","message":"upstream stream terminated"}}\n\n';
				mockFetch.mockResolvedValueOnce(new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } }));
				mockFetch.mockResolvedValueOnce(
					errorResponse(400, {
						error: { message: "The `reasoning_text` in the thinking mode must be passed back to the API." },
					}),
				);
				const router = new Router({
					model_list: [mkDeployment("primary-model"), mkDeployment("fallback-model")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					num_retries: 0,
					fallbacks: [{ "primary-model": ["fallback-model"] }],
				});

				let caught: unknown;
				try {
					const result = await router.completion("primary-model", [{ role: "user", content: "hi" }], { stream: true });
					for await (const chunk of result["stream"] as AsyncIterable<unknown>) {
						void chunk;
					}
				} catch (error) {
					caught = error;
				}

				// 客户端仍看到首个候选的错误，但 fallback 的 400 已经落到日志里
				expect((caught as Error).message).toContain("upstream stream terminated");
				const warnings = warn.mock.calls.map((call) => String(call[0]));
				expect(warnings.some((text) => text.includes("fallback-model") && text.includes("reasoning_text"))).toBe(true);
			} finally {
				warn.mockRestore();
			}
		});
	});

	describe("Router.hasModel", () => {
		it("model_name 命中（含全部署冷却时仍已知）", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});
			expect(router.hasModel("gpt-4")).toBe(true);
			expect(router.hasModel("nonexistent-xyz")).toBe(false);
		});

		it("model_group_alias 解析后命中", () => {
			const router = new Router(
				{
					model_list: [mkDeployment("glm-latest-anthropic")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					num_retries: 0,
				},
				{ "claude-opus": "glm-latest-anthropic" },
			);
			expect(router.hasModel("claude-opus")).toBe(true);
			expect(router.hasModel("claude-unknown")).toBe(false);
		});

		it("deployment override 无条件把源模型解析到目标模型", () => {
			const router = new Router({
				model_list: [
					{
						model_name: "expensive-model",
						litellm_params: { model: "openai/expensive" },
						model_info: { id: "expensive-id", override_model_name: "temporary-model" },
					},
					{
						model_name: "temporary-model",
						litellm_params: { model: "anthropic/temporary" },
						model_info: { id: "temporary-id" },
					},
				],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});

			const selected = router.getAvailableDeployment("expensive-model");
			expect(selected?.deployment.model_info?.id).toBe("temporary-id");
			expect(router.resolveModelGroupWithTrace("expensive-model")).toEqual({
				inputModel: "expensive-model",
				resolvedModel: "temporary-model",
				resolutionPath: ["expensive-model", "temporary-model"],
				hops: [{ from: "expensive-model", to: "temporary-model", kind: "override" }],
			});
		});

		it("deployment id（PY has_model_id）与 litellm_params.model（PY deployment_names）命中", () => {
			const router = new Router({
				model_list: [
					{ model_name: "glm", litellm_params: { model: "anthropic/glm-4.7", api_key: "k" }, model_info: { id: "dep-id-1" } },
				],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});
			expect(router.hasModel("dep-id-1")).toBe(true);
			expect(router.hasModel("anthropic/glm-4.7")).toBe(true);
		});
	});
	describe("Model Override 与 fallback 链", () => {
		it("fallback 配置在 override 目标模型组时，源模型组的请求失败后按该链降级", async () => {
			const router = new Router({
				model_list: [
					{
						model_name: "MiniMax-M3",
						litellm_params: { model: "minimax/MiniMax-M3", api_key: "test-key" },
						model_info: { id: "MiniMax-M3", override_model_name: "MiniMax-M3.1-Flash" },
					},
					{
						model_name: "MiniMax-M3.1-Flash",
						litellm_params: { model: "minimax/MiniMax-M3.1-Flash", api_key: "test-key" },
						model_info: { id: "MiniMax-M3.1-Flash" },
					},
					mkDeployment("cc-flash", "openai/cc-flash"),
				],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				fallbacks: [{ "MiniMax-M3.1-Flash": ["cc-flash"] }],
			});

			// 请求经 override 落到目标模型组，目标组的上游额度耗尽
			mockFetch.mockResolvedValueOnce(errorResponse(429, { error: "quota exhausted" }));
			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "fb-1",
					object: "chat.completion",
					created: 1,
					model: "cc-flash",
					choices: [{ index: 0, message: { role: "assistant", content: "fb-ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);

			const result = await router.completion("MiniMax-M3", [{ role: "user", content: "hi" }]);
			expect((result as unknown as { _provider: string })._provider).toBe("cc-flash");
			expect(result._fallbackDepth).toBe(1);
			expect(result._fallbackModels).toEqual(["MiniMax-M3", "cc-flash"]);
		});
	});

	describe("Router.getNoAvailableDeploymentInfo", () => {
		it("无冷却条目时回退 Router 默认 cooldown_time，cooldownList 为空", () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				cooldown_time: 7,
				pre_call_checks: true,
			});
			expect(router.getNoAvailableDeploymentInfo("gpt-4")).toEqual({
				cooldownSeconds: 7,
				cooldownList: [],
				preCallChecks: true,
			});
		});

		it("有冷却条目时取组内最小配置冷却时长，cooldownList 含全部冷却 deployment", () => {
			const router = new Router({
				model_list: [mkDeployment("m1"), mkDeployment("m2")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				cooldown_time: 1,
			});
			const cooldownManager = (
				router as unknown as {
					_cooldownManager: { markFailed: (key: string, ms: number, status?: number, message?: string) => void };
				}
			)._cooldownManager;
			cooldownManager.markFailed("m2", 8000, 403, "Cloudflare Error 1010: Access denied");
			const info = router.getNoAvailableDeploymentInfo("m1");
			// m1 组内无冷却 → 回退默认；m2 的冷却出现在全局 cooldownList 中（PY 为全模型组范围）
			expect(info.cooldownSeconds).toBe(1);
			expect(info.cooldownList).toEqual(["m2"]);
			expect(info.preCallChecks).toBe(false);

			const m2Info = router.getNoAvailableDeploymentInfo("m2");
			expect(m2Info.cooldownSeconds).toBe(8);
			expect(m2Info.cooldownList).toEqual(["m2"]);
			expect(m2Info.cooldownContext).toEqual([
				expect.objectContaining({
					deployment_id: "m2",
					status_code: 403,
					error_message: "Cloudflare Error 1010: Access denied",
				}),
			]);
		});
	});
	describe("DIFF-MOCK-01: mock_testing_* str-to-bool 转换", () => {
		it("mock_testing_fallbacks='true' 字符串被转 true boolean 并触发 fallback", async () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4"), mkDeployment("gpt-4-fb")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				fallbacks: [{ "gpt-4": ["gpt-4-fb"] }],
			});
			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "str-mock-1",
					object: "chat.completion",
					created: 1,
					model: "gpt-4-fb",
					choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);
			// 'true' 字符串应被转为 true boolean
			const result = await router.acompletion("gpt-4", [{ role: "user", content: "hi" }], {
				mock_testing_fallbacks: "true" as unknown as boolean,
			});
			expect(result.id).toBe("str-mock-1");
		});

		it("mock_testing_fallbacks='1' 字符串被转 true boolean", async () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4"), mkDeployment("gpt-4-fb")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				fallbacks: [{ "gpt-4": ["gpt-4-fb"] }],
			});
			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "str-mock-2",
					object: "chat.completion",
					created: 1,
					model: "gpt-4-fb",
					choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);
			const result = await router.acompletion("gpt-4", [{ role: "user", content: "hi" }], {
				mock_testing_fallbacks: "1" as unknown as boolean,
			});
			expect(result.id).toBe("str-mock-2");
		});

		it("mock_testing_fallbacks='False' 字符串保持 false (不触发)", async () => {
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});
			mockFetch.mockResolvedValueOnce(
				okResponse({
					id: "str-mock-3",
					object: "chat.completion",
					created: 1,
					model: "gpt-4",
					choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
			);
			// 'False' 字符串不转换（不在白名单 'true'/'1'/'True'）
			const result = await router.completion("gpt-4", [{ role: "user", content: "hi" }], {
				mock_testing_fallbacks: "False" as unknown as boolean,
			});
			expect(result.id).toBe("str-mock-3");
		});
	});
	describe("DIFF-004: per-deployment num_retries 覆盖（PY _set_deployment_num_retries_on_exception）", () => {
		it("exception 不带 num_retries 时回退到 deployment.litellm_params.num_retries", async () => {
			// DIFF-004: 单元测试 _executeWithFallback catch 块的 maxRetries 覆盖逻辑。
			// 不实际跑网络；用 mock fetch + 短 backoff（retry_after=0）走完 retry loop。
			const dep: Deployment = {
				model_name: "gpt-4",
				litellm_params: { model: "gpt-4", api_key: "k", num_retries: 2 },
				model_info: { id: "gpt-4" },
			};
			let callCount = 0;
			mockFetch.mockImplementation(() => {
				callCount++;
				return Promise.resolve(errorResponse(500));
			});
			const router = new Router({
				model_list: [dep],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0, // 缺省 0；deployment 覆盖 2
				retry_after: 0,
			});
			await expect(router.completion("gpt-4", [{ role: "user", content: "hi" }])).rejects.toThrow();
			// 1 (首次) + 2 (deployment.litellm_params.num_retries) = 3 次
			expect(callCount).toBe(3);
		});

		it("exception 已带 num_retries 时优先用 exception 上的值", async () => {
			const dep: Deployment = {
				model_name: "gpt-4",
				litellm_params: { model: "gpt-4", api_key: "k", num_retries: 5 },
				model_info: { id: "gpt-4" },
			};
			// 自定义错误：仅允许 2 次重试
			let callCount = 0;
			mockFetch.mockImplementation(() => {
				callCount++;
				// 返回错误响应；categorizedError 会被设置 num_retries 通过 PY 路径
				return Promise.reject(Object.assign(new RateLimitError("rl"), { num_retries: 1 }));
			});
			const router = new Router({
				model_list: [dep],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				retry_after: 0,
			});
			await expect(router.completion("gpt-4", [{ role: "user", content: "hi" }])).rejects.toThrow();
			// exception.num_retries=1 应被保留（不被 deployment.litellm_params.num_retries=5 覆盖）
			// 1 (首次) + 1 (exception num_retries) = 2 次
			expect(callCount).toBe(2);
		});
	});
	describe("DIFF-015: mock_testing_fallbacks=true + no fallbacks 仍抛 InternalServerError", () => {
		it("mock_testing_fallbacks=true + 无 fallback chain → 抛 InternalServerError (对齐 PY router.py:5517-5526)", async () => {
			const { InternalServerError } = require("../core/api/RouterErrors") as typeof import("../core/api/RouterErrors");
			const router = new Router({
				model_list: [mkDeployment("gpt-4")],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				// 无 fallbacks
			});
			await expect(
				router.acompletion("gpt-4", [{ role: "user", content: "hi" }], { mock_testing_fallbacks: true }),
			).rejects.toBeInstanceOf(InternalServerError);
		});

		describe("Router retry 失败转成功", () => {
			it("主模型 5xx 失败后重试同模型并成功", async () => {
				mockFetch.mockResolvedValueOnce(errorResponse(500, { error: "forced primary failure" })).mockResolvedValueOnce(
					okResponse({
						id: "fallback-success",
						object: "chat.completion",
						created: 1,
						model: "gpt-4-fb",
						choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
				);

				const router = new Router({
					model_list: [mkDeployment("gpt-4"), mkDeployment("gpt-4-fb")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					// 本用例验证"重试同模型"路径：num_retries 必须显式 >0
					// （显式 0 表示不重试，会走 fallback 而非同模型重试）
					num_retries: 1,
					fallbacks: [{ "gpt-4": ["gpt-4-fb"] }],
				});

				const result = await router.completion("gpt-4", [{ role: "user", content: "hi" }]);

				expect(result.id).toBe("fallback-success");
				expect((result as unknown as { _provider: string })._provider).toBe("gpt-4");
				expect(mockFetch).toHaveBeenCalledTimes(2);
			});
		});

		describe("fallback 树：兄弟目标与 recurse 开关", () => {
			/**
			 * 造一个「第 n 次上游调用返回 id=n」的响应序列，最后一个是成功。
			 * @param ids - 依次返回的响应 id
			 */
			const respondInOrder = (ids: string[]): void => {
				for (const id of ids.slice(0, -1)) {
					mockFetch.mockResolvedValueOnce(errorResponse(500, { error: `${id} failed` }));
				}
				mockFetch.mockResolvedValueOnce(
					okResponse({
						id: ids.at(-1),
						object: "chat.completion",
						created: 1,
						model: "x",
						choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
				);
			};

			it("同一段配置里靠后的兄弟目标会被继续尝试（旧实现只走链首）", async () => {
				respondInOrder(["a-failed", "b-failed", "c-success"]);
				const router = new Router({
					model_list: [mkDeployment("a"), mkDeployment("b"), mkDeployment("c")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					num_retries: 0,
					cooldown_time: 60,
					fallbacks: [{ a: ["b", "c"] }],
				});

				const result = await router.completion("a", [{ role: "user", content: "hi" }]);

				expect(result.id).toBe("c-success");
				expect(mockFetch).toHaveBeenCalledTimes(3);
			});

			it("recurse:false 时不进入目标的自身链，但同级目标仍然尝试", async () => {
				respondInOrder(["a-failed", "b-failed", "c-success"]);
				const router = new Router({
					model_list: [mkDeployment("a"), mkDeployment("b"), mkDeployment("c"), mkDeployment("d")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					num_retries: 0,
					cooldown_time: 60,
					fallbacks: [{ a: { targets: ["b", "c"], recurse: false } }, { b: ["d"] }],
				});

				const result = await router.completion("a", [{ role: "user", content: "hi" }]);

				expect(result.id).toBe("c-success");
				// a → b → c：d 是 b 的自身链，被 recurse:false 挡住
				expect(mockFetch).toHaveBeenCalledTimes(3);
				expect((result._routingTrace as Array<{ to_resolved_model: string }>).map((entry) => entry.to_resolved_model)).toEqual([
					"b",
					"c",
				]);
			});

			it("默认递归时深度优先：先走完第一个目标的链，再回到兄弟目标", async () => {
				respondInOrder(["a-failed", "b-failed", "d-success"]);
				const router = new Router({
					model_list: [mkDeployment("a"), mkDeployment("b"), mkDeployment("c"), mkDeployment("d")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					num_retries: 0,
					cooldown_time: 60,
					fallbacks: [{ a: ["b", "c"] }, { b: ["d"] }],
				});

				const result = await router.completion("a", [{ role: "user", content: "hi" }]);

				expect(result.id).toBe("d-success");
				expect(mockFetch).toHaveBeenCalledTimes(3);
				expect((result._routingTrace as Array<{ to_resolved_model: string }>).map((entry) => entry.to_resolved_model)).toEqual([
					"b",
					"d",
				]);
			});
		});

		describe("链式多跳 fallback（每跳查自身链首，depth 恒 0）", () => {
			it("A 冷却 → B 失败 → C 成功（fallbacks: A→[B], B→[C]）", async () => {
				// B 的上游失败一次，C 成功
				mockFetch.mockResolvedValueOnce(errorResponse(500, { error: "b failed" })).mockResolvedValueOnce(
					okResponse({
						id: "c-success",
						object: "chat.completion",
						created: 1,
						model: "c",
						choices: [{ index: 0, message: { role: "assistant", content: "c-ok" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
				);

				const router = new Router({
					model_list: [mkDeployment("a"), mkDeployment("b"), mkDeployment("c")],
					routing_strategy: RoutingStrategyName.SimpleShuffle,
					num_retries: 0,
					cooldown_time: 60,
					fallbacks: [{ a: ["b"] }, { b: ["c"] }],
				});

				// A 全部署预冷却 → !candidate 路径查 A 自身链首得 B
				router.markFailed("a");

				const result = await router.completion("a", [{ role: "user", content: "hi" }]);

				// B 失败（外层 catch）→ 查 B 自身链首得 C → C 成功
				expect(result.id).toBe("c-success");
				expect((result as unknown as { _provider: string })._provider).toBe("c");
				// 跳数计数器：A→B→C 共 2 跳
				expect((result as unknown as { _fallbackDepth: number })._fallbackDepth).toBe(2);
				expect(result._routingTrace).toEqual([
					expect.objectContaining({
						fallback_index: 1,
						from_model: "a",
						to_resolved_model: "b",
						routing_type: "general_fallback",
						reason: "no_available_deployment",
						error_information: expect.objectContaining({ error_type: "NoAvailableDeploymentError", error_code: 429 }),
					}),
					expect.objectContaining({
						fallback_index: 2,
						from_model: "b",
						to_resolved_model: "c",
						routing_type: "general_fallback",
						reason: "upstream_error",
						attempted_deployment: "b",
						error_information: expect.objectContaining({ error_message: expect.stringContaining("b failed") }),
					}),
				]);
				// B 打过一次、C 打过一次；A 冷却未打
				expect(mockFetch).toHaveBeenCalledTimes(2);
			});
		});
	});

	describe("web-search 可选逻辑名称", () => {
		it("返回去重的 deployment model_name 与当前 alias key，不泄漏 provider model 或 deployment ID", () => {
			const router = new Router({
				model_list: [
					{
						model_name: "logical-model",
						litellm_params: { model: "openai/provider-model" },
						model_info: { id: "deployment-id" },
					},
					{ model_name: "logical-model", litellm_params: { model: "anthropic/another-provider-model" } },
				],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				model_group_alias: { websearch_alias: "logical-model" },
			});

			expect(router.getAvailableModelNames()).toEqual([
				{ model_name: "logical-model", type: "model", mode: "chat" },
				{ model_name: "websearch_alias", type: "alias", mode: "chat" },
			]);

			router.updateSettings({ model_group_alias: { refreshed_alias: "logical-model" } });
			expect(router.getAvailableModelNames()).toEqual([
				{ model_name: "logical-model", type: "model", mode: "chat" },
				{ model_name: "refreshed_alias", type: "alias", mode: "chat" },
			]);
		});
	});
});
