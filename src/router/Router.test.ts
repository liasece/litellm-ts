/**
 * Router 测试 - smoke
 *
 * 详细内容已拆分到：
 *   - RouterRetry.test.ts: 重试策略
 *   - RouterExecution.test.ts: 执行链
 *   - RouterModelGroup.test.ts: 模型组缓存
 *   - RouterIntegration.test.ts: 集成
 */
import { getUpstreamIdentity } from "./UpstreamKeyIdentity";
import { DeploymentNotFoundError, Router } from "./Router";
import { installMockFetch, mkDeployment, okResponse, errorResponse } from "./RouterTestHelpers";
import { RoutingStrategyName } from "../types/router";
import { setSubscriptionRequestHandler } from "./SubscriptionDispatch";
import type { ProviderRequest } from "../types/provider";

let mockFetch: jest.Mock;

beforeEach(() => {
	mockFetch = installMockFetch();
});

/** 读取 fetch 收到的请求头（统一小写键）：上游改写成 Headers 后普通对象断言不再成立。 */
function sentHeaders(call: unknown[] | undefined): Record<string, string> {
	const init = call?.[1] as { headers?: unknown } | undefined;
	const headers = init?.headers;
	const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries((headers ?? {}) as Record<string, string>);
	return Object.fromEntries(entries.map(([key, value]) => [key.toLowerCase(), String(value)]));
}

describe("Router smoke", () => {
	it("completion 走通成功路径（mock fetch 200）", async () => {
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
		const res = await router.completion("gpt-4", [{ role: "user", content: "hi" }]);
		expect((res as { choices?: unknown[] }).choices).toBeDefined();
	});

	it("显式 num_retries: 0 不重试（PY router.py:497 is not None 即尊重显式值）", async () => {
		mockFetch.mockResolvedValue(errorResponse(500));
		const router = new Router({
			model_list: [mkDeployment("gpt-4")],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		const caught = await router.completion("gpt-4", [{ role: "user", content: "hi" }]).catch((e: unknown) => e);
		expect(caught).toBeInstanceOf(Error);
		// 显式 0 → 仅首发一次请求，不再重试；若被当作缺省（2 次）会打 3 次
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect((caught as { max_retries?: number }).max_retries).toBe(0);
	});

	it("imageGeneration 通过订阅桥而不是 Chat Completions", async () => {
		const captured: ProviderRequest[] = [];
		setSubscriptionRequestHandler(async (request) => {
			captured.push(request);
			return {
				response: new Response(JSON.stringify({ created: 1, data: [{ b64_json: "AA==" }] }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
				body: { created: 1, data: [{ b64_json: "AA==" }] },
				latencyMs: 0,
				startedAtMs: Date.now(),
			};
		});
		try {
			const router = new Router({
				model_list: [
					{
						model_name: "image",
						litellm_params: { model: "gpt-image-2", custom_llm_provider: "codex-subscription" },
					},
				],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
			});

			const response = await router.imageGeneration("image", "draw a cat", {
				response_format: "b64_json",
				output_format: "png",
			});

			expect(response).toMatchObject({ data: [{ b64_json: "AA==" }] });
			expect(captured).toHaveLength(1);
			expect(captured[0]?.url).toBe("litellm-subscription://codex/images/generations");
			expect(captured[0]?.body).toEqual({
				model: "gpt-image-2",
				prompt: "draw a cat",
				response_format: "b64_json",
				output_format: "png",
			});
			expect(mockFetch).not.toHaveBeenCalled();
		} finally {
			setSubscriptionRequestHandler(undefined);
		}
	});
});

describe("Router.probeDeployment", () => {
	function createRouter() {
		return new Router({
			model_list: [
				mkDeployment("shared", "openai/gpt-4", {
					litellm_params: { model: "openai/gpt-4", api_key: "first-secret", api_base: "https://first.example/v1" },
					model_info: { id: "first", mode: "chat" },
				}),
				mkDeployment("shared", "openai/gpt-4", {
					litellm_params: {
						model: "openai/gpt-4",
						api_key: "second-secret",
						api_base: "https://second.example/v1",
						extra_headers: { "x-health": "yes" },
					},
					model_info: { id: "second", mode: "chat" },
				}),
				mkDeployment("embed", "openai/text-embedding-3-small", {
					litellm_params: {
						model: "openai/text-embedding-3-small",
						api_key: "embed-secret",
						api_base: "https://embed.example/v1/chat/completions",
					},
					model_info: { id: "embed", mode: "embedding" },
				}),
				mkDeployment("image", "openai/dall-e-3", {
					model_info: { id: "image", mode: "image_generation" },
				}),
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 2,
			fallbacks: [{ shared: ["embed"] }],
		});
	}

	it("精确探测指定 deployment，不串同组 deployment 或 fallback", async () => {
		mockFetch.mockResolvedValueOnce(okResponse({ ok: true }));
		const result = await createRouter().probeDeployment("second");

		expect(result).toMatchObject({ model_id: "second", model_name: "shared", status: "healthy" });
		expect(mockFetch).toHaveBeenCalledTimes(1);
		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://second.example/v1/chat/completions");
		expect(sentHeaders(mockFetch.mock.calls[0])).toMatchObject({ authorization: "Bearer second-secret", "x-health": "yes" });
		expect(JSON.stringify(result)).not.toContain("second-secret");
		expect(JSON.stringify(result)).not.toContain("health-check");
	});

	it("embedding 使用正式 capability 和准确 URL", async () => {
		mockFetch.mockResolvedValueOnce(okResponse({ data: [] }));
		const result = await createRouter().probeDeployment("embed");

		expect(result.status).toBe("healthy");
		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://embed.example/v1/embeddings");
		expect(JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string)).toEqual({
			model: "text-embedding-3-small",
			input: "health-check",
		});
	});

	it.each([401, 403, 429, 500])("HTTP %i 返回 unhealthy、带上游错误体且不重试", async (status) => {
		mockFetch.mockResolvedValueOnce(errorResponse(status));
		const result = await createRouter().probeDeployment("first");
		expect(result).toMatchObject({ status: "unhealthy" });
		expect(result.error).toMatch(new RegExp(`^Provider returned HTTP ${status}: `));
		expect(result.error).toContain('"error":"err"');
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it("上游错误体回显的部署 api key 不会进入探测结果", async () => {
		mockFetch.mockResolvedValueOnce(errorResponse(401, { error: "Incorrect API key provided: second-secret" }));
		const result = await createRouter().probeDeployment("second");
		expect(result.status).toBe("unhealthy");
		expect(result.error).toContain("Provider returned HTTP 401");
		expect(JSON.stringify(result)).not.toContain("second-secret");
		// 悬停与落库共用这条文本，不能把上游回显的凭据带出去。
		expect(result.error).toContain("********");
	});

	it("网络错误和 unsupported mode 均返回 unhealthy 且不重试", async () => {
		const router = createRouter();
		mockFetch.mockRejectedValueOnce(new TypeError("getaddrinfo ENOTFOUND secret.example"));
		await expect(router.probeDeployment("second")).resolves.toMatchObject({
			status: "unhealthy",
			error: "Health check failed: TypeError: getaddrinfo ENOTFOUND secret.example",
		});
		await expect(router.probeDeployment("image")).resolves.toMatchObject({
			status: "unhealthy",
			error: "Unsupported health check mode: image_generation",
		});
		expect(mockFetch).toHaveBeenCalledTimes(1);
	});

	it("超时中止请求并返回脱敏 unhealthy", async () => {
		const router = new Router({
			model_list: [
				mkDeployment("slow", "openai/gpt-4", {
					litellm_params: {
						model: "openai/gpt-4",
						api_key: "secret",
						api_base: "https://slow.example/v1",
						health_check_timeout: 0.001,
					},
					model_info: { id: "slow", mode: "chat" },
				}),
			],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});
		mockFetch.mockImplementation(
			(_url, init) =>
				new Promise((_resolve, reject) => {
					init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
				}),
		);

		await expect(router.probeDeployment("slow")).resolves.toMatchObject({
			status: "unhealthy",
			error: "Health check timed out",
		});
	});

	it("未知 deployment ID 抛出明确 not-found", async () => {
		await expect(createRouter().probeDeployment("missing")).rejects.toBeInstanceOf(DeploymentNotFoundError);
		expect(mockFetch).not.toHaveBeenCalled();
	});
});

describe("Router runtime credential resolution", () => {
	function createAccessor(valuesByName: Record<string, Record<string, unknown>>) {
		return {
			getValues: (name: string) => {
				const values = valuesByName[name];
				return values === undefined ? undefined : { ...values };
			},
		};
	}

	function createCredentialRouter(
		deployment = mkDeployment("credential-model", "openai/gpt-4", {
			litellm_params: {
				model: "openai/gpt-4",
				api_key: "inline-secret",
				api_base: "https://inline.example/v1",
				litellm_credential_name: "production",
			},
		}),
		credentials = createAccessor({
			production: { api_key: "credential-secret", api_base: "https://credential.example/v1" },
		}),
	) {
		return new Router(
			{ model_list: [deployment], routing_strategy: RoutingStrategyName.SimpleShuffle, num_retries: 0 },
			undefined,
			credentials,
		);
	}

	it("解析凭据覆盖 inline 参数、隐藏引用名且不修改原 deployment", async () => {
		const deployment = mkDeployment("credential-model", "openai/gpt-4", {
			litellm_params: {
				model: "openai/gpt-4",
				api_key: "inline-secret",
				api_base: "https://inline.example/v1",
				litellm_credential_name: "production",
			},
		});
		const originalParams = { ...deployment.litellm_params };
		const router = createCredentialRouter(deployment);
		const available = router.getAvailableDeployment("credential-model");

		expect(getUpstreamIdentity(available?.deployment)?.account?.id).toBe("production");
		const addressOnly = createCredentialRouter(deployment, createAccessor({ production: { api_base: "https://example.invalid" } }));
		expect(getUpstreamIdentity(addressOnly.getAvailableDeployment("credential-model")?.deployment)?.account).toBeUndefined();
		expect(available?.deployment).not.toBe(deployment);
		expect(available?.deployment.litellm_params).toEqual({
			model: "openai/gpt-4",
			api_key: "credential-secret",
			api_base: "https://credential.example/v1",
		});
		expect(deployment.litellm_params).toEqual(originalParams);

		mockFetch.mockResolvedValueOnce(okResponse({ choices: [], usage: { total_tokens: 1 } }));
		await router.completion("credential-model", [{ role: "user", content: "hello" }]);
		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://credential.example/v1/chat/completions");
		expect(sentHeaders(mockFetch.mock.calls[0])).toMatchObject({ authorization: "Bearer credential-secret" });
		expect(JSON.stringify(mockFetch.mock.calls[0])).not.toContain("litellm_credential_name");
	});

	it("空 Credential 引用按未配置处理并且不发送给 Provider", () => {
		const deployment = mkDeployment("credential-model", "openai/gpt-4", {
			litellm_params: {
				model: "openai/gpt-4",
				api_key: "inline-secret",
				api_base: "https://inline.example/v1",
				litellm_credential_name: "  ",
			},
		});
		const available = createCredentialRouter(deployment).getAvailableDeployment("credential-model");

		expect(available?.deployment.litellm_params).toEqual({
			model: "openai/gpt-4",
			api_key: "inline-secret",
			api_base: "https://inline.example/v1",
		});
	});

	it("缺失凭据在出站前抛出脱敏配置错误", async () => {
		const router = createCredentialRouter(undefined, createAccessor({}));
		const error = await router.completion("credential-model", [{ role: "user", content: "hello" }]).catch((cause: unknown) => cause);

		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe("Credential configuration is invalid");
		expect(JSON.stringify(error)).not.toContain("production");
		expect(mockFetch).not.toHaveBeenCalled();
	});

	it("fallback 和 stream 均使用各自的已解析凭据", async () => {
		const primary = mkDeployment("primary", "openai/gpt-4", {
			litellm_params: { model: "openai/gpt-4", litellm_credential_name: "primary-credential" },
		});
		const fallback = mkDeployment("fallback", "openai/gpt-4", {
			litellm_params: { model: "openai/gpt-4", litellm_credential_name: "fallback-credential" },
		});
		const router = new Router(
			{
				model_list: [primary, fallback],
				routing_strategy: RoutingStrategyName.SimpleShuffle,
				num_retries: 0,
				fallbacks: [{ primary: ["fallback"] }],
			},
			undefined,
			createAccessor({
				"primary-credential": { api_key: "primary-secret", api_base: "https://primary.example/v1" },
				"fallback-credential": { api_key: "fallback-secret", api_base: "https://fallback.example/v1" },
			}),
		);
		mockFetch.mockResolvedValueOnce(errorResponse(500)).mockResolvedValueOnce(okResponse({ choices: [], usage: { total_tokens: 1 } }));
		await router.completion("primary", [{ role: "user", content: "hello" }]);
		expect(mockFetch.mock.calls.map((call) => sentHeaders(call).authorization)).toEqual([
			"Bearer primary-secret",
			"Bearer fallback-secret",
		]);

		mockFetch.mockResolvedValueOnce(new Response("data: [DONE]\\n\\n", { status: 200 }));
		const streamResult = await router.completion("fallback", [{ role: "user", content: "hello" }], { stream: true });
		expect(streamResult._stream).toBe(true);
		expect(sentHeaders(mockFetch.mock.calls[2])).toMatchObject({ authorization: "Bearer fallback-secret" });
	});

	it("probeDeployment 使用解析后的凭据且不发送引用名", async () => {
		const deployment = mkDeployment("credential-model", "openai/gpt-4", {
			litellm_params: { model: "openai/gpt-4", litellm_credential_name: "production" },
		});
		mockFetch.mockResolvedValueOnce(okResponse({ choices: [] }));
		const result = await createCredentialRouter(deployment).probeDeployment("credential-model");

		expect(result.status).toBe("healthy");
		expect(mockFetch.mock.calls[0]?.[0]).toBe("https://credential.example/v1/chat/completions");
		expect(sentHeaders(mockFetch.mock.calls[0])).toMatchObject({ authorization: "Bearer credential-secret" });
		expect(JSON.stringify(mockFetch.mock.calls[0])).not.toContain("litellm_credential_name");
	});
});

describe("Router 订阅 deployment 候选判定", () => {
	/** 构造一个由内部 CLIProxy 承载的 deployment。 */
	function cliproxyDeployment(): ReturnType<typeof mkDeployment> {
		return mkDeployment("commandcode/deepseek/deepseek-v4.1-flash", "deepseek/deepseek-v4.1-flash", {
			litellm_params: {
				model: "deepseek/deepseek-v4.1-flash",
				custom_llm_provider: "commandcode",
			},
		});
	}

	it("组内含订阅 deployment 时返回 true，alias 解析后同样命中", () => {
		const router = new Router({
			model_list: [cliproxyDeployment()],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
			model_group_alias: { "cc-flash": "commandcode/deepseek/deepseek-v4.1-flash" },
		});

		expect(router.hasCliProxyDeploymentForModel("commandcode/deepseek/deepseek-v4.1-flash")).toBe(true);
		expect(router.hasCliProxyDeploymentForModel("cc-flash")).toBe(true);
	});

	it("非订阅模型组与未知模型都返回 false，不触发启动等待", () => {
		const router = new Router({
			model_list: [mkDeployment("gpt-4", "openai/gpt-4")],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
		});

		expect(router.hasCliProxyDeploymentForModel("gpt-4")).toBe(false);
		expect(router.hasCliProxyDeploymentForModel("unknown-model")).toBe(false);
	});
});
