import { once } from "node:events";
import http from "node:http";
import express from "express";
import request from "supertest";
import type { DrizzleDb } from "../core/db/Database";
import { requestArrivalMiddleware } from "../core/api/RequestArrival";
import { upstreamExchangeScope } from "../middleware/UpstreamExchangeScope";
import { appliedFeaturesScope } from "../middleware/AppliedFeaturesScope";
import { httpMetricsMiddleware, markBodyParsed } from "../observability/HttpMetrics";
import { Router } from "../router/Router";
import { setRequestConcurrencyReporter } from "../router/RequestRoutingContext";
import type { FallbackTimingSnapshot } from "../types/routingTrace";
import { RoutingStrategyName } from "../types/router";
import * as ledger from "../spend/ledger/SpendSettlementWriter";
import { registerChatCompletionsRoutes } from "./ChatCompletionsEndpoint";
import { registerAnthropicMessagesEndpoints } from "./AnthropicMessagesEndpoint";
import { registerResponsesApiRoutes } from "./ResponsesApiEndpoints";

jest.mock("../core/config", () => ({ getConfig: () => ({ generalSettings: {} }) }));

const endpoints = ["/v1/chat/completions", "/v1/messages", "/v1/responses"] as const;
const modes = endpoints.flatMap((path, index) =>
	[false, true].map((stream) => ({ path, stream, nextPath: endpoints[(index + 1) % endpoints.length]! })),
);

function payload(path: string, stream: boolean) {
	const input =
		path === "/v1/responses" ? { input: "hello", store: false } : { messages: [{ role: "user", content: "hello" }], max_tokens: 32 };
	return { model: "cheap", stream, ...input };
}

// 三个入口共用真正的 Router 和同一套 Chat 上游，避免把协议差异误判为选路差异。
function gateway(onQueued?: () => void) {
	const names = ["first", "cooling", "last"];
	const router = new Router({
		model_list: names.map((name) => ({
			model_name: name,
			model_info: { id: "dep-" + name },
			litellm_params: {
				model: "openai/" + name,
				api_base: "https://" + name + ".invalid/v1",
				api_key: "test",
				supported_endpoints: ["/v1/chat/completions"],
				max_parallel_requests: 1,
			},
		})),
		model_group_alias: { cheap: { targets: names, recurse: false } },
		max_fallbacks: 3,
		routing_strategy: RoutingStrategyName.SimpleShuffle,
		num_retries: 0,
		allowed_fails: 0,
		cooldown_time: 60,
	});
	router.markFailed("dep-cooling");
	const app = express();
	app.use(requestArrivalMiddleware, httpMetricsMiddleware, express.json(), markBodyParsed, upstreamExchangeScope, appliedFeaturesScope);
	app.use((req, _res, next) => {
		req.auth = { api_key: "test", user_id: "caller" };
		router.runWithRequestRoutingParams({}, () => {
			if (onQueued) {
				setRequestConcurrencyReporter((state) => {
					if (state === "queued") onQueued();
				});
			}
			next();
		});
	});
	const routes = express.Router();
	const db = {} as DrizzleDb;
	registerChatCompletionsRoutes(routes, router, db);
	registerResponsesApiRoutes(routes, router, db);
	registerAnthropicMessagesEndpoints(routes, router, undefined, db);
	app.use(routes);
	const log = jest.spyOn(ledger, "trackSpendLog").mockResolvedValue({ status: "committed", requestId: "fixture", spend: 0 });
	return { router, app, log };
}

function upstream(model: string, stream: boolean, beforeError?: "reasoning" | "answer") {
	const common = { id: "chatcmpl-" + model, model, created: 1700000000 };
	const text = beforeError ? "partial-answer" : "final-answer";
	if (!stream) {
		return Response.json({
			...common,
			object: "chat.completion",
			choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
		});
	}
	const delta = beforeError === "reasoning" ? { reasoning_content: "thinking" } : { content: text };
	const chunk = {
		...common,
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: beforeError ? null : "stop" }],
	};
	const terminal = beforeError
		? JSON.stringify({ error: { type: "rate_limit_error", message: "stream limited", code: "rate_limit_exceeded" } })
		: "[DONE]";
	return new Response("data: " + JSON.stringify(chunk) + "\n\ndata: " + terminal + "\n\n", {
		headers: { "content-type": "text/event-stream" },
	});
}

function simulate(respond: (model: string, stream: boolean) => Response | Promise<Response>) {
	const attempts: string[] = [];
	jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
		const { model, stream } = JSON.parse(String(init?.body)) as { model: string; stream?: boolean };
		attempts.push(model);
		return respond(model, stream === true);
	});
	return attempts;
}

// 本地跳过没有响应头。额外等待只算到发出首内容的那次真实外呼开始之前。
function checkTiming(metadata: Record<string, unknown> | undefined, stream: boolean, deliveredBy: "first" | "last" = "last") {
	const timing = metadata?.fallback_timing as FallbackTimingSnapshot | undefined;
	expect(timing?.attempts).toMatchObject([
		{ model: "first", outcome: "failure", status_code: 429, headers_ms: expect.any(Number) },
		{ model: "cooling", outcome: "skipped", reason: "no_available_deployment" },
		{ model: "last", outcome: "success", status_code: 200, headers_ms: expect.any(Number) },
	]);
	if (!timing) throw new Error("结算缺少逐次尝试耗时");
	const [first, skip, last] = timing.attempts;
	if (!first || !skip || !last) throw new Error("回退轨迹不完整");
	expect(skip.headers_ms).toBeUndefined();
	expect(skip.status_code).toBeUndefined();
	expect(first.start_ms).toBeLessThanOrEqual(skip.start_ms);
	expect(skip.start_ms).toBeLessThanOrEqual(last.start_ms);
	if (!stream) {
		expect(timing.ttft_overhead_ms).toBeUndefined();
	} else if (deliveredBy === "first") {
		expect(timing.ttft_overhead_ms).toBe(0);
		expect(timing.first_content_ms).toBeGreaterThanOrEqual(first.start_ms);
		expect(timing.first_content_ms).toBeLessThanOrEqual(skip.start_ms);
	} else {
		// 三个时间值各自取到 0.1 ms，差值最多相差一格。
		expect(timing.ttft_overhead_ms).toBeGreaterThanOrEqual(0);
		expect(Math.abs((timing.ttft_overhead_ms ?? NaN) - (last.start_ms - first.start_ms))).toBeLessThan(0.101);
	}
}

describe("三个协议入口的回退契约", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it.each(modes)("$path 流式=$stream 跳过冷却部署，后续 $nextPath 也直接使用可用后备", async ({ path, stream, nextPath }) => {
		const { router, app, log } = gateway();
		const attempts = simulate((model, streaming) =>
			model === "first" ? Response.json({ error: "busy" }, { status: 429 }) : upstream(model, streaming),
		);
		const result = await request(app).post(path).send(payload(path, stream));
		expect(attempts).toEqual(["first", "last"]);
		expect(result.status).toBe(200);
		expect(result.text).toContain("final-answer");
		expect(router.getActiveRequestCount()).toBe(0);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0]?.[1]).toMatchObject({ model_group: "cheap", model_id: "dep-last", status: "success" });

		checkTiming(log.mock.calls[0]?.[1].metadata, stream);

		// 只有这个请求留下的失败状态确实能被下次选路复用，后续调用才不用重复付出首跳等待。
		await request(app).post(nextPath).send(payload(nextPath, !stream)).expect(200);
		expect(attempts).toEqual(["first", "last", "last"]);
		expect(log).toHaveBeenCalledTimes(2);
		expect(router.getActiveRequestCount()).toBe(0);
	});

	it.each(endpoints)("%s 在其他协议请求占用名额时排队，取到名额后要跳过刚进入冷却的部署", async (path) => {
		let queued!: () => void;
		const waiting = new Promise<void>((resolve) => {
			queued = resolve;
		});
		let started!: () => void;
		const active = new Promise<void>((resolve) => {
			started = resolve;
		});
		const { router, app, log } = gateway(queued);
		const attempts = simulate(async (model, stream) => {
			if (model !== "first") return upstream(model, stream);
			started();
			// 上游必须等第二条请求真正进入同一部署队列后才返回 429。
			await waiting;
			return Response.json({ error: "busy" }, { status: 429 });
		});
		const initialPath = path === "/v1/messages" ? "/v1/chat/completions" : "/v1/messages";
		const send = async (route: string) => request(app).post(route).send(payload(route, true)).timeout({ deadline: 3000 });
		const initial = send(initialPath);
		try {
			await Promise.race([active, initial]);
			const [first, second] = await Promise.all([initial, send(path)]);
			expect(first.status).toBe(200);
			expect(second.status).toBe(200);
		} finally {
			queued();
		}
		expect(attempts).toEqual(["first", "last", "last"]);
		expect(router.getActiveRequestCount()).toBe(0);
		expect(log).toHaveBeenCalledTimes(2);
	});

	it.each(modes)("$path 流式=$stream 所有候选都失败时保留最后一次真实错误与费用归属", async ({ path, stream }) => {
		const { router, app, log } = gateway();
		const attempts = simulate((model) =>
			Response.json({ error: { message: model + " unavailable" } }, { status: model === "first" ? 503 : 429 }),
		);
		const result = await request(app).post(path).send(payload(path, stream));
		expect(attempts).toEqual(["first", "last"]);
		expect(result.text).toContain("last unavailable");
		expect(result.status).toBe(429);
		expect(router.getActiveRequestCount()).toBe(0);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0]?.[1]).toMatchObject({ model_group: "cheap", model_id: "dep-last", status: "failure" });
	});

	it.each(endpoints)("%s 上游只返回思考内容后报错，继续发往可用后备", async (path) => {
		const { router, app, log } = gateway();
		const attempts = simulate((model, streaming) => upstream(model, streaming, model === "first" ? "reasoning" : undefined));
		const result = await request(app).post(path).send(payload(path, true));
		// Messages 在确认可见答案前缓存思考。Chat 和 Responses 直接写出思考，
		// 此时仍可以换组，却不能把后来才发生的外呼计入本次首内容延迟。
		const metadata = log.mock.calls[0]?.[1].metadata;
		if (path === "/v1/messages") {
			expect(result.text).not.toContain("thinking");
			checkTiming(metadata, true);
		} else {
			expect(result.text).toContain("thinking");
			checkTiming(metadata, true, "first");
		}
		expect(attempts).toEqual(["first", "last"]);
		expect(result.text).toContain("final-answer");
		expect(router.getActiveRequestCount()).toBe(0);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0]?.[1]).toMatchObject({ model_group: "cheap", model_id: "dep-last", status: "success" });
	});

	it.each(endpoints)("%s 正文已发出后上游报错，不能换组重放", async (path) => {
		const { router, app, log } = gateway();
		const attempts = simulate((model, streaming) => upstream(model, streaming, model === "first" ? "answer" : undefined));
		const result = await request(app).post(path).send(payload(path, true));
		expect(attempts).toEqual(["first"]);
		expect(result.text).toContain("partial-answer");
		expect(result.text).not.toContain("final-answer");
		expect(router.getActiveRequestCount()).toBe(0);
		expect(log).toHaveBeenCalledTimes(1);
		expect(log.mock.calls[0]?.[1]).toMatchObject({ model_group: "cheap", model_id: "dep-first", status: "failure" });
	});

	it.each(endpoints)("%s 等待上游响应头时客户端断开，只结算一次并释放部署名额", async (path) => {
		const { router, app, log } = gateway();
		const server = app.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("缺少本地监听地址");
		const client = http.request({
			host: "127.0.0.1",
			port: address.port,
			path,
			method: "POST",
			headers: { "content-type": "application/json" },
		});
		client.on("error", (error: NodeJS.ErrnoException) => {
			if (error.code !== "ECONNRESET") throw error;
		});
		let finish!: () => void;
		const settled = new Promise<void>((resolve) => {
			finish = resolve;
		});
		log.mockImplementation(async (_db, entry) => {
			finish();
			return { status: "committed", requestId: entry.request_id, spend: 0 };
		});
		let cancel!: () => void;
		const fetch = jest.spyOn(global, "fetch").mockImplementation(
			async (_url, init) =>
				new Promise<Response>((_resolve, reject) => {
					cancel = () => reject(new DOMException("cancelled", "AbortError"));
					init?.signal?.addEventListener("abort", cancel, { once: true });
					client.destroy();
				}),
		);
		let deadline!: NodeJS.Timeout;
		const timeout = new Promise<never>((_resolve, reject) => {
			deadline = setTimeout(() => reject(new Error("未收到断连结算")), 3000);
		});
		try {
			client.end(JSON.stringify(payload(path, true)));
			await Promise.race([settled, timeout]);
			expect(fetch).toHaveBeenCalledTimes(1);
			expect(fetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
			expect(router.getActiveRequestCount()).toBe(0);
			expect(log).toHaveBeenCalledTimes(1);
			expect(log.mock.calls[0]?.[1]?.status).toBe("aborted");
			expect(log.mock.calls[0]?.[1].metadata?.fallback_timing).toMatchObject({
				attempts: [{ model: "first", outcome: "aborted" }],
			});
			expect((await router.getActiveCooldownSnapshots()).has("dep-first")).toBe(false);
		} finally {
			clearTimeout(deadline);
			cancel?.();
			client.destroy();
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
	});
});
