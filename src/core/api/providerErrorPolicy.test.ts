import { LlmProviders } from "../../types/provider";
import {
	classifyProviderHttpError,
	classifyProviderStreamEvent,
	normalizeProviderName,
	providerErrorDocumentation,
} from "./providerErrorPolicy";

describe("provider error policy", () => {
	it.each([
		[LlmProviders.OpenAI, { error: { type: "rate_limit_error", message: "slow down" } }, 429, "rate_limit"],
		[LlmProviders.Anthropic, { type: "error", error: { type: "overloaded_error", message: "busy" } }, 529, "overloaded"],
		[LlmProviders.DeepSeek, { error: { code: "insufficient_quota", message: "out of credit" } }, 429, "quota"],
		[LlmProviders.GLM, { code: 1302, message: "您的账户已达到速率限制" }, 429, "rate_limit"],
		[LlmProviders.MiniMax, { base_resp: { status_code: 1002, status_msg: "rate limit" } }, 429, "rate_limit"],
		[LlmProviders.Gemini, { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota" } }, 429, "rate_limit"],
		[LlmProviders.CommandCode, { error: { code: "overloaded_error", message: "busy" } }, 503, "overloaded"],
		[LlmProviders.OpenCodeGo, { error: { code: "model_rejected_request", message: "too many requests" } }, 429, "rate_limit"],
		[LlmProviders.DevecoCode, { error: { code: 429, type: "WaitingInLine", message: "queued" } }, 429, "rate_limit"],
		[LlmProviders.DevecoCode, { error: { code: 403, type: "UserSessionLimitExceeded", message: "session rate" } }, 403, "permission"],
		[LlmProviders.DevecoCode, { errorCode: 4016, errorMsg: "登录失效" }, 401, "authentication"],
		[LlmProviders.OpenKodo, { error: { code: "concurrency_limit", message: "in-flight limit" } }, 429, "rate_limit"],
		[LlmProviders.OpenKodo, { error: { code: "five_hour_credit_limit", message: "quota" } }, 429, "quota"],
		[
			LlmProviders.OpenKodo,
			{ type: "response.failed", response: { status: "failed", error: { code: "model_unavailable", message: "busy" } } },
			503,
			"overloaded",
		],
	] as const)("classifies %s HTTP-200 body %s -> %i (%s)", (provider, body, status, kind) => {
		const result = classifyProviderStreamEvent(provider, body as Record<string, unknown>);
		expect(result).toMatchObject({ provider, status, kind });
	});

	it("keeps the transport HTTP status ahead of a body that claims another status", () => {
		const result = classifyProviderHttpError("openai", 400, {
			error: { type: "rate_limit_error", message: "bad request wrapper" },
		});
		expect(result).toMatchObject({ status: 400 });
	});

	it("distinguishes DevEco account suspension from a moderation code alone", () => {
		const message = "Your account has been temporarily suspended due to multiple anomalous usage records.";
		const code = "ModerationBannedWords";
		expect(classifyProviderStreamEvent("deveco", { error: { type: code, message } })).toMatchObject({
			status: 403,
			kind: "permission",
			message,
		});
		expect(classifyProviderStreamEvent("deveco", { type: "response.failed", response: { error: { code, message } } })).toMatchObject({
			status: 403,
			kind: "permission",
			message,
		});
		expect(classifyProviderStreamEvent("deveco", { error: { type: code, message: "Input rejected" } })?.status).toBeUndefined();
	});

	it("does not invent a status for CommandCode response.failed with code=null", () => {
		const result = classifyProviderStreamEvent("commandcode", {
			type: "response.failed",
			response: {
				status: "failed",
				error: { code: null, message: "The model provider failed while generating this response. Please try again." },
			},
		});
		expect(result).toMatchObject({
			provider: "commandcode",
			kind: "unknown",
			message: expect.stringContaining("model provider failed"),
		});
		expect(result?.status).toBeUndefined();
	});

	it("does not treat normal chat chunks or completed Responses as errors", () => {
		expect(classifyProviderStreamEvent("openai", { choices: [{ delta: { content: "ok" } }] })).toBeUndefined();
		expect(classifyProviderStreamEvent("openai", { type: "response.completed", response: { status: "completed" } })).toBeUndefined();
	});

	it("reads Retry-After from HTTP headers", () => {
		const result = classifyProviderHttpError(
			"openai",
			429,
			{ error: { type: "rate_limit_error", message: "slow down" } },
			new Headers({ "Retry-After": "17" }),
		);
		expect(result.retryAfterSeconds).toBe(17);
	});

	it("maps subscription source aliases to the canonical provider name", () => {
		expect(normalizeProviderName("codex")).toBe(LlmProviders.CodexSubscription);
		expect(normalizeProviderName("claude")).toBe(LlmProviders.ClaudeSubscription);
		expect(normalizeProviderName("deveco")).toBe(LlmProviders.DevecoCode);
	});

	it("ships documentation links for every provider with a public error reference", () => {
		const noPublicReference = new Set<string>([LlmProviders.LLMux, LlmProviders.OpenKodo]);
		for (const provider of Object.values(LlmProviders)) {
			if (noPublicReference.has(provider)) {
				continue;
			}
			const docs = providerErrorDocumentation(provider);
			expect(docs.length).toBeGreaterThan(0);
			expect(docs.every((url) => /^https:\/\//.test(url))).toBe(true);
		}
	});
});
