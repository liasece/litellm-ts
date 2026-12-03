import { describeProbeException, describeProbeHttpFailure } from "./HealthProbeErrors";

describe("健康探测失败文案", () => {
	it("非 2xx 时带上上游错误体，而不是只给状态码", () => {
		const message = describeProbeHttpFailure(
			400,
			{ error: { message: "model hungerg-free does not support chat completions", type: "invalid_request_error" } },
			{},
		);
		expect(message).toContain("Provider returned HTTP 400");
		expect(message).toContain("does not support chat completions");
	});

	it("错误体里回显的部署凭据会被脱敏", () => {
		const message = describeProbeHttpFailure(401, { error: "Invalid key sk-live-secret-123456" }, { api_key: "sk-live-secret-123456" });
		expect(message).toContain("Provider returned HTTP 401");
		expect(message).not.toContain("sk-live-secret-123456");
		expect(message).toContain("********");
	});

	it("空白压成单行并截断到可持久化的长度", () => {
		const message = describeProbeHttpFailure(502, "upstream   said\n\n" + "x".repeat(1000), {});
		expect(message).toContain("upstream said");
		expect(message).not.toContain("\n");
		expect(message.length).toBeLessThan(500);
		expect(message.endsWith("…")).toBe(true);
	});

	it("异常保留类名与 message，订阅桥的 ApiError 不再只剩类名", () => {
		const error = new Error("没有可用的 opencode-go 订阅账号");
		error.name = "ApiError";
		expect(describeProbeException(error, {})).toBe("Health check failed: ApiError: 没有可用的 opencode-go 订阅账号");
	});

	it("超时保持简短文案，不泄露带 URL 的长 message", () => {
		const error = new Error("Provider request timed out after 10000ms (litellm-subscription://...)");
		error.name = "TimeoutError";
		expect(describeProbeException(error, {})).toBe("Health check timed out");
	});

	it("异常没有 message 时只保留类名", () => {
		expect(describeProbeException(new Error(""), {})).toBe("Health check failed: Error");
	});
});
