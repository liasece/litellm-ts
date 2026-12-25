jest.mock("./RouterExecutionBackoff", () => ({ computeSleepBeforeRetry: () => 0 }));
import { Router, ROUTER_CALL_TYPE_PARAM, ROUTER_RESPONSES_BODY_PARAM } from "./Router";
import { ApiError } from "../core/api/ApiError";
import { getRecordedUpstreamErrorEvents, runWithUpstreamExchangeScope } from "./UpstreamExchange";
import { RoutingStrategyName, type Deployment } from "../types/router";
import { ProviderRegistry } from "../providers/ProviderRegistry";
import { OpenAICompatProvider } from "../providers/OpenAICompatProvider";
import { buildStreamWithTtft } from "./RouterStreamWrapper";
import { filterDeploymentsByTags } from "./TagRouting";
import { getRetryPolicyOverride } from "./RouterRetryPolicy";
import { NotFoundError, ServiceUnavailableError } from "../core/api/RouterErrors";
import { runWithAppliedFeatures, snapshotAppliedFeatures } from "./AppliedFeatures";
import { getResultModelResolutionMetadata } from "./ModelResolutionTrace";

function deployment(name: string, id = name): Deployment {
	return { model_name: name, litellm_params: { model: `openai/${name}`, api_key: "test-provider-secret" }, model_info: { id: id } };
}
function router(deployments: Deployment[], extra = {}): Router {
	return new Router({ model_list: deployments, routing_strategy: RoutingStrategyName.SimpleShuffle, num_retries: 0, ...extra });
}
const message = [{ role: "user", content: "hi" }];
const responsesParams = {
	stream: true,
	[ROUTER_CALL_TYPE_PARAM]: "responses",
	[ROUTER_RESPONSES_BODY_PARAM]: { model: "primary", input: "hi", stream: true },
};

function nativeDeployment(name: string): Deployment {
	const dep = deployment(name);
	dep.litellm_params["supported_endpoints"] = ["/v1/responses"];
	return dep;
}

/** 读取 fetch 收到的请求头（统一小写键）：上游改写成 Headers 后普通对象断言不再成立。 */
function sentHeaders(call: unknown[] | undefined): Record<string, string> {
	const init = call?.[1] as { headers?: unknown } | undefined;
	const headers = init?.headers;
	const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries((headers ?? {}) as Record<string, string>);
	return Object.fromEntries(entries.map(([key, value]) => [key.toLowerCase(), String(value)]));
}

describe("upstream Router regressions and strategy additions", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});
	it("switches a suspended account's failed Responses stream to a Chat fallback before any answer", async () => {
		const reason = "Your account has been temporarily suspended";
		const failed = {
			type: "response.failed",
			response: { status: "failed", error: { code: "ModerationBannedWords", message: reason }, usage: null },
		};
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(failed)}\n\n`))
			.mockResolvedValueOnce(
				new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
			);
		const instance = router([nativeDeployment("primary"), deployment("backup")], {
			model_group_alias: { free: { targets: ["primary", "backup"] } },
			max_fallbacks: 2,
		});
		const events: unknown[] = [];
		const result = await runWithUpstreamExchangeScope(async () => {
			const response = await instance.acompletion("free", message, responsesParams);
			for await (const chunk of response["stream"] as AsyncGenerator<unknown>) events.push(chunk);
			expect(getRecordedUpstreamErrorEvents()).toMatchObject([{ status_code: 200, body: failed }]);
			return response;
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(events).toContainEqual(expect.objectContaining({ type: "response.output_text.delta", delta: "ok" }));
		expect(events.at(-1)).toMatchObject({ type: "response.completed", response: { status: "completed" } });
		expect(result["_routingTrace"]).toMatchObject([{ error_information: { error_message: reason } }]);
		expect(instance.getActiveRequestCount()).toBe(0);
	});
	it("keeps alias sibling fallback available after an empty Responses lifecycle done event", async () => {
		const reason = "This model is unavailable right now. Please retry in a moment or switch models.";
		const failed = {
			type: "response.failed",
			response: { status: "failed", error: { code: "model_unavailable", message: reason }, output: [], usage: null },
		};
		const primary = [
			{ type: "response.created", response: { id: "resp_failed", status: "in_progress" } },
			// 上游放弃内容部分时会发空收尾；它没有下发任何答案，不能因此放弃 fallback。
			{ type: "response.content_part.done", part: { type: "output_text", text: "" } },
			failed,
		]
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join("");
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response(primary))
			.mockResolvedValueOnce(
				new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
			);
		const instance = router([nativeDeployment("primary"), deployment("backup")], {
			model_group_alias: { free: { targets: ["primary", "backup"], recurse: false } },
			max_fallbacks: 2,
		});
		const events: unknown[] = [];
		const result = await instance.acompletion("free", message, responsesParams);
		for await (const chunk of result["stream"] as AsyncGenerator<unknown>) events.push(chunk);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(events).toContainEqual(expect.objectContaining({ type: "response.output_text.delta", delta: "ok" }));
		expect(result["_routingTrace"]).toMatchObject([{ error_information: { error_message: reason } }]);
	});
	it("keeps alias sibling fallback available after an Open Responses queued event", async () => {
		const reason = "This model is unavailable right now. Please retry in a moment or switch models.";
		const events = [
			{ type: "response.queued", sequence_number: 0, response: { id: "resp_queued", status: "queued", output: [] } },
			{
				type: "response.failed",
				sequence_number: 1,
				response: {
					status: "failed",
					error: { code: "model_unavailable", message: reason },
					output: [],
					usage: null,
				},
			},
		];
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")))
			.mockResolvedValueOnce(
				new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
			);
		const instance = router([nativeDeployment("primary"), deployment("backup")], {
			model_group_alias: { free: { targets: ["primary", "backup"], recurse: false } },
			max_fallbacks: 2,
		});
		const streamResult = await instance.acompletion("free", message, responsesParams);
		const eventsOut: unknown[] = [];
		for await (const chunk of streamResult["stream"] as AsyncGenerator<unknown>) eventsOut.push(chunk);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(eventsOut).toContainEqual(expect.objectContaining({ type: "response.output_text.delta", delta: "ok" }));
		expect(streamResult["_routingTrace"]).toMatchObject([{ error_information: { error_message: reason } }]);
		expect(streamResult["_fallbackDecision"]).toMatchObject({
			outcome: "fallback_succeeded",
			reason: "failure_before_answer",
			attempted_models: ["primary", "backup"],
		});
	});
	it("records an empty fallback plan on the terminal error", async () => {
		const reason = "This model is unavailable right now. Please retry in a moment or switch models.";
		const failed = {
			type: "response.failed",
			sequence_number: 0,
			response: { status: "failed", error: { code: "model_unavailable", message: reason }, output: [], usage: null },
		};
		jest.spyOn(global, "fetch").mockResolvedValueOnce(new Response(`data: ${JSON.stringify(failed)}\n\n`));
		const instance = router([nativeDeployment("primary")]);
		const streamResult = await instance.acompletion("primary", message, responsesParams);
		let thrown: unknown;
		try {
			await (streamResult["stream"] as AsyncGenerator<unknown>).next();
		} catch (error) {
			thrown = error;
		}
		expect(getResultModelResolutionMetadata(thrown as Record<string, unknown>).fallbackDecision).toMatchObject({
			outcome: "exhausted",
			reason: "no_fallback_plan",
			attempted_models: ["primary"],
		});
	});
	it("falls back when a Responses stream ends at EOF without a terminal event before any answer", async () => {
		// 生产请求 0c854768：openkodo 的 Responses 流 HTTP 200 后在 response.created/思考阶段
		// 直接 EOF，没有 response.completed/incomplete/failed。旧实现把 EOF 当成功流返回，
		// 错误直到中继层才出现，Router 已失去切换候选的机会。
		const truncated = [
			{ type: "response.created", sequence_number: 0, response: { id: "resp_cut", status: "in_progress", output: [] } },
			{ type: "response.reasoning.delta", sequence_number: 1, delta: "思考中" },
		]
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join("");
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response(truncated, { status: 200 }))
			.mockResolvedValueOnce(
				new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
			);
		const instance = router([nativeDeployment("primary"), deployment("backup")], {
			model_group_alias: { free: { targets: ["primary", "backup"], recurse: false } },
			max_fallbacks: 2,
		});
		const result = await instance.acompletion("free", message, responsesParams);
		const events: unknown[] = [];
		for await (const chunk of result["stream"] as AsyncGenerator<unknown>) events.push(chunk);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(events).toContainEqual(expect.objectContaining({ type: "response.output_text.delta", delta: "ok" }));
		expect(events.at(-1)).toMatchObject({ type: "response.completed", response: { status: "completed" } });
		expect(result["_routingTrace"]).toMatchObject([
			{ error_information: { error_message: expect.stringContaining("未返回终态事件") } },
		]);
		expect(result["_fallbackDecision"]).toMatchObject({
			outcome: "fallback_succeeded",
			reason: "failure_before_answer",
			attempted_models: ["primary", "backup"],
		});
		expect(instance.getActiveRequestCount()).toBe(0);
	});
	it("does not replay a Responses stream that ends without a terminal event after answer text was yielded", async () => {
		const truncated = [
			{ type: "response.created", sequence_number: 0, response: { id: "resp_cut", status: "in_progress", output: [] } },
			{ type: "response.output_text.delta", sequence_number: 1, delta: "partial" },
		]
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join("");
		const fetch = jest.spyOn(global, "fetch").mockResolvedValueOnce(new Response(truncated, { status: 200 }));
		const instance = router([nativeDeployment("primary"), deployment("backup")], {
			model_group_alias: { free: { targets: ["primary", "backup"], recurse: false } },
			max_fallbacks: 2,
		});
		const result = await instance.acompletion("free", message, responsesParams);
		const received: unknown[] = [];
		let thrown: unknown;
		try {
			for await (const chunk of result["stream"] as AsyncGenerator<unknown>) received.push(chunk);
		} catch (error) {
			thrown = error;
		}
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(received).toContainEqual(expect.objectContaining({ type: "response.output_text.delta", delta: "partial" }));
		expect((thrown as Error).message).toContain("未返回终态事件");
		expect(result["_fallbackDecision"]).toMatchObject({
			outcome: "skipped",
			reason: "answer_committed",
			locked_by: { eventType: "response.output_text.delta", kind: "answer" },
		});
	});
	it("keeps alias sibling fallback available after Open Responses reasoning-only events", async () => {
		const reason = "This model is unavailable right now. Please retry in a moment or switch models.";
		const events = [
			{ type: "response.created", sequence_number: 0, response: { id: "resp_r", status: "in_progress", output: [] } },
			{ type: "response.reasoning.delta", sequence_number: 1, delta: "思考中" },
			{ type: "response.reasoning.done", sequence_number: 2, text: "思考中" },
			{
				type: "response.failed",
				sequence_number: 3,
				response: {
					status: "failed",
					error: { code: "model_unavailable", message: reason },
					output: [],
					usage: null,
				},
			},
		];
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("")))
			.mockResolvedValueOnce(
				new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'),
			);
		const instance = router([nativeDeployment("primary"), deployment("backup")], {
			model_group_alias: { free: { targets: ["primary", "backup"], recurse: false } },
			max_fallbacks: 2,
		});
		const streamResult = await instance.acompletion("free", message, responsesParams);
		for await (const _chunk of streamResult["stream"] as AsyncGenerator<unknown>) {
			// consume
		}
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(streamResult["_routingTrace"]).toMatchObject([{ error_information: { error_message: reason } }]);
	});
	it("preserves the subscription bridge failure when a Responses fallback provides no status", async () => {
		const reason = "ModerationBannedWords: Your account has been temporarily suspended";
		const source = new ReadableStream<Uint8Array>({ start: (controller) => controller.error(new ApiError(403, reason)) });
		const fallbackFailure = {
			type: "response.failed",
			response: { status: "failed", error: { code: null, message: "provider failed" } },
		};
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response(source))
			.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(fallbackFailure)}\n\n`));
		const instance = router([nativeDeployment("primary"), nativeDeployment("backup")], { fallbacks: [{ primary: ["backup"] }] });
		const result = await instance.acompletion("primary", message, responsesParams);
		await expect((result["stream"] as AsyncGenerator<unknown>).next()).rejects.toMatchObject({ statusCode: 403, message: reason });
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(result["_routingTrace"]).toMatchObject([{ error_information: { error_message: reason, error_code: 403 } }]);
		expect(instance.getActiveRequestCount()).toBe(0);
	});
	it("never retries a Responses failure after the fallback has already sent answer text", async () => {
		const firstFailure = { type: "response.failed", response: { status: "failed", error: { code: "429", message: "rate limit" } } };
		const answer = { type: "response.output_text.delta", delta: "partial" };
		const lastFailure = { type: "response.failed", response: { status: "failed", error: { message: "interrupted" } } };
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(firstFailure)}\n\n`))
			.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(answer)}\n\ndata: ${JSON.stringify(lastFailure)}\n\n`));
		const instance = router([nativeDeployment("primary"), nativeDeployment("backup"), nativeDeployment("reserve")], {
			fallbacks: [{ primary: ["backup", "reserve"] }],
		});
		const result = await instance.acompletion("primary", message, responsesParams);
		const stream = result["stream"] as AsyncGenerator<unknown>;
		await expect(stream.next()).resolves.toMatchObject({ value: answer });
		let thrown: unknown;
		try {
			await stream.next();
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(Error);
		expect((thrown as Error).message).toContain("interrupted");
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(result["_fallbackDecision"]).toMatchObject({
			outcome: "skipped",
			reason: "answer_committed",
			locked_by: { eventType: "response.output_text.delta", kind: "answer" },
		});
		expect(getResultModelResolutionMetadata(thrown as Record<string, unknown>).fallbackDecision).toMatchObject({
			outcome: "skipped",
			reason: "answer_committed",
		});
	});
	it("blocks at the deployment concurrency limit, serves waiters FIFO, and holds the slot until stream completion", async () => {
		const dep = deployment("a");
		dep.litellm_params["max_parallel_requests"] = 1;
		let starts = 0;
		jest.spyOn(global, "fetch").mockImplementation(async () => {
			starts += 1;
			return new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n', { status: 200 });
		});
		const instance = router([dep]);
		const first = await instance.acompletion("a", message, { stream: true });
		let secondResolved = false;
		let thirdResolved = false;
		const second = instance.acompletion("a", message, { stream: true }).then((result) => {
			secondResolved = true;
			return result;
		});
		const third = instance.acompletion("a", message, { stream: true }).then((result) => {
			thirdResolved = true;
			return result;
		});
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(starts).toBe(1);
		expect(secondResolved).toBe(false);
		expect(thirdResolved).toBe(false);
		await (first["stream"] as AsyncGenerator<unknown>).return(undefined);
		const secondResult = await second;
		expect(starts).toBe(2);
		expect(thirdResolved).toBe(false);
		await (secondResult["stream"] as AsyncGenerator<unknown>).return(undefined);
		const thirdResult = await third;
		expect(starts).toBe(3);
		for await (const _chunk of thirdResult["stream"] as AsyncGenerator<unknown>) {
			/* consume */
		}
		expect(instance.getActiveRequestCount()).toBe(0);
	});
	it("honors request num_retries=0 even over deployment and policy retry defaults", async () => {
		const dep = deployment("a");
		dep.litellm_params.num_retries = 2;
		const fetch = jest.spyOn(global, "fetch").mockImplementation(async () => new Response('{"error":"failed"}', { status: 500 }));
		await expect(
			router([dep], { retry_policy: { InternalServerErrorRetries: 2 } }).acompletion("a", message, { num_retries: 0 }),
		).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(1);
	});
	it("continues a sibling fallback before first semantic output and updates spend identity", async () => {
		const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
		jest.spyOn(provider, "streamResponse").mockImplementation(async function* (response) {
			if (response.headers.get("x-test") === "b") throw new Error("before first chunk");
			yield { choices: [{ index: 0, delta: { content: "ok" } }] } as never;
		});
		jest.spyOn(ProviderRegistry.prototype, "getProvider").mockReturnValue(provider);
		jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
			const name = (JSON.parse(String(init?.body)) as { model: string }).model;
			return new Response(name === "a" ? '{"error":"unavailable"}' : "", {
				status: name === "a" ? 503 : 200,
				headers: { "x-test": name },
			});
		});
		const result = await router([deployment("a"), deployment("b"), deployment("c")], { fallbacks: [{ a: ["b", "c"] }] }).acompletion(
			"a",
			message,
			{ stream: true },
		);
		const chunks = [];
		for await (const chunk of result["stream"] as AsyncGenerator<unknown>) chunks.push(chunk);
		expect(chunks).toEqual([{ choices: [{ index: 0, delta: { content: "ok" } }] }]);
		expect((result["_spendInfo"] as { modelId: string }).modelId).toBe("c");
	});
	it("keeps falling back when the upstream breaks after envelope-only chunks", async () => {
		const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
		jest.spyOn(provider, "streamResponse").mockImplementation(async function* (response) {
			if (response.headers.get("x-test") === "a") {
				yield { choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] } as never;
				throw new TypeError("terminated");
			}
			yield { choices: [{ index: 0, delta: { content: "ok" } }] } as never;
		});
		jest.spyOn(ProviderRegistry.prototype, "getProvider").mockReturnValue(provider);
		jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
			const name = (JSON.parse(String(init?.body)) as { model: string }).model;
			return new Response("", { status: 200, headers: { "x-test": name } });
		});
		const result = await router([deployment("a"), deployment("b")], { fallbacks: [{ a: ["b"] }] }).acompletion("a", message, {
			stream: true,
		});
		const chunks: unknown[] = [];
		for await (const chunk of result["stream"] as AsyncGenerator<unknown>) chunks.push(chunk);
		expect(chunks).toEqual([
			{ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
			{ choices: [{ index: 0, delta: { content: "ok" } }] },
		]);
		expect((result["_spendInfo"] as { modelId: string }).modelId).toBe("b");
	});
	it("keeps falling back when the upstream breaks after reasoning-only output", async () => {
		const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
		jest.spyOn(provider, "streamResponse").mockImplementation(async function* (response) {
			if (response.headers.get("x-test") === "a") {
				yield { choices: [{ index: 0, delta: { reasoning_content: "thinking hard" }, finish_reason: null }] } as never;
				throw new TypeError("terminated");
			}
			yield { choices: [{ index: 0, delta: { content: "ok" } }] } as never;
		});
		jest.spyOn(ProviderRegistry.prototype, "getProvider").mockReturnValue(provider);
		jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
			const name = (JSON.parse(String(init?.body)) as { model: string }).model;
			return new Response("", { status: 200, headers: { "x-test": name } });
		});
		const result = await router([deployment("a"), deployment("b")], { fallbacks: [{ a: ["b"] }] }).acompletion("a", message, {
			stream: true,
		});
		const chunks: unknown[] = [];
		for await (const chunk of result["stream"] as AsyncGenerator<unknown>) chunks.push(chunk);
		expect(chunks).toEqual([
			{ choices: [{ index: 0, delta: { reasoning_content: "thinking hard" }, finish_reason: null }] },
			{ choices: [{ index: 0, delta: { content: "ok" } }] },
		]);
		expect((result["_spendInfo"] as { modelId: string }).modelId).toBe("b");
	});

	it("measures first chunk latency lazily without dividing by output token count", async () => {
		let now = 1000;
		jest.spyOn(Date, "now").mockImplementation(() => now);
		const provider = new OpenAICompatProvider("test-key", "https://example.invalid");
		jest.spyOn(provider, "streamResponse").mockImplementation(async function* () {
			now = 1400;
			yield { choices: [], usage: { completion_tokens: 100 } } as never;
		});
		const measured = buildStreamWithTtft(new Response(""), 1000, provider);
		expect(measured.ttft).toBe(0);
		for await (const _chunk of measured.stream) {
			/* consume */
		}
		expect(measured.ttft).toBe(400);
	});
	it("drops one unparseable Responses frame instead of failing the whole stream", async () => {
		// 生产回归（请求 c07e7787 的同类链路）：原生 Responses 上游在 200 的流里夹了半截 JSON，
		// 旧实现让 JSON.parse 的异常冒到 wrapStreamWithTtft，被兜成终结整条流的 { error } 块，
		// 客户端于是丢掉整段已经产出的答案。现在只丢这一帧，正常事件照旧下行。
		const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
		const body = [
			'event: response.created\ndata: {"type":"response.created","response":{"id":"resp_1","model":"deepseek-v4-flash"}}',
			'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"你',
			'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"好"}',
			'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1","status":"completed"}}',
			"data: [DONE]",
			"",
		].join("\n\n");
		const measured = buildStreamWithTtft(new Response(body, { status: 200 }), Date.now(), provider, "responses");
		const events: Record<string, unknown>[] = [];
		for await (const chunk of measured.stream) events.push(chunk as Record<string, unknown>);
		expect(events.some((event) => "error" in event)).toBe(false);
		expect(events.map((event) => event["type"])).toEqual(["response.created", "response.output_text.delta", "response.completed"]);
	});
	it("never yields a non-object Responses payload as an event", async () => {
		// 同一处的第二半：`data: []` 这类合法 JSON 但不是对象的数据，过去会被当成事件往下传，
		// 下游接着按 record 读字段才炸，错误位置离真正的坏帧很远。
		const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
		const body = ["data: []", 'event: response.completed\ndata: {"type":"response.completed","response":{"id":"resp_1"}}', ""].join(
			"\n\n",
		);
		const measured = buildStreamWithTtft(new Response(body, { status: 200 }), Date.now(), provider, "responses");
		const events: unknown[] = [];
		for await (const chunk of measured.stream) events.push(chunk);
		expect(events).toEqual([{ type: "response.completed", response: { id: "resp_1" } }]);
	});
	it("fails a Responses stream that ends at EOF without any terminal event", async () => {
		const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
		const body = 'data: {"type":"response.created","response":{"id":"resp_1","status":"in_progress","output":[]}}\n\n';
		const measured = buildStreamWithTtft(new Response(body, { status: 200 }), Date.now(), provider, "responses");
		const events: unknown[] = [];
		let thrown: unknown;
		try {
			for await (const chunk of measured.stream) events.push(chunk);
		} catch (error) {
			thrown = error;
		}
		expect(events).toEqual([{ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } }]);
		expect(thrown).toBeInstanceOf(ApiError);
		expect((thrown as Error).message).toContain("未返回终态事件");
	});
	it("uses percentile TTFT rather than last sample or total latency for streams", () => {
		const a = deployment("group", "a");
		const b = deployment("group", "b");
		const instance = router([a, b], {
			routing_strategy: RoutingStrategyName.LatencyBasedRouting,
			routing_strategy_args: { ttft_percentile: 0.9 },
		});
		for (const value of [100, 1, 1]) instance.recordDeploymentTtft(a, value);
		for (const value of [50, 50, 50]) instance.recordDeploymentTtft(b, value);
		expect(instance.getAvailableDeployment("group", message, { stream: true })?.deployment.model_info?.id).toBe("b");
	});
	it("counts tool schemas in context checks before invoking the provider", async () => {
		const dep = deployment("a");
		dep.model_info!.max_input_tokens = 50;
		const fetch = jest.spyOn(global, "fetch");
		await expect(
			router([dep], { pre_call_checks: true }).acompletion("a", message, { tools: [{ description: "large schema ".repeat(500) }] }),
		).rejects.toThrow("Context window");
		expect(fetch).not.toHaveBeenCalled();
	});
	it.each([true, false])("按用量路由只为执行占一次名额，预检 %s", async (pre) => {
		const dep = deployment("limited");
		dep.litellm_params.rpm = 3;
		const instance = router([dep], { pre_call_checks: pre, routing_strategy: RoutingStrategyName.UsageBasedRoutingV2 });
		const fetch = jest.spyOn(global, "fetch").mockImplementation(async () => new Response('{"choices":[]}'));
		expect(instance.getAvailableDeployment("limited")).not.toBeNull();
		await instance.acompletion("limited", message);
		await instance.acompletion("limited", message);
		expect(instance.getAvailableDeployment("limited")).toBeNull();
		expect(fetch).toHaveBeenCalledTimes(2);
	});
	it("本地判断工具超窗时只调用专用备用模型", async () => {
		const dep = deployment("small");
		dep.model_info!.max_input_tokens = 50;
		const fetch = jest.spyOn(global, "fetch").mockResolvedValue(new Response('{"choices":[]}'));
		const result = await router([dep, deployment("large")], {
			pre_call_checks: true,
			context_window_fallbacks: { small: ["large"] },
		}).acompletion("small", message, { tools: [{ description: "schema ".repeat(500) }] });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(result).toMatchObject({ _fallbackDepth: 1 });
	});
	it("combines exclusions, required and OR tags and uses the default pool for deny-only requests", () => {
		const a = deployment("a");
		a.litellm_params["tags"] = ["default", "eu", "fast"];
		const b = deployment("b");
		b.litellm_params["tags"] = ["us", "fast"];
		expect(filterDeploymentsByTags([a, b], {})).toEqual([a, b]);
		expect(filterDeploymentsByTags([a, b], { metadata: { tags: ["&fast", "!us"] } })).toEqual([a]);
		expect(filterDeploymentsByTags([a, b], { metadata: { tags: ["!eu"] } })).toEqual([]);
		expect(filterDeploymentsByTags([a, b], { metadata: { tags: ["us", "eu"] } })).toEqual([a, b]);
	});
	it("resolves service-unavailable/not-found/default retry policies by hierarchy", () => {
		expect(
			getRetryPolicyOverride(
				new ServiceUnavailableError("503"),
				{ InternalServerErrorRetries: 3, DefaultRetries: 1 },
				"a",
				undefined,
			),
		).toBe(3);
		expect(getRetryPolicyOverride(new NotFoundError("404"), { NotFoundErrorRetries: 0, DefaultRetries: 1 }, "a", undefined)).toBe(0);
		expect(getRetryPolicyOverride(new Error("network"), { DefaultRetries: 1 }, "a", undefined)).toBe(1);
	});
});

it("honors service-unavailable retry counts larger than deployment defaults", async () => {
	let attempts = 0;
	const fetch = jest.spyOn(global, "fetch").mockImplementation(async () => {
		attempts++;
		return new Response(attempts < 5 ? '{"error":"unavailable"}' : '{"choices":[]}', { status: attempts < 5 ? 503 : 200 });
	});
	try {
		await router([deployment("a"), deployment("a", "a2")], { retry_policy: { ServiceUnavailableErrorRetries: 4 } }).acompletion(
			"a",
			message,
		);
		expect(fetch).toHaveBeenCalledTimes(5);
	} finally {
		jest.restoreAllMocks();
	}
});

it("clamps a direct deployment's output budget to model_info.max_output_tokens and records the feature", async () => {
	const dep = deployment("a");
	dep.model_info = { ...(dep.model_info ?? {}), max_output_tokens: 49_152 };
	const fetchMock = jest
		.spyOn(global, "fetch")
		.mockImplementation(
			async () =>
				new Response(
					'data: {"id":"chatcmpl-clamped","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
					{ status: 200 },
				),
		);
	try {
		const features = await runWithAppliedFeatures(async () => {
			const result = await router([dep]).acompletion("a", message, { stream: true, max_completion_tokens: 128_000 });
			for await (const _chunk of result["stream"] as AsyncGenerator<unknown>) {
				/* consume */
			}
			return snapshotAppliedFeatures();
		});
		const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
		const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		expect(sentBody["max_completion_tokens"]).toBe(49_152);
		expect(features).toContainEqual({
			id: "output_limit:clamped",
			detail: "max_completion_tokens: 128000 → 49152",
		});
	} finally {
		jest.restoreAllMocks();
	}
});

it("isolates request tag routing for native selectors that do not receive optional parameters", async () => {
	const eu = deployment("group", "eu");
	eu.litellm_params["tags"] = ["eu"];
	const us = deployment("group", "us");
	us.litellm_params["tags"] = ["us"];
	const instance = router([eu, us]);
	const results = await Promise.all(
		["eu", "us"].map((tag) =>
			instance.runWithRequestRoutingParams({ metadata: { tags: [tag] } }, async () => {
				await Promise.resolve();
				return instance.getAvailableDeployment("group")?.deployment.model_info?.id;
			}),
		),
	);
	expect(results).toEqual(["eu", "us"]);
});

it("pins Responses connection credentials and URL to the selected deployment", async () => {
	const dep = deployment("native");
	dep.litellm_params.api_base = "https://approved.invalid/v1";
	dep.litellm_params["supported_endpoints"] = ["/v1/responses"];
	const fetch = jest.spyOn(global, "fetch").mockResolvedValue(new Response('{"object":"response","output":[]}'));
	try {
		await router([dep]).acompletion("native", message, {
			__litellm_call_type: "responses",
			__litellm_responses_body: { input: "hi", api_key: "client-key", api_base: "https://unapproved.invalid" },
			api_key: "client-key",
			api_base: "https://unapproved.invalid",
		});
		expect(fetch.mock.calls[0]?.[0]).toBe("https://approved.invalid/v1/responses");
		expect(sentHeaders(fetch.mock.calls[0])["authorization"]).toBe("Bearer test-provider-secret");
	} finally {
		jest.restoreAllMocks();
	}
});

it("aborts a pending stream and releases its deployment slot when the consumer returns", async () => {
	const dep = deployment("a");
	dep.litellm_params["max_parallel_requests"] = 1;
	let aborted = false;
	const fetch = jest.spyOn(global, "fetch").mockImplementation(
		async (_url, init) =>
			new Response(
				new ReadableStream({
					start(controller) {
						init?.signal?.addEventListener("abort", () => {
							aborted = true;
							controller.error(new DOMException("cancelled", "AbortError"));
						});
					},
				}),
			),
	);
	try {
		const instance = router([dep]);
		const result = await instance.acompletion("a", message, { stream: true });
		const stream = result["stream"] as AsyncGenerator<unknown>;
		const pending = stream.next();
		await Promise.resolve();
		await stream.return(undefined);
		await pending;
		expect(aborted).toBe(true);
		const next = await instance.acompletion("a", message, { stream: true });
		await (next["stream"] as AsyncGenerator<unknown>).return(undefined);
	} finally {
		fetch.mockRestore();
	}
});

it("redacts connection credentials from a failure after stream output without replaying it", async () => {
	const secret = "credential-resolved-outside-deployment";
	const provider = new OpenAICompatProvider(secret, "https://example.invalid/v1");
	const transform = provider.transformRequest.bind(provider);
	jest.spyOn(provider, "transformRequest").mockImplementation((model, messages, params) => {
		const request = transform(model, messages, params);
		return { ...request, headers: { ...request.headers, Authorization: `Bearer ${secret}` } };
	});
	jest.spyOn(ProviderRegistry.prototype, "getProvider").mockReturnValue(provider);
	jest.spyOn(provider, "streamResponse").mockImplementation(async function* () {
		yield { choices: [{ delta: { content: "ok" } }] } as never;
		throw new Error(`upstream rejected ${secret}`);
	});
	const fetch = jest.spyOn(global, "fetch").mockResolvedValue(new Response(""));
	try {
		const result = await router([deployment("a"), deployment("b")], { fallbacks: [{ a: ["b"] }] }).acompletion("a", message, {
			stream: true,
		});
		const chunks = [];
		for await (const chunk of result["stream"] as AsyncGenerator<unknown>) chunks.push(chunk);
		expect(JSON.stringify(chunks)).not.toContain(secret);
		expect(JSON.stringify(chunks)).toContain("********");
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		jest.restoreAllMocks();
	}
});

it("attempts each configured streaming fallback only once when all fail before output", async () => {
	const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
	jest.spyOn(provider, "streamResponse").mockImplementation(async function* () {
		throw new Error("pre-output failure");
	});
	jest.spyOn(ProviderRegistry.prototype, "getProvider").mockReturnValue(provider);
	const attempted: string[] = [];
	jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
		attempted.push(JSON.parse(String(init?.body)).model);
		return new Response("");
	});
	try {
		const result = await router([deployment("a"), deployment("b"), deployment("c")], { fallbacks: [{ a: ["b", "c"] }] }).acompletion(
			"a",
			message,
			{ stream: true },
		);
		await expect(
			(async () => {
				for await (const _ of result["stream"] as AsyncGenerator<unknown>) {
				}
			})(),
		).rejects.toThrow("pre-output failure");
		expect(attempted).toEqual(["a", "b", "c"]);
	} finally {
		jest.restoreAllMocks();
	}
});

it("cancels a fallback still waiting for response headers without retrying another group", async () => {
	const provider = new OpenAICompatProvider("test-key", "https://example.invalid/v1");
	jest.spyOn(provider, "streamResponse").mockImplementation(async function* () {
		throw new Error("primary pre-output failure");
	});
	jest.spyOn(ProviderRegistry.prototype, "getProvider").mockReturnValue(provider);
	let connecting!: () => void;
	const waiting = new Promise<void>((resolve) => {
		connecting = resolve;
	});
	const attempted: string[] = [];
	let aborted = false;
	jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
		const name = JSON.parse(String(init?.body)).model;
		attempted.push(name);
		if (name === "a") return new Response("");
		return await new Promise<Response>((_resolve, reject) => {
			connecting();
			init?.signal?.addEventListener("abort", () => {
				aborted = true;
				reject(new DOMException("cancelled", "AbortError"));
			});
		});
	});
	try {
		const result = await router([deployment("a"), deployment("b"), deployment("c")], { fallbacks: [{ a: ["b", "c"] }] }).acompletion(
			"a",
			message,
			{ stream: true },
		);
		const stream = result["stream"] as AsyncGenerator<unknown>;
		const pending = stream.next();
		await waiting;
		await stream.return(undefined);
		await pending;
		expect(aborted).toBe(true);
		expect(attempted).toEqual(["a", "b"]);
	} finally {
		jest.restoreAllMocks();
	}
});
