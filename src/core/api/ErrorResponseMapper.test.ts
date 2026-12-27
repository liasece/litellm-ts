/**
 * ErrorResponseMapper 单元测试
 *
 * 覆盖 mapToApiError 的分派规则：
 * - ApiError 原样透传
 * - LitellmError 家族按类型映射状态码（status_code 字段优先）
 * - 未知异常 → 500 internal_server_error
 */

import { mapToApiError } from "./ErrorResponseMapper";
import { ApiError } from "./ApiError";
import {
	AuthenticationError,
	BadRequestError,
	ContextWindowExceededError,
	InternalServerError,
	NotFoundError,
	PermissionDeniedError,
	RateLimitError,
	RouterRateLimitErrorBasic,
	ServiceUnavailableError,
	TimeoutError,
	UnprocessableEntityError,
} from "./RouterErrors";

describe("mapToApiError", () => {
	it("ApiError 原样透传", () => {
		const original = ApiError.conflict("名称重复");
		expect(mapToApiError(original)).toBe(original);
	});

	it("RateLimitError 家族 → 429（含 RouterRateLimitErrorBasic）", () => {
		expect(mapToApiError(new RateLimitError("rate limit")).statusCode).toBe(429);
		expect(mapToApiError(new RouterRateLimitErrorBasic("No deployments available for selected model, ...")).statusCode).toBe(429);
	});

	it("BadRequestError 家族 → 400，UnprocessableEntityError → 422", () => {
		expect(mapToApiError(new BadRequestError("bad")).statusCode).toBe(400);
		expect(mapToApiError(new ContextWindowExceededError("cw")).statusCode).toBe(400);
		expect(mapToApiError(new UnprocessableEntityError("invalid")).statusCode).toBe(422);
	});

	it("AuthenticationError → 401，PermissionDeniedError → 403", () => {
		expect(mapToApiError(new AuthenticationError("auth")).statusCode).toBe(401);
		expect(mapToApiError(new PermissionDeniedError("denied")).statusCode).toBe(403);
	});

	it("NotFoundError → 404，TimeoutError → 408", () => {
		expect(mapToApiError(new NotFoundError("nf")).statusCode).toBe(404);
		expect(mapToApiError(new TimeoutError("timeout")).statusCode).toBe(408);
	});

	it("ServiceUnavailableError → 503，InternalServerError → 500", () => {
		expect(mapToApiError(new ServiceUnavailableError("unavailable")).statusCode).toBe(503);
		expect(mapToApiError(new InternalServerError("boom")).statusCode).toBe(500);
	});

	it("LitellmError 自带 status_code 时优先使用（对齐 PY getattr(e, 'status_code', 500)）", () => {
		const error = new BadRequestError("provider error", {
			status_code: 418,
		});
		expect(mapToApiError(error).statusCode).toBe(418);
	});

	it("LitellmError 映射后 type/param 对齐 PY getattr(e, 'type'/'param', 'None')", () => {
		// PY litellm.RateLimitError 自带 type="throttling_error"（exceptions.py:356），param 为 None → null
		const body = mapToApiError(new RateLimitError("rate limit")).toErrorBody();
		expect(body).toEqual({ error: { message: "rate limit", type: "throttling_error", param: null, code: "429" } });
	});

	it('RouterRateLimitErrorBasic（PY 裸 ValueError 子类）映射后 type/param 为字符串 "None"', () => {
		const body = mapToApiError(new RouterRateLimitErrorBasic("No deployments available for selected model, ...")).toErrorBody();
		expect(body).toEqual({
			error: { message: "No deployments available for selected model, ...", type: "None", param: "None", code: "429" },
		});
	});

	it("其余 openai 派生 litellm 异常 type/param 为 null（PY 属性值为 None → JSON null）", () => {
		const body = mapToApiError(new BadRequestError("bad request")).toErrorBody();
		expect(body).toEqual({ error: { message: "bad request", type: null, param: null, code: "400" } });
	});

	it("非 LitellmError 的 provider 上游异常仍按其 HTTP 等价状态映射", () => {
		// ProviderUpstreamError.status、ForwardedAnthropicStreamError.statusCode 都承载
		// 上游真实状态；不能因为类不在 Litellm 家族里就把 429 吞成 500。
		const providerError = Object.assign(new Error("upstream slow down"), { status: 429 });
		const forwardedError = Object.assign(new Error("stream error"), { statusCode: 529 });
		expect(mapToApiError(providerError).statusCode).toBe(429);
		expect(mapToApiError(forwardedError).statusCode).toBe(529);
	});

	it("未知 Error → 500 internal_server_error", () => {
		const body = mapToApiError(new Error("unexpected")).toErrorBody();
		expect(body).toEqual({ error: { message: "unexpected", type: "internal_server_error", param: null, code: "500" } });
	});

	it("非 Error 异常 → 500，message 为字符串化值", () => {
		expect(mapToApiError("string error").statusCode).toBe(500);
		expect((mapToApiError("string error").toErrorBody().error as { message: string }).message).toBe("string error");
	});
});

describe("mapToApiError 重试等待提示", () => {
	it("Router 冷却时长换算成 Retry-After 秒数", () => {
		// 429 文案里的「Try again in N seconds」来自 cooldown_time；
		// 客户端自动重试读的是 Retry-After，两者必须一致。
		const error = new RouterRateLimitErrorBasic("No deployments available", { cooldown_time: 5000 });
		expect(mapToApiError(error).retryAfterSeconds).toBe(5);
	});

	it("不足一秒的冷却向上取整到 1 秒，避免下发 0", () => {
		const error = new RouterRateLimitErrorBasic("No deployments available", { cooldown_time: 400 });
		expect(mapToApiError(error).retryAfterSeconds).toBe(1);
	});

	it("上游自带 Retry-After 时优先透传供应商的退避意图", () => {
		const error = new RateLimitError("upstream slow down", { response: { headers: { "retry-after": "12" } } });
		expect(mapToApiError(error).retryAfterSeconds).toBe(12);
	});

	it("HTTP 日期换算为客户端需等待的完整秒数，超过网关内部重试上限也保留", () => {
		jest.useFakeTimers({ now: Date.parse("2026-12-26T00:00:00.250Z") });
		try {
			const error = new RateLimitError("busy", { response: { headers: { "retry-after": "Sat, 26 Dec 2026 00:02:00 GMT" } } });
			expect(mapToApiError(error).retryAfterSeconds).toBe(120);
		} finally {
			jest.useRealTimers();
		}
	});

	it("没有冷却或上游提示时不下发 Retry-After", () => {
		expect(mapToApiError(new RateLimitError("rate limit")).retryAfterSeconds).toBeUndefined();
		expect(mapToApiError(new BadRequestError("bad")).retryAfterSeconds).toBeUndefined();
	});
});
