import { describe, expect, it } from "vitest";
import type { LogEntry } from "../support/LogsModels";
import { downstreamRequest, downstreamView } from "./LogDetailsDisplayLogic";
import { upstreamErrorBodies, upstreamErrorViews } from "./LogDetailsUpstreamErrorsLogic";
import { parseResponseMessage } from "./PrettyMessagesParseLogic";

const failed: LogEntry = {
	request_id: "failed",
	startTime: "2026-01-01T00:00:00Z",
	metadata: { status: "failure", error_information: { error_message: "gateway diagnostic", error_code: 500 } },
};

describe("request failure evidence", () => {
	it.each([
		{ summary: [], content: [{ type: "reasoning_text", text: "partial thought" }] },
		{ summary: [{ type: "summary_text", text: "partial thought" }] },
	])("preserves Responses reasoning and the terminal error when gateway diagnostics differ", (reasoning) => {
		const response = {
			status: "failed",
			error: { code: "rate_limit_exceeded", message: "try later" },
			output: [{ type: "reasoning", status: "in_progress", ...reasoning }],
		};
		const view = downstreamView({ ...failed, stream: true, response });
		expect(view.response).toEqual(response);
		expect(parseResponseMessage(view.response)?.content).toContain("partial thought");
		expect(JSON.parse(view.errorText)).toEqual(response.error);
		expect(view.code).toBe("rate_limit_exceeded");
	});

	it.each([
		{ choices: [{ message: { reasoning_content: "partial thought", content: "partial answer" } }] },
		{
			type: "message",
			content: [
				{ type: "thinking", thinking: "partial thought" },
				{ type: "text", text: "partial answer" },
			],
		},
	])("keeps streamed reasoning and text alongside a separate downstream error frame", (response) => {
		const frame = { error: { code: "rate_limit_exceeded", message: "try later" } };
		const view = downstreamView({ ...failed, stream: true, response, proxy_server_request: { downstream_error: frame } });
		expect(parseResponseMessage(view.response)?.parts).toMatchObject([
			{ kind: "thinking", text: "partial thought" },
			{ kind: "text", text: "partial answer" },
		]);
		expect(JSON.parse(view.errorText)).toEqual(frame);
	});

	it("shows the recorded error frame alone for an empty aggregate, without mixing log fields into the request", () => {
		const frame = { type: "error", error: { type: "rate_limit_error", message: "too many requests" } };
		const proxy = {
			body: { stream: true },
			downstream_error: frame,
			upstream_error_events: [{ status_code: 200, body: { error: "quota exceeded" } }],
		};
		const view = downstreamView({ ...failed, response: { type: "message", content: [] }, proxy_server_request: proxy });
		expect(view.response).toEqual(frame);
		expect(JSON.parse(view.errorText)).toEqual(frame);
		expect(view.code).toBe("rate_limit_error");
		expect(downstreamRequest(proxy, [])).toEqual({ body: { stream: true } });
	});

	it("keeps a legacy settlement error separate when neither side's actual error was captured", () => {
		const response = { error: { code: "500", type: "internal_server_error", message: "gateway diagnostic" } };
		const log = { ...failed, stream: true, response, proxy_server_request: { upstream_response: { status_code: 200 } } };
		const view = downstreamView(log);
		expect(view.response).toBeUndefined();
		expect(view.errorText).toBe("");
		expect(JSON.parse(view.unverifiedError)).toEqual(response);
		expect(upstreamErrorBodies(log)).toEqual([]);
	});

	it("retains repeated errors and distinct raw frames even after a successful fallback", () => {
		const attempt = { status_code: 429, message: "gateway diagnostic" };
		const frames = [1, 2].map((sequence) => ({ status_code: 200, model: "first", body: { error: { code: "quota" }, sequence } }));
		const log = {
			...failed,
			metadata: { ...failed.metadata, status: "success", upstream_errors: [attempt, attempt] },
			proxy_server_request: { upstream_error_events: frames, upstream_response: { status_code: 200, body: { output: [] } } },
		};
		expect(upstreamErrorViews(log).map((error) => error.message)).toEqual([attempt.message, attempt.message]);
		expect(upstreamErrorBodies(log).map((entry) => entry.body)).toEqual(frames.map((frame) => frame.body));
		expect(downstreamView(log).errorText).toBe("");
	});

	it("uses the historical upstream body when available but never converts an attempt summary into raw evidence", () => {
		const body = { error: { type: "provider_error", message: "not available", details: { retry: true } } };
		const log = { ...failed, metadata: { ...failed.metadata, upstream_errors: [{ message: "not available" }] } };
		expect(upstreamErrorBodies(log)).toEqual([]);
		expect(upstreamErrorBodies({ ...log, proxy_server_request: { upstream_response: { status_code: 200, body } } })).toEqual([
			{ status: "200", body },
		]);
	});
});
