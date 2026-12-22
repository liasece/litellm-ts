import { classifyProviderStreamEvent } from "./providerErrorPolicy";
import { providerErrorFromResolution, providerFailureOf } from "./ProviderFailure";
import { classifyClientError } from "./ClientErrorCode";
import { providerErrorStatus } from "./ProviderErrorPriority";
import { providerStreamChunkError } from "../../router/RouterExecutor";
import { appendRoutingTrace, createModelResolutionTraceCollector, normalizeRoutingTrace } from "../../router/ModelResolutionTrace";
import { getFailureErrorInformation } from "../../spend/log/SpendLogPrivacy";

describe("structured provider failures", () => {
	const resolution = classifyProviderStreamEvent("openkodo", {
		type: "response.failed",
		response: { status: "failed", error: { code: "model_unavailable", message: "busy" } },
	});

	it("preserves the provider code, equivalent status and kind on one error", () => {
		expect(resolution).toBeDefined();
		const error = providerErrorFromResolution(resolution!, "model is unavailable", { upstreamStatus: 200, stage: "stream" });
		expect(providerErrorStatus(error)).toBe(503);
		expect(providerFailureOf(error)).toMatchObject({
			provider: "openkodo",
			upstreamStatus: 200,
			status: 503,
			kind: "overloaded",
			code: "model_unavailable",
			message: "model is unavailable",
			stage: "stream",
		});
		expect(getFailureErrorInformation(error)).toMatchObject({
			error_code: 503,
			error_type: "ServiceUnavailableError",
			error_stage: "stream",
			provider: "openkodo",
			error_kind: "overloaded",
			upstream_status: 200,
			provider_error_code: "model_unavailable",
		});
	});

	it("keeps standard retryable codes but exposes a provider-specific unavailable code", () => {
		const unavailable = providerErrorFromResolution(resolution!, "model is unavailable");
		expect(classifyClientError(unavailable)).toMatchObject({ status: 503, code: "model_unavailable", openAiType: "server_error" });
		const rateLimited = classifyProviderStreamEvent("opencode-go", {
			error: { code: "model_rejected_request", message: "too many requests" },
		});
		const error = providerErrorFromResolution(rateLimited!, "too many requests");
		expect(classifyClientError(error)).toMatchObject({ status: 429, code: "rate_limit_exceeded", openAiType: "rate_limit_error" });
	});

	it("keeps raw provider code and type available even when the status is unknown", () => {
		const error = providerErrorFromResolution(
			{ provider: "openkodo", kind: "unknown", code: "opaque_failure", type: "upstream_unknown", message: "opaque" },
			"opaque",
		);
		expect(providerErrorStatus(error)).toBeUndefined();
		expect(providerFailureOf(error)).toMatchObject({ code: "opaque_failure", type: "upstream_unknown", kind: "unknown" });
	});

	it("carries the same structured failure from a stream chunk into the routing trace", () => {
		const event = {
			type: "response.failed",
			response: { status: "failed", error: { code: "model_unavailable", message: "model is unavailable" } },
		};
		const error = providerStreamChunkError("openkodo", event);
		expect(error).toBeDefined();
		const collector = createModelResolutionTraceCollector();
		appendRoutingTrace(collector, {
			fromModel: "deepseek-flash",
			toResolution: { inputModel: "deepseek-v4-flash", resolvedModel: "commandcode/deepseek-v4.1-flash", resolutionPath: [] },
			routingType: "general_fallback",
			error: error!,
			attemptedDeployment: "openkodo/deepseek-v4.1-flash-1214",
		});
		expect(collector.routingTrace[0]?.error_information).toMatchObject({
			error_code: 503,
			error_message: "model is unavailable",
			provider: "openkodo",
			error_kind: "overloaded",
			upstream_status: 200,
			provider_error_code: "model_unavailable",
		});
		expect(normalizeRoutingTrace(collector.routingTrace)[0]?.error_information).toMatchObject({
			error_code: 503,
			provider: "openkodo",
			error_kind: "overloaded",
			upstream_status: 200,
			provider_error_code: "model_unavailable",
		});
	});
});
