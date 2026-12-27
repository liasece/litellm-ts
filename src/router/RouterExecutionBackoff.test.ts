import timers from "node:timers/promises";
import { ApiError } from "../core/api/ApiError";
import {
	AuthenticationError,
	BadRequestError,
	NotFoundError,
	ContextWindowExceededError,
	ContentPolicyViolationError,
} from "../core/api/RouterErrors";
import { mapToApiError } from "../core/api/ErrorResponseMapper";
import { RoutingStrategyName } from "../types/router";
import { Router } from "./Router";
import { installMockFetch, mkDeployment, errorResponse, okResponse } from "./RouterTestHelpers";

const messages = [{ role: "user", content: "hello" }];
const success = () => okResponse({ choices: [{ message: { role: "assistant", content: "ok" } }] });
const originalFetch = global.fetch;

describe("同一部署重试和后备模型之间的选择", () => {
	let request: jest.Mock;
	beforeEach(() => {
		request = installMockFetch();
	});
	afterEach(() => {
		global.fetch = originalFetch;
		jest.restoreAllMocks();
	});

	function gateway(fallback = true) {
		return new Router({
			model_list: [mkDeployment("first", "openai/first"), mkDeployment("other", "openai/other")],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 1,
			allowed_fails: 0,
			fallbacks: fallback ? [{ first: ["other"] }] : [],
		});
	}

	it.each([400, 401, 403, 404, 413, 429])("HTTP %i 不重复发送给原部署，直接选用可达的后备模型", async (status) => {
		request.mockResolvedValueOnce(errorResponse(status)).mockResolvedValueOnce(success());
		const result = await gateway().completion("first", messages);
		expect(result._provider).toBe("other");
		expect(request).toHaveBeenCalledTimes(2);
	});

	it.each([
		[400, "context_length_exceeded", ContextWindowExceededError],
		[400, "content_filter", ContentPolicyViolationError],
		[401, "auth", AuthenticationError],
		[404, "missing", NotFoundError],
		[422, "unprocessable", BadRequestError],
	] as const)("不可重试且没有后备时保留上游 %i %s 的异常分类", async (status, reason, expected) => {
		request.mockResolvedValueOnce(errorResponse(status, { error: reason })).mockResolvedValueOnce(success());
		await expect(gateway(false).completion("first", messages)).rejects.toBeInstanceOf(expected);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it.each(["network", "server", "rate limit"])("其他部署无关或正在冷却时，重试原部署遵守退避下限 %s", async (kind) => {
		const delay = jest.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
		const router = gateway();
		router.updateSettings({ retry_after: 2 });
		router.markFailed("other");
		if (kind === "network") request.mockRejectedValueOnce(new TypeError("network failure"));
		else request.mockResolvedValueOnce(errorResponse(kind === "server" ? 503 : 429));
		request.mockResolvedValueOnce(success());
		expect((await router.completion("first", messages))._provider).toBe("first");
		expect(delay.mock.calls[0]?.[0]).toBeGreaterThanOrEqual(2000);
		expect(request).toHaveBeenCalledTimes(2);
	});

	it("显式允许 400 重试时按分类策略执行，单次请求仍可关闭", async () => {
		jest.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
		const router = new Router({
			model_list: [mkDeployment("first")],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
			retry_policy: { BadRequestErrorRetries: 1 },
		});
		request.mockResolvedValueOnce(errorResponse(400)).mockResolvedValueOnce(success()).mockResolvedValueOnce(errorResponse(400));
		expect((await router.completion("first", messages))._provider).toBe("first");
		await expect(router.completion("first", messages, { num_retries: 0 })).rejects.toBeInstanceOf(BadRequestError);
		expect(request).toHaveBeenCalledTimes(3);
	});

	it("统一配置默认重试次数不应为不可重试的客户端错误强行开启重试", async () => {
		const router = new Router({
			model_list: [mkDeployment("first")],
			routing_strategy: RoutingStrategyName.SimpleShuffle,
			num_retries: 0,
			retry_policy: { DefaultRetries: 2 },
		});
		jest.spyOn(timers, "setTimeout").mockResolvedValue(undefined);
		request.mockResolvedValueOnce(errorResponse(400)).mockResolvedValueOnce(success());
		await expect(router.completion("first", messages)).rejects.toBeInstanceOf(BadRequestError);
		expect(request).toHaveBeenCalledTimes(1);
	});

	it("直连桥接层返回的 429 也使用限流分类阈值，错误文本中的其他数字不影响判断", async () => {
		const router = gateway();
		router.updateSettings({ allowed_fails: { RateLimitError: 1 } });
		const target = router.getDeployment("first")!;
		const limit = ApiError.tooManyRequests("500 requests per minute");
		router.recordDeploymentFailure(target, limit);
		expect((await router.getActiveCooldownSnapshots()).has("first")).toBe(false);
		router.recordDeploymentFailure(target, limit);
		expect((await router.getActiveCooldownSnapshots()).has("first")).toBe(true);
	});

	it("同组部署失败时通过真实调用路径累计故障率，恰好五次时才冷却", async () => {
		const first = mkDeployment("same", "openai/first", { model_info: { id: "one" } });
		const second = mkDeployment("same", "openai/second", { model_info: { id: "two" } });
		const router = new Router({
			model_list: [first, second],
			num_retries: 0,
			routing_strategy: RoutingStrategyName.SimpleShuffle,
		});
		for (let i = 0; i < 4; i++) router.recordDeploymentFailure(first, ApiError.unavailable("overloaded"));
		expect((await router.getActiveCooldownSnapshots()).size).toBe(0);
		router.recordDeploymentFailure(first, ApiError.unavailable("overloaded"));
		expect([...(await router.getActiveCooldownSnapshots()).keys()]).toEqual(["one"]);
	});

	it("桥接层抛出的目录缺失也只尝试一次", async () => {
		request.mockRejectedValueOnce(ApiError.badRequest("账号目录里没有模型")).mockResolvedValueOnce(success());
		const result = await gateway().completion("first", messages);
		expect(result._provider).toBe("other");
	});

	it("503 配有较长 Retry-After 时立即换模型，并在指定时间前跳过原部署", async () => {
		const response = errorResponse(503);
		response.headers.set("Retry-After", "120");
		request.mockResolvedValueOnce(response).mockImplementation(async () => success());
		const router = gateway();
		expect((await router.completion("first", messages))._provider).toBe("other");
		expect((await router.getActiveCooldownSnapshots()).get("first")?.duration_ms).toBe(120_000);
		expect((await router.completion("first", messages))._provider).toBe("other");
		expect(request).toHaveBeenCalledTimes(3);
	});

	it("无后备且重试等待超出上限时保留原错误和 Retry-After，不能改成快速重试", async () => {
		const response = errorResponse(429);
		response.headers.set("Retry-After", "120");
		request.mockResolvedValueOnce(response).mockResolvedValueOnce(success());
		const error = await gateway(false)
			.completion("first", messages)
			.catch((e: unknown) => e);
		expect(mapToApiError(error)).toMatchObject({ statusCode: 429, retryAfterSeconds: 120 });
		expect(request).toHaveBeenCalledTimes(1);
	});
});
