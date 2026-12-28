import express from "express";
import { httpMetricsMiddleware } from "../observability/HttpMetrics";
import { recentSlowRequests } from "../observability/SlowRequestLog";
import { buildObservabilitySummary } from "../observability/ObservabilityReport";
import { performance } from "node:perf_hooks";
import request from "supertest";
import { formatAnthropicPingEvent, registerAnthropicMessagesEndpoints } from "./AnthropicMessagesEndpoint";
import { dbConfigProvider } from "../core/config/DbConfigProvider";
import * as ActiveRequestStore from "../spend/ledger/ActiveRequestStore";
import * as SpendSettlementWriter from "../spend/ledger/SpendSettlementWriter";
import { SpendLogStatus } from "../types/spend";
import * as VisionCapability from "../capabilities/VisionCapability";
import * as WebCapability from "../capabilities/WebCapability";
import * as ImageGenerationCapability from "../capabilities/ImageGenerationCapability";
import * as BuiltinCapabilityRunner from "../capabilities/BuiltinCapabilityRunner";
import { DeepSeekProvider } from "../providers/DeepSeekProvider";
import { OpenAICompatProvider } from "../providers/OpenAICompatProvider";
import { llmThinkingReplayDowngradesTotal } from "../observability/MetricCatalog";

const runtimeConfig = { generalSettings: {} };

jest.mock("../core/config", () => ({ getConfig: () => runtimeConfig }));

function sseResponse(events: Record<string, unknown>[]): Response {
	const body = events.map((event) => `event: ${String(event["type"])}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	return new globalThis.Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

interface BuildAppSettings {
	observe?: boolean;
	/** 覆盖 provider 返回的上游 URL，用来验证目的地相关的计费头策略。 */
	upstreamUrl?: string;
	reasoningEffortOverride?: string;
	forcedReasoningEffort?: string;
	enabledBuiltinCapabilities?: Array<"vision" | "web" | "image_generation">;
	sendEarlyKeepalive?: boolean;
}

function buildApp(settings: BuildAppSettings = {}) {
	const deployment = {
		model_name: "native-group",
		litellm_params: { model: "anthropic/upstream-model", api_key: "provider-key", custom_llm_provider: "anthropic" },
		model_info: {
			id: "dep-native",
			...(settings.reasoningEffortOverride ? { override_reasoning_effort: settings.reasoningEffortOverride } : {}),
			...(settings.forcedReasoningEffort ? { force_reasoning_effort: settings.forcedReasoningEffort } : {}),
			...(settings.enabledBuiltinCapabilities ? { enabled_builtin_capabilities: settings.enabledBuiltinCapabilities } : {}),
		},
	};
	const provider = {
		transformRequest: jest.fn().mockReturnValue({
			url: settings.upstreamUrl ?? "https://provider.example/v1/messages",
			method: "POST",
			headers: { "x-api-key": "provider-key" },
			body: {},
		}),
	};
	const router = {
		getDeployments: jest.fn().mockReturnValue([deployment]),
		getAvailableDeployment: jest.fn().mockReturnValue({ deployment: deployment, provider: provider }),
		getNextFallback: jest.fn().mockReturnValue(null),
		resolveModelGroupWithTrace: jest.fn((model: string) =>
			model === "native-group"
				? {
						inputModel: model,
						resolvedModel: "resolved-native-group",
						resolutionPath: [model, "nested-native-alias", "resolved-native-group"],
					}
				: { inputModel: model, resolvedModel: model, resolutionPath: [model] },
		),
		recordDeploymentSuccess: jest.fn(),
		recordDeploymentFailure: jest.fn(),
		hasModel: jest.fn().mockReturnValue(true),
		getNoAvailableDeploymentInfo: jest.fn().mockReturnValue({ cooldownSeconds: 60, cooldownList: [], preCallChecks: false }),
		maxFallbacks: 3,
	};
	const app = express();
	if (settings.observe) {
		app.use(httpMetricsMiddleware);
	}
	app.use(express.json());
	app.use((req, res, next) => {
		req.auth = { api_key: "sk-test", user_id: "user-1" } as never;
		next();
		if (settings.sendEarlyKeepalive) {
			// Model selection is now waiting upstream, as when the keepalive timer fires.
			res.setHeader("Content-Type", "text/event-stream");
			res.write(formatAnthropicPingEvent());
		}
	});
	const expressRouter = express.Router();
	const db: {
		transaction: jest.Mock;
		select: jest.Mock;
		delete: jest.Mock;
		insert: jest.Mock;
	} = {
		transaction: jest.fn(async (callback: (tx: unknown) => Promise<unknown>): Promise<unknown> => await callback(db)),
		select: jest.fn(() => ({
			from: jest.fn(() => ({
				where: jest.fn(() => ({
					limit: jest.fn().mockResolvedValue([]),
				})),
			})),
		})),
		delete: jest.fn(() => ({
			where: jest.fn().mockResolvedValue(undefined),
		})),
		insert: jest.fn(() => ({
			values: jest.fn(() => ({
				onConflictDoNothing: jest.fn(() => ({
					returning: jest.fn().mockResolvedValue([{ requestId: "active-request" }]),
				})),
			})),
		})),
	};
	registerAnthropicMessagesEndpoints(expressRouter, router as never, undefined, db as never);
	expressRouter.get("/v1/files", (_req, res) => res.json({ object: "list", data: [] }));
	app.use(expressRouter);
	(app as unknown as { __router: typeof router }).__router = router;
	return app;
}

/** 读取 fetch 收到的请求头：上游改写成 Headers 后对象断言不再成立（键统一小写）。 */
function sentHeaders(call: unknown[] | undefined): Record<string, string> {
	const init = call?.[1] as { headers?: unknown } | undefined;
	const headers = init?.headers;
	const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries((headers ?? {}) as Record<string, string>);
	return Object.fromEntries(entries.map(([key, value]) => [key.toLowerCase(), String(value)]));
}

describe("native Anthropic streaming SpendLog", () => {
	let spendSpy: jest.SpyInstance;
	let previousStorePrompts: string | undefined;

	beforeEach(() => {
		previousStorePrompts = process.env["STORE_PROMPTS_IN_SPEND_LOGS"];
		process.env["STORE_PROMPTS_IN_SPEND_LOGS"] = "true";
		spendSpy = jest
			.spyOn(SpendSettlementWriter, "trackSpendLog")
			.mockResolvedValue({ status: "committed", requestId: "request-1", spend: 0 });
	});

	afterEach(() => {
		if (previousStorePrompts === undefined) {
			delete process.env["STORE_PROMPTS_IN_SPEND_LOGS"];
		} else {
			process.env["STORE_PROMPTS_IN_SPEND_LOGS"] = previousStorePrompts;
		}
		jest.restoreAllMocks();
	});

	it.each([true, false])("上游要求等待 120 秒时，冷却决策和客户端同时收到该时间 (stream=%s)", async (stream) => {
		const app = buildApp();
		const router = (app as unknown as { __router: { recordDeploymentFailure: jest.Mock } }).__router;
		jest.spyOn(global, "fetch").mockResolvedValueOnce(
			new Response('{"error":"busy"}', { status: 429, headers: { "retry-after": "120" } }),
		);
		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", max_tokens: 10, messages: [{ role: "user", content: "hello" }], stream });
		expect(router.recordDeploymentFailure.mock.calls[0]?.[1]).toMatchObject({ retryAfterSeconds: 120 });
		expect(response.status).toBe(429);
		expect(response.headers["retry-after"]).toBe("120");
	});

	it.each([
		{ stream: false, failure: "http" },
		{ stream: true, failure: "http" },
		{ stream: false, failure: "network" },
		{ stream: true, failure: "network" },
	])("records the actual failed fallback for Messages $stream / $failure", async ({ stream, failure }) => {
		const app = buildApp();
		const router = (
			app as unknown as {
				__router: {
					getAvailableDeployment: jest.Mock;
					getNextFallback: jest.Mock;
				};
			}
		).__router;
		const first = router.getAvailableDeployment("native-group");
		const finalDeployment = {
			model_name: "fallback-group",
			litellm_params: { model: "MiniMax-M3.1-Flash", custom_llm_provider: "minimax" },
			model_info: { id: "dep-final" },
		};
		router.getAvailableDeployment.mockImplementation((model: string) =>
			model === "native-group" ? first : { deployment: finalDeployment, provider: first.provider },
		);
		router.getNextFallback.mockImplementation((model: string) => (model === "native-group" ? "fallback-group" : null));
		const fetchMock = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(new Response('{"error":"initial unavailable"}', { status: 503 }));
		if (failure === "network") {
			fetchMock.mockRejectedValueOnce(new TypeError("final connection failed"));
		} else {
			fetchMock.mockResolvedValueOnce(new Response('{"error":"final overloaded"}', { status: 529 }));
		}
		await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", max_tokens: 10, messages: [{ role: "user", content: "hello" }], stream });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			model: "MiniMax-M3.1-Flash",
			model_group: "native-group",
			model_id: "dep-final",
			custom_llm_provider: "minimax",
		});
	});

	it("客户端在建立上游连接前断开时按 aborted 落账，不算失败", async () => {
		jest.spyOn(global, "fetch").mockRejectedValue(new DOMException("客户端在响应完成前断开连接（/v1/messages）", "AbortError"));
		const app = buildApp();

		await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true });

		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Aborted,
			metadata: { termination_reason: "client_disconnected" },
		});
	});

	it("上游在流中因客户端取消而中断时按 aborted 落账，保留已产生的正文", async () => {
		const encoder = new TextEncoder();
		let emitted = false;
		const stream = new ReadableStream<Uint8Array>({
			pull: function (controller) {
				if (emitted) {
					controller.error(new DOMException("客户端在响应完成前断开连接（/v1/messages）", "AbortError"));
					return;
				}
				emitted = true;
				controller.enqueue(
					encoder.encode(
						[
							`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "upstream", type: "message", role: "assistant", model: "upstream", content: [], usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
							`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`,
							`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } })}\n\n`,
						].join(""),
					),
				);
			},
		});
		jest.spyOn(global, "fetch").mockResolvedValue(new globalThis.Response(stream, { status: 200 }));
		const app = buildApp();

		await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Aborted,
			metadata: { termination_reason: "client_disconnected" },
			response: expect.objectContaining({ content: [{ type: "text", text: "partial" }] }),
		});
	});

	it("聚合标准事件、cache usage、thinking/signature 与 tool partial JSON", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue(
			sseResponse([
				{
					type: "message_start",
					message: {
						id: "upstream-id",
						type: "message",
						role: "assistant",
						model: "upstream-model",
						content: [],
						usage: { input_tokens: 4, output_tokens: 0, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
				{ type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "", signature: "" } },
				{ type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: "think" } },
				{ type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "sig" } },
				{ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tool-1", name: "lookup", input: {} } },
				{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"q":' } },
				{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"x"}' } },
				{ type: "content_block_stop", index: 2 },
				{ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 6 } },
				{ type: "message_stop" },
			]),
		);
		const app = buildApp();

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).toContain("event: message_stop");
		expect(response.text).toContain('"model":"native-group"');
		expect(response.text).toContain(
			'"usage":{"input_tokens":4,"output_tokens":0,"cache_creation_input_tokens":2,"cache_read_input_tokens":3}',
		);
		expect(response.text).not.toContain('"model":"upstream-model"');
		expect(global.fetch).toHaveBeenCalledWith(
			"https://provider.example/v1/messages",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		const syntheticId = /"id":"(msg_[^"]+)"/.exec(response.text)?.[1];
		expect(syntheticId).toBeDefined();
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Success,
			prompt_tokens: 9,
			completion_tokens: 6,
			cache_creation_input_tokens: 2,
			cache_read_input_tokens: 3,
			metadata: {
				fallback_models: ["native-group"],
				model_resolution_chain: [
					{
						fallback_index: 0,
						input_model: "native-group",
						resolved_model: "resolved-native-group",
						resolution_path: ["native-group", "nested-native-alias", "resolved-native-group"],
					},
				],
			},
			response: {
				id: syntheticId,
				type: "message",
				role: "assistant",
				model: "native-group",
				content: [
					{ type: "text", text: "hello" },
					{ type: "thinking", thinking: "think", signature: "sig" },
					{ type: "tool_use", id: "tool-1", name: "lookup", input: { q: "x" } },
				],
				stop_reason: "tool_use",
				stop_sequence: null,
				usage: { input_tokens: 4, output_tokens: 6, cache_creation_input_tokens: 2, cache_read_input_tokens: 3 },
			},
		});
	});

	it("keep-alive ping 携带 Anthropic 事件 discriminator", async () => {
		expect(formatAnthropicPingEvent()).toBe('event: ping\ndata: {"type":"ping"}\n\n');
	});

	function enableWebCapability(): void {
		jest.spyOn(dbConfigProvider, "getParam").mockImplementation(async (param: string) =>
			param === "builtin_capabilities"
				? {
						web: {
							enabled: true,
							handler_model: "network-model",
							fallback_models: [],
							max_iterations: 3,
							max_output_tokens: 1024,
						},
					}
				: {},
		);
	}

	const firstMessage = {
		type: "message_start",
		message: {
			id: "upstream",
			type: "message",
			role: "assistant",
			content: [],
			usage: { input_tokens: 3 },
		},
	};
	const messageEnd = { type: "message_stop" };
	const textStart = {
		type: "content_block_start",
		index: 0,
		content_block: { type: "text", text: "" },
	};
	interface ClientStreamEvent {
		type: string;
		index?: number;
		message?: { id: string; generated_images?: unknown[] };
		content_block?: { type: string; id?: string };
		delta?: { text?: string; generated_images?: unknown[] };
		usage?: Record<string, number>;
	}
	const eventsFrom = (text: string): ClientStreamEvent[] =>
		text
			.split("\n")
			.filter((line) => line.startsWith("data: "))
			.map((line) => JSON.parse(line.slice(6)));
	const asSse = (events: Record<string, unknown>[]): Uint8Array =>
		new TextEncoder().encode(events.map((event) => "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n").join(""));

	it.each([false, true])("公开正文是否已发送=%s 时，生成图片在同一条 Messages 流交付一次", async (startedEarly) => {
		jest.spyOn(WebCapability, "prepareAnthropicWebRequest").mockResolvedValue(undefined);
		jest.spyOn(VisionCapability, "prepareAnthropicVisionRequest").mockResolvedValue(undefined);
		jest.spyOn(ImageGenerationCapability, "resolveImageGenerationCapability").mockResolvedValue({
			handlerModel: "gpt-image-test",
			fallbackModels: [],
			maxIterations: 4,
			maxOutputTokens: 32768,
			alwaysInject: true,
		} as never);
		const generatedImage = {
			id: "img-test",
			type: "image",
			source: { type: "base64", media_type: "image/png", data: "cG5n" },
			action: "create",
		};
		jest.spyOn(global, "fetch").mockResolvedValue(
			sseResponse([
				firstMessage,
				textStart,
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "done" },
				},
				{ type: "content_block_stop", index: 0 },
				messageEnd,
			]),
		);
		const runnerSpy = jest
			.spyOn(BuiltinCapabilityRunner, "runAnthropicBuiltinCapabilityAgentLoop")
			.mockImplementation(async (_router, _model, body, complete) => {
				const response = startedEarly
					? await complete(body)
					: {
							id: "msg-image",
							type: "message",
							role: "assistant",
							content: [{ type: "text", text: "done" }],
							stop_reason: "end_turn",
							usage: { input_tokens: 2, output_tokens: 1 },
						};
				return {
					body: body,
					response: {
						...response,
						generated_images: [generatedImage],
						_builtinPrivateImageToolCalls: [
							{
								id: "call-create",
								name: "litellm__image_create",
								arguments: { prompt: "a poster" },
							},
						],
					},
				};
			});
		const app = buildApp();

		const response = await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				messages: [{ role: "user", content: "create an image" }],
				stream: true,
			})
			.expect(200);

		expect(runnerSpy).toHaveBeenCalledTimes(1);
		const events = eventsFrom(response.text);
		const start = events.find((event) => event.type === "message_start")!.message!;
		const end = events.find((event) => event.type === "message_delta")!.delta!;
		expect(start.generated_images ?? end.generated_images).toEqual([generatedImage]);
		expect(startedEarly ? start.generated_images : end.generated_images).toBeUndefined();
		expect(events.at(-1)?.type).toBe("message_stop");
		const log = spendSpy.mock.calls[0]?.[1];
		expect(log.response).toMatchObject({
			id: start.id,
			content: [{ type: "text", text: "done" }],
			generated_images: [generatedImage],
		});
		// 主模型的私有工具调用只进 SpendLog，不能随 SSE 下发给客户端。
		expect(response.text).not.toContain("_builtinPrivateImageToolCalls");
		expect(response.text).not.toContain("call-create");
	});

	it("能力分支在上游尚未结束时向客户端写出思考，私有续轮最终只下发选中的公开工具", async () => {
		enableWebCapability();
		const thinking = {
			type: "content_block_delta",
			index: 0,
			delta: { type: "thinking_delta", thinking: "working" },
		};
		const tool = (index: number, id: string, name: string) => ({
			type: "content_block_start",
			index: index,
			content_block: { type: "tool_use", id: id, name: name, input: {} },
		});
		const stop = (index: number) => ({
			type: "content_block_stop",
			index: index,
		});
		const toolReason = {
			type: "message_delta",
			delta: { stop_reason: "tool_use" },
			usage: { output_tokens: 5 },
		};
		let control!: ReadableStreamDefaultController<Uint8Array>;
		const upstream = new ReadableStream<Uint8Array>({
			start(controller) {
				control = controller;
				controller.enqueue(
					asSse([
						firstMessage,
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "thinking", thinking: "" },
						},
						thinking,
					]),
				);
			},
		});
		const fetch = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				new Response(upstream, {
					headers: { "content-type": "text/event-stream" },
				}),
			)
			.mockResolvedValueOnce(
				sseResponse([
					firstMessage,
					textStart,
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "ready" },
					},
					stop(0),
					tool(1, "public-final", "lookup"),
					{
						type: "content_block_delta",
						index: 1,
						delta: { type: "input_json_delta", partial_json: '{"q":"x"}' },
					},
					stop(1),
					toolReason,
					messageEnd,
				]),
			);
		let released = false;
		const release = (): void => {
			if (released) return;
			released = true;
			control.enqueue(
				asSse([
					stop(0),
					tool(1, "public-sibling", "lookup"),
					stop(1),
					tool(2, "private-call", "litellm__web_search"),
					stop(2),
					toolReason,
					messageEnd,
				]),
			);
			control.close();
		};
		const deadline = setTimeout(release, 2000);
		let readBeforeRelease = false;
		try {
			const response = await request(buildApp({ enabledBuiltinCapabilities: ["web"], sendEarlyKeepalive: true }))
				.post("/v1/messages")
				.send({
					model: "native-group",
					stream: true,
					messages: [{ role: "user", content: "Search" }],
					tools: [{ name: "lookup", input_schema: { type: "object" } }],
				})
				.buffer(true)
				.parse((incoming, done) => {
					let text = "";
					incoming.on("data", (data) => {
						text += data.toString();
						if (!readBeforeRelease && !released && text.includes("working")) {
							readBeforeRelease = true;
							setTimeout(release, 20);
						}
					});
					incoming.on("end", () => done(null, { text }));
				})
				.expect(200);
			expect(readBeforeRelease).toBe(true);
			expect(fetch).toHaveBeenCalledTimes(2);
			const text = response.body.text as string;
			const events = eventsFrom(text);
			expect(events[0]?.type).toBe("ping");
			expect(events.filter((event) => event.type === "message_start")).toHaveLength(1);
			expect(events.filter((event) => event.type === "message_stop")).toHaveLength(1);
			expect(events.filter((event) => event.type === "content_block_start").map((event) => event.index)).toEqual([0, 1, 2]);
			expect(events.filter((event) => event.type === "content_block_stop").map((event) => event.index)).toEqual([0, 1, 2]);
			expect(events.filter((event) => event.type === "content_block_delta").map((event) => event.delta)).toEqual([
				thinking.delta,
				{ type: "text_delta", text: "ready" },
				{ type: "input_json_delta", partial_json: '{"q":"x"}' },
			]);
			expect(text).not.toMatch(/public-sibling|private-call|litellm__web_search/);
			expect(events.find((event) => event.content_block?.type === "tool_use")?.content_block?.id).toBe("public-final");
			const terminal = events.find((event) => event.type === "message_delta");
			expect(terminal?.usage).toMatchObject({
				input_tokens: 6,
				output_tokens: 10,
			});
			const log = spendSpy.mock.calls.map((call) => call[1]).find((log) => log.proxy_server_request?.url === "/v1/messages");
			expect(log.response.content).toEqual([
				{ type: "thinking", thinking: "working" },
				{ type: "text", text: "ready" },
				{
					type: "tool_use",
					id: "public-final",
					name: "lookup",
					input: { q: "x" },
				},
			]);
			expect(new Date(log.endTime).getTime() - new Date(log.completionStartTime).getTime()).toBeGreaterThanOrEqual(15);
		} finally {
			clearTimeout(deadline);
			release();
		}
	});

	it("内置能力失败的结束时间不计入最终检查点写入", async () => {
		enableWebCapability();
		const app = buildApp({ enabledBuiltinCapabilities: ["web"] });
		jest.spyOn(global, "fetch").mockResolvedValueOnce(
			sseResponse([
				firstMessage,
				textStart,
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } },
				{ type: "error", error: { type: "overloaded_error", message: "unavailable" } },
			]),
		);
		const start = Date.now();
		const checkpoint = jest.spyOn(ActiveRequestStore, "checkpointActiveRequest").mockImplementation(async () => {
			jest.setSystemTime(start + 5000);
			return true;
		});
		jest.useFakeTimers({ now: start, doNotFake: ["nextTick", "queueMicrotask", "setImmediate", "clearImmediate"] });
		try {
			await request(app)
				.post("/v1/messages")
				.send({ model: "native-group", stream: true, messages: [{ role: "user", content: "hi" }] })
				.expect(200);
			expect(checkpoint).toHaveBeenCalledTimes(1);
			expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
				status: SpendLogStatus.Failure,
				endTime: new Date(start).toISOString(),
			});
		} finally {
			jest.useRealTimers();
		}
	});

	it("公开增量之后上游失败，已写内容保留且不会重试或发出成功终态", async () => {
		enableWebCapability();
		const app = buildApp({ enabledBuiltinCapabilities: ["web"] });
		const router = (app as unknown as { __router: { getNextFallback: jest.Mock } }).__router;
		router.getNextFallback.mockReturnValue("other-group");
		const fetch = jest.spyOn(global, "fetch").mockResolvedValueOnce(
			sseResponse([
				firstMessage,
				textStart,
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "partial" },
				},
				{
					type: "error",
					error: { type: "overloaded_error", message: "unavailable" },
				},
			]),
		);
		const response = await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				stream: true,
				messages: [{ role: "user", content: "hi" }],
			})
			.expect(200);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(router.getNextFallback).not.toHaveBeenCalled();
		const events = eventsFrom(response.text);
		expect(events.filter((e) => e.type === "content_block_delta").map((e) => e.delta?.text)).toEqual(["partial"]);
		expect(events.at(-1)?.type).toBe("error");
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			completionStartTime: expect.any(String),
			response: { content: [{ type: "text", text: "partial" }] },
		});
	});

	it("只有 message_start、空文本和终态的 Messages 流没有首字", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue(
			sseResponse([
				firstMessage,
				textStart,
				{ type: "ping" },
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "" },
				},
				{ type: "content_block_stop", index: 0 },
				messageEnd,
			]),
		);
		await request(buildApp())
			.post("/v1/messages")
			.send({
				model: "native-group",
				stream: true,
				messages: [{ role: "user", content: "hi" }],
			})
			.expect(200);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Success,
			completionStartTime: null,
		});
	});

	it("非流式成功日志保存 alias 解析链并保留原始 fallback 首项", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "msg-non-stream",
					type: "message",
					role: "assistant",
					model: "upstream-model",
					content: [{ type: "text", text: "hello" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 2, output_tokens: 1 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const app = buildApp();

		await request(app)
			.post("/v1/messages")
			.set("anthropic-version", "2025-01-01")
			.set("anthropic-beta", "feature-a,feature-b")
			.send({
				model: "native-group",
				messages: [{ role: "user", content: "hello" }],
				stream: false,
				api_key: "request-internal-key",
				anthropic_version: "body-version-must-not-leak",
			})
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		expect(sentHeaders(fetchSpy.mock.calls[0])).toMatchObject({
			"anthropic-version": "2025-01-01",
			"anthropic-beta": "feature-a,feature-b",
		});
		const upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		expect(upstreamBody).not.toHaveProperty("api_key");
		expect(upstreamBody).not.toHaveProperty("anthropic_version");
		expect(upstreamBody).toMatchObject({ model: "upstream-model" });
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Success,
			metadata: {
				fallback_models: ["native-group"],
				model_resolution_chain: [
					{
						fallback_index: 0,
						input_model: "native-group",
						resolved_model: "resolved-native-group",
						resolution_path: ["native-group", "nested-native-alias", "resolved-native-group"],
					},
				],
			},
		});
	});

	it("强制思考强度覆盖调用方的 effort 并保留 output_config 其他字段", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "msg-effort",
					type: "message",
					role: "assistant",
					model: "upstream-model",
					content: [{ type: "text", text: "ok" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);

		await request(buildApp({ forcedReasoningEffort: "xhigh" }))
			.post("/v1/messages")
			.send({
				model: "native-group",
				messages: [{ role: "user", content: "hello" }],
				output_config: { effort: "low", format: { type: "json_schema" } },
			})
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		expect(JSON.parse(String(init?.body))).toMatchObject({
			output_config: { effort: "xhigh", format: { type: "json_schema" } },
		});
	});

	it("默认思考强度只在请求未指定 effort 时生效", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockImplementation(
			async () =>
				new globalThis.Response(
					JSON.stringify({
						id: "msg-default-effort",
						type: "message",
						role: "assistant",
						model: "upstream-model",
						content: [{ type: "text", text: "ok" }],
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);
		const app = buildApp({ reasoningEffortOverride: "xhigh" });

		await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }] })
			.expect(200);
		await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], output_config: { effort: "low" } })
			.expect(200);

		const sentBodies = fetchSpy.mock.calls.map((call) => JSON.parse(String((call[1] as RequestInit | undefined)?.body)));
		expect(sentBodies[0]).toMatchObject({ output_config: { effort: "xhigh" } });
		expect(sentBodies[1]).toMatchObject({ output_config: { effort: "low" } });
	});

	it("流失败时保存 partial response，非法 tool JSON 保留原始字符串", async () => {
		const encoder = new TextEncoder();
		let emitted = false;
		const stream = new ReadableStream<Uint8Array>({
			pull: function (controller) {
				if (emitted) {
					controller.error(new Error("native stream broke"));
					return;
				}
				emitted = true;
				controller.enqueue(
					encoder.encode(
						[
							`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "upstream", type: "message", role: "assistant", model: "upstream", content: [], usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
							`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "lookup", input: {} } })}\n\n`,
							`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{bad" } })}\n\n`,
							`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
						].join(""),
					),
				);
			},
		});
		jest.spyOn(global, "fetch").mockResolvedValue(new globalThis.Response(stream, { status: 200 }));
		const app = buildApp();

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).toContain("event: error");
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			response: expect.objectContaining({
				content: [{ type: "tool_use", id: "tool-1", name: "lookup", input: "{bad" }],
			}),
			error_information: expect.objectContaining({ error_message: expect.stringContaining("native stream broke") }),
		});
	});

	it("message_stop 是终态，忽略其后的残留事件", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				[
					`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "upstream", type: "message", role: "assistant", model: "upstream", content: [], usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n`,
					`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } })}\n\n`,
					`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
					"event: trailing\ndata: {not-json}\n\n",
				].join(""),
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			),
		);
		const app = buildApp({ observe: true });

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).toContain("event: message_stop");
		expect(response.text).not.toContain("event: error");
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ status: SpendLogStatus.Success });
		const timing = spendSpy.mock.calls[0]?.[1].metadata.messages_stream;
		expect(timing.thinking_frames).toBe(0);
		expect(timing.answer_ms).toBeUndefined();
		expect(timing.flush_ms).toBeUndefined();
	});

	it("答案前没有可换候选时，流内 error 原样收尾并登记 deployment 失败", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue(
			sseResponse([
				{
					type: "message_start",
					message: {
						id: "upstream-error",
						type: "message",
						role: "assistant",
						model: "upstream-model",
						content: [],
						usage: { input_tokens: 20_000, output_tokens: 0 },
					},
				},
				{
					type: "error",
					error: {
						type: "service_unavailable_error",
						message: "Upstream temporarily unavailable",
					},
				},
			]),
		);
		const app = buildApp();
		const router = (app as unknown as { __router: { recordDeploymentFailure: jest.Mock } }).__router;

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text.match(/event: error/g)).toHaveLength(1);
		expect(response.text).toContain('"type":"service_unavailable_error"');
		expect(response.text).not.toContain("Provider stream ended before message_stop");
		expect(response.text).not.toContain("event: message_stop");
		expect(router.recordDeploymentFailure).toHaveBeenCalledWith(
			expect.objectContaining({ model_name: "native-group" }),
			expect.objectContaining({ name: "ForwardedAnthropicStreamError" }),
		);
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			error_information: {
				error_type: "ForwardedAnthropicStreamError",
				error_message: "service_unavailable_error: Upstream temporarily unavailable",
			},
		});
	});

	it("思考期间上游跨多次读取，慢请求和结算都能区分等待与写出，签名不计为思考", async () => {
		const app = buildApp({ observe: true });
		let now = 1000;
		jest.spyOn(performance, "now").mockImplementation(() => now);
		const chunks = [
			[firstMessage, { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }],
			[{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "private-one" } }],
			[{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "private-two" } }],
			[
				{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "hidden" } },
				{ type: "content_block_stop", index: 0 },
			],
			[
				{ type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "lookup", id: "t", input: {} } },
				messageEnd,
			],
		];
		const elapsed = [100, 200, 12000, 500, 1000];
		let i = 0;
		jest.spyOn(global, "fetch").mockImplementation(
			async () =>
				new Response(
					new ReadableStream<Uint8Array>(
						{
							pull(controller) {
								now += elapsed[i]!;
								controller.enqueue(
									new TextEncoder().encode(
										chunks[i++]!.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""),
									),
								);
								if (i === chunks.length) {
									controller.close();
								}
							},
						},
						{ highWaterMark: 0 },
					),
					{ status: 200 },
				),
		);
		await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);
		const timing = recentSlowRequests(1)[0]?.messages_stream;
		expect(timing).toMatchObject({
			attempt: 1,
			source_first_ms: 100,
			source_thinking_frames: 2,
			source_first_thinking_ms: 300,
			source_last_thinking_ms: 12300,
			first_frame_ms: 100,
			first_thinking_ms: 300,
			last_thinking_ms: 12300,
			thinking_span_ms: 12000,
			thinking_frames: 2,
			buffered_frames: 6,
			answer_ms: 13800,
			source_answer_ms: 13800,
			source_read_ms: 13700,
			wait_ms: 13700,
			max_wait_ms: 12000,
			handling_ms: 0,
			flush_ms: 0,
		});
		expect(JSON.stringify(timing)).not.toMatch(/private|hidden|lookup/);
		expect(spendSpy.mock.calls[0]?.[1].metadata.messages_stream).toEqual(timing);
		expect(buildObservabilitySummary().llm.messages_stream["wait_ms"]?.mean_ms).toBe(13700);
	});

	it("首页答案内容之前的上游流内 error 会换 fallback 候选重播，不把错误帧发给客户端", async () => {
		const app = buildApp({ observe: true });
		const router = (
			app as unknown as {
				__router: {
					getAvailableDeployment: jest.Mock;
					getNextFallback: jest.Mock;
					recordDeploymentFailure: jest.Mock;
				};
			}
		).__router;
		const first = router.getAvailableDeployment("native-group");
		const fallbackDeployment = {
			model_name: "fallback-group",
			litellm_params: { model: "anthropic/fallback-model", api_key: "fallback-key", custom_llm_provider: "anthropic" },
			model_info: { id: "dep-fallback" },
		};
		router.getAvailableDeployment.mockImplementation((model: string) =>
			model === "native-group" ? first : { deployment: fallbackDeployment, provider: first.provider },
		);
		router.getNextFallback.mockImplementation((model: string) => (model === "native-group" ? "fallback-group" : null));
		const fetchMock = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				sseResponse([
					firstMessage,
					{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "discarded" } },
					{
						type: "error",
						error: {
							type: "UserSessionLimitExceeded",
							message: "New session request rate exceeded. Please retry later or set up a custom model.",
						},
					},
				]),
			)
			.mockResolvedValueOnce(
				sseResponse([
					firstMessage,
					textStart,
					{
						type: "content_block_delta",
						index: 0,
						delta: { type: "text_delta", text: "fallback ok" },
					},
					{ type: "content_block_stop", index: 0 },
					messageEnd,
				]),
			);

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(fetchMock).toHaveBeenCalledTimes(2);
		const events = eventsFrom(response.text);
		expect(events.some((event) => event.type === "error")).toBe(false);
		expect(events.filter((event) => event.type === "message_start")).toHaveLength(1);
		expect(response.text).toContain("fallback ok");
		expect(router.recordDeploymentFailure).toHaveBeenCalledWith(
			expect.objectContaining({ model_name: "native-group" }),
			expect.objectContaining({ name: "ForwardedAnthropicStreamError", errorType: "UserSessionLimitExceeded" }),
		);
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Success,
			metadata: {
				messages_stream: expect.objectContaining({ attempt: 2, thinking_frames: 0, buffered_frames: 2 }),
				attempted_retries: 1,
				fallback_models: ["native-group", "fallback-group"],
			},
		});
	});

	it("答案内容已下发后收到流内 error 不再 fallback，保留已写内容并原样透传错误", async () => {
		const app = buildApp();
		const router = (app as unknown as { __router: { getNextFallback: jest.Mock } }).__router;
		router.getNextFallback.mockReturnValue("fallback-group");
		const fetchMock = jest.spyOn(global, "fetch").mockResolvedValueOnce(
			sseResponse([
				firstMessage,
				textStart,
				{
					type: "content_block_delta",
					index: 0,
					delta: { type: "text_delta", text: "partial" },
				},
				{
					type: "error",
					error: { type: "UserSessionLimitExceeded", message: "limited after content" },
				},
			]),
		);

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(router.getNextFallback).not.toHaveBeenCalled();
		const events = eventsFrom(response.text);
		expect(events.filter((event) => event.type === "content_block_delta").map((event) => event.delta?.text)).toEqual(["partial"]);
		expect(events.at(-1)?.type).toBe("error");
		expect(response.text).toContain('"type":"UserSessionLimitExceeded"');
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			response: { content: [{ type: "text", text: "partial" }] },
		});
	});

	it("malformed SSE event 进入唯一失败终结而非静默成功", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response("event: message_start\ndata: {not-json}\n\n", {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			}),
		);
		const app = buildApp();

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).toContain("event: error");
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ status: SpendLogStatus.Failure });
	});

	it("上游在 message_stop 前 EOF 时发送协议 error 并记录失败", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue(
			sseResponse([
				{
					type: "message_start",
					message: {
						id: "truncated",
						type: "message",
						role: "assistant",
						model: "upstream-model",
						content: [],
						usage: { input_tokens: 1, output_tokens: 0 },
					},
				},
				{ type: "message_delta", delta: { stop_reason: null, stop_sequence: null }, usage: { output_tokens: 1 } },
			]),
		);
		const app = buildApp();

		const response = await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).toContain("event: error");
		expect(response.text).toContain('"type":"error"');
		expect(response.text).not.toContain("event: message_stop");
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ status: SpendLogStatus.Failure });
	});

	it("保留合法的零值 usage", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue(
			sseResponse([
				{
					type: "message_start",
					message: {
						id: "zero-usage",
						type: "message",
						role: "assistant",
						model: "upstream-model",
						content: [],
						usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
					},
				},
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } },
				{ type: "message_stop" },
			]),
		);
		const app = buildApp();

		await request(app)
			.post("/v1/messages")
			.send({ model: "native-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			prompt_tokens: 0,
			completion_tokens: 0,
			response: expect.objectContaining({
				usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
			}),
		});
	});
});

describe("Anthropic/OpenAI Files protocol routing", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("不带 anthropic-version 的 /v1/files 继续匹配 OpenAI Files 路由", async () => {
		const app = buildApp();
		const response = await request(app).get("/v1/files").expect(200);
		expect(response.body).toEqual({ object: "list", data: [] });
	});

	it("带 anthropic-version 的 /v1/files 使用 Anthropic 路由和 request-id", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ data: [], has_more: false }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const app = buildApp();
		const response = await request(app).get("/v1/files?limit=20&after_id=file_1").set("anthropic-version", "2023-06-01").expect(200);
		expect(response.body).toEqual({ data: [], has_more: false });
		expect(response.headers["request-id"]).toMatch(/^req_/);
		expect(fetchSpy).toHaveBeenCalledWith(
			"https://provider.example/v1/files?limit=20&after_id=file_1",
			expect.objectContaining({
				headers: expect.objectContaining({ "anthropic-beta": expect.stringContaining("files-api-2025-04-14") }),
			}),
		);
	});

	it("Files 上传保留 multipart body 与 boundary，不伪装成 JSON", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ id: "file_1", type: "file" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const app = buildApp();

		await request(app)
			.post("/v1/files")
			.set("anthropic-version", "2023-06-01")
			.attach("file", Buffer.from("hello"), "hello.txt")
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as (RequestInit & { duplex?: string }) | undefined;
		expect(init?.headers).toEqual(
			expect.objectContaining({ "Content-Type": expect.stringContaining("multipart/form-data; boundary=") }),
		);
		expect(init?.body).toBeDefined();
		expect(init?.duplex).toBe("half");
	});

	it("Message Batches 改写每个 params.model 且不注入顶层 model", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ id: "msgbatch_1", type: "message_batch" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const app = buildApp();

		await request(app)
			.post("/v1/messages/batches")
			.send({
				requests: [
					{
						custom_id: "request-1",
						params: { model: "native-group", max_tokens: 32, messages: [{ role: "user", content: "hello" }] },
					},
				],
			})
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
		expect(body).not.toHaveProperty("model");
		expect(body).toMatchObject({
			requests: [{ custom_id: "request-1", params: { model: "upstream-model", max_tokens: 32 } }],
		});
	});

	it("Message Batches 对非官方出口清除每个 params 的计费头", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ id: "msgbatch_1", type: "message_batch" }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const app = buildApp();

		await request(app)
			.post("/v1/messages/batches")
			.send({
				requests: [
					{
						custom_id: "request-1",
						params: {
							model: "native-group",
							max_tokens: 32,
							system: [
								{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;" },
								{ type: "text", text: "按公司规则回答", cache_control: { type: "ephemeral" } },
							],
							messages: [{ role: "user", content: "hello" }],
						},
					},
				],
			})
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		const body = JSON.parse(String(init?.body)) as {
			requests?: Array<{ params?: { system?: unknown[] } }>;
		};
		expect(body.requests?.[0]?.params?.system).toEqual([
			{ type: "text", text: "按公司规则回答", cache_control: { type: "ephemeral" } },
		]);
	});

	it("count_tokens 保留 query/version/beta 且不向上游泄漏内部凭据字段", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ input_tokens: 7 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);
		const app = buildApp();

		await request(app)
			.post("/v1/messages/count_tokens?beta=true")
			.set("anthropic-version", "2025-01-01")
			.set("anthropic-beta", "client-feature")
			.send({
				model: "native-group",
				messages: [{ role: "user", content: "hello" }],
				api_key: "request-internal-key",
			})
			.expect(200);

		expect(fetchSpy.mock.calls[0]?.[0]).toBe("https://provider.example/v1/messages/count_tokens?beta=true");
		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		expect(init?.headers).toEqual(
			expect.objectContaining({
				"anthropic-version": "2025-01-01",
				"anthropic-beta": expect.stringContaining("client-feature"),
			}),
		);
		expect(String((init?.headers as Record<string, string>)["anthropic-beta"])).toContain("token-counting-2024-11-01");
		expect(JSON.parse(String(init?.body))).not.toHaveProperty("api_key");
	});

	it("count_tokens 计入内置能力注入并应用 deployment 强制思考强度", async () => {
		jest.spyOn(dbConfigProvider, "getParam").mockImplementation(async (param: string) =>
			param === "builtin_capabilities"
				? {
						vision: {
							enabled: true,
							always_inject: true,
							handler_model: "vision-handler",
							fallback_models: [],
							max_iterations: 4,
							max_output_tokens: 4096,
						},
					}
				: {},
		);
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(JSON.stringify({ input_tokens: 1032 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			}),
		);

		await request(buildApp({ forcedReasoningEffort: "xhigh", enabledBuiltinCapabilities: ["vision"] }))
			.post("/v1/messages/count_tokens")
			.send({
				model: "native-group",
				messages: [{ role: "user", content: "hello" }],
				output_config: { effort: "low", format: { type: "json_schema" } },
			})
			.expect(200, { input_tokens: 1032 });

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		const upstreamBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		expect(upstreamBody).toMatchObject({
			model: "upstream-model",
			messages: [{ role: "user", content: "hello" }],
			output_config: { effort: "xhigh", format: { type: "json_schema" } },
		});
		expect(typeof upstreamBody["system"]).toBe("string");
		expect(String(upstreamBody["system"])).toContain("built-in vision works");
		expect(upstreamBody["tools"]).toEqual([expect.objectContaining({ name: expect.any(String) })]);
	});

	it("Message Batches results 与 delete 路由保持官方方法和响应类型", async () => {
		const fetchSpy = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				new Response('{"custom_id":"request-1","result":{"type":"succeeded"}}\n', {
					status: 200,
					headers: { "content-type": "application/x-jsonlines" },
				}),
			)
			.mockResolvedValueOnce(
				new Response(JSON.stringify({ id: "msgbatch_1", type: "message_batch_deleted" }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
			);
		const app = buildApp();

		const results = await request(app).get("/v1/messages/batches/msgbatch_1/results").expect(200);
		expect(results.headers["content-type"]).toContain("application/x-jsonlines");
		expect(results.text).toContain('"custom_id":"request-1"');
		const deleted = await request(app).delete("/v1/messages/batches/msgbatch_1").expect(200);
		expect(deleted.body).toEqual({ id: "msgbatch_1", type: "message_batch_deleted" });
		expect(fetchSpy.mock.calls).toEqual([
			["https://provider.example/v1/messages/batches/msgbatch_1/results", expect.objectContaining({ headers: expect.any(Object) })],
			[
				"https://provider.example/v1/messages/batches/msgbatch_1",
				expect.objectContaining({ method: "DELETE", headers: expect.any(Object) }),
			],
		]);
	});
});

describe("Anthropic web-search target model override", () => {
	afterEach(() => {
		runtimeConfig.generalSettings = {};
		jest.restoreAllMocks();
	});

	it("DB 值优先于 YAML，仅在强制 web_search 请求时改写路由模型", async () => {
		const app = buildApp();
		const router = (app as unknown as { __router: { getAvailableDeployment: jest.Mock } }).__router;
		jest.spyOn(global, "fetch").mockResolvedValue(
			new Response(
				JSON.stringify({
					id: "msg-1",
					type: "message",
					role: "assistant",
					model: "upstream-model",
					content: [{ type: "text", text: "ok" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
				{ status: 200 },
			),
		);
		runtimeConfig.generalSettings = { websearch_override_target_model: "yaml-target" };
		const getParam = jest.spyOn(dbConfigProvider, "getParam").mockResolvedValue({ websearch_override_target_model: "websearch-alias" });
		const forcedWebSearchRequest = {
			model: "requested-model",
			max_tokens: 10,
			stream: true,
			messages: [{ role: "user", content: "hello" }],
			tools: [{ name: "web_search", input_schema: { type: "object" } }],
			tool_choice: { type: "tool", name: "web_search" },
		};

		await request(app).post("/v1/messages").send(forcedWebSearchRequest).expect(200);
		expect(router.getAvailableDeployment).toHaveBeenLastCalledWith("websearch-alias");

		getParam.mockResolvedValue({});
		await request(app).post("/v1/messages").send(forcedWebSearchRequest).expect(200);
		expect(router.getAvailableDeployment).toHaveBeenLastCalledWith("yaml-target");

		await request(app)
			.post("/v1/messages")
			.send({ ...forcedWebSearchRequest, tools: [{ name: "web_search" }, { name: "other_tool" }] })
			.expect(200);
		expect(router.getAvailableDeployment).toHaveBeenLastCalledWith("requested-model");
	});
});

it("does not forward routing tags inside native Anthropic metadata", async () => {
	jest.spyOn(SpendSettlementWriter, "trackSpendLog").mockResolvedValue({ status: "committed", requestId: "request-1", spend: 0 });
	const fetch = jest.spyOn(global, "fetch").mockResolvedValue(
		new Response(
			JSON.stringify({
				id: "msg-test",
				type: "message",
				role: "assistant",
				model: "upstream-model",
				content: [{ type: "text", text: "ok" }],
				usage: { input_tokens: 1, output_tokens: 1 },
			}),
		),
	);
	try {
		const response = await request(buildApp())
			.post("/v1/messages")
			.send({
				model: "native-group",
				max_tokens: 10,
				messages: [{ role: "user", content: "hi" }],
				metadata: { tags: ["&eu"], user_id: "user-keep" },
			});
		expect(response.status).toBe(200);
		expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).metadata).toEqual({ user_id: "user-keep" });
	} finally {
		jest.restoreAllMocks();
	}
});

describe("Anthropic private web tool call recovery", () => {
	afterEach(() => {
		jest.restoreAllMocks();
	});

	it("returns the model answer instead of a 400 when a private web call has invalid arguments", async () => {
		jest.spyOn(SpendSettlementWriter, "trackSpendLog").mockResolvedValue(undefined as never);
		jest.spyOn(dbConfigProvider, "getParam").mockImplementation(async (param: string) =>
			param === "builtin_capabilities"
				? {
						web: {
							enabled: true,
							handler_model: "network-model",
							fallback_models: [],
							max_iterations: 3,
							max_output_tokens: 1024,
						},
					}
				: {},
		);
		const fetchSpy = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						id: "msg_web_bad",
						type: "message",
						role: "assistant",
						content: [{ type: "tool_use", id: "toolu_web_bad", name: "litellm__web_search", input: {} }],
						stop_reason: "tool_use",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						id: "msg_web_after_recovery",
						type: "message",
						role: "assistant",
						content: [{ type: "text", text: "I could not search the web." }],
						stop_reason: "end_turn",
						usage: { input_tokens: 2, output_tokens: 2 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			);

		const response = await request(buildApp({ enabledBuiltinCapabilities: ["web"] }))
			.post("/v1/messages")
			.send({ model: "native-group", max_tokens: 64, messages: [{ role: "user", content: "Any news?" }] })
			.expect(200);

		expect(JSON.stringify(response.body)).toContain("I could not search the web.");
		expect(JSON.stringify(response.body)).not.toContain("litellm__web_search");
		const recoveryBody = JSON.parse(String(((fetchSpy.mock.calls[1]?.[1] as RequestInit) || {}).body)) as Record<string, unknown>;
		expect(JSON.stringify(recoveryBody["messages"])).toContain("网络搜索参数缺少 query");
		expect(JSON.stringify(recoveryBody["messages"])).toContain('"is_error":true');
	});
	it("opencode-go 直连的请求体逐字不变", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "msg-opencode",
					type: "message",
					role: "assistant",
					model: "deepseek-v4.1-flash",
					content: [{ type: "text", text: "ok" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const app = buildApp();
		const router = (app as unknown as { __router: { getAvailableDeployment: jest.Mock; getNextFallback: jest.Mock } }).__router;
		const provider = {
			transformAnthropicRequest: jest.fn().mockReturnValue({
				url: "https://opencode.example/v1/messages",
				method: "POST",
				headers: { "x-api-key": "opencode-key" },
				body: {},
			}),
		};
		router.getAvailableDeployment.mockReturnValue({
			deployment: {
				model_name: "opencode-go-group",
				litellm_params: { model: "opencode-go/deepseek-v4.1-flash", custom_llm_provider: "opencode-go" },
				model_info: { id: "dep-opencode" },
			},
			provider: provider,
		});
		router.getNextFallback.mockReturnValue(null);

		const messages = [
			{ role: "user", content: "hi" },
			{
				role: "assistant",
				content: [{ type: "tool_use", id: "tool-1", name: "lookup", input: { q: "x" } }],
			},
			{ role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "ok" }] },
		];

		await request(app).post("/v1/messages").send({ model: "native-group", max_tokens: 100, messages: messages }).expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		expect(String(init?.body)).toBe(JSON.stringify({ model: "deepseek-v4.1-flash", max_tokens: 100, messages: messages }));
	});

	it("DeepSeek 出口给历史工具调用补占位 thinking", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "msg-deepseek",
					type: "message",
					role: "assistant",
					model: "deepseek-v4-flash",
					content: [{ type: "text", text: "ok" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const app = buildApp();
		const router = (app as unknown as { __router: { getAvailableDeployment: jest.Mock } }).__router;
		router.getAvailableDeployment.mockReturnValue({
			deployment: {
				model_name: "deepseek-group",
				litellm_params: { model: "deepseek/deepseek-v4-flash", api_key: "deepseek-key", custom_llm_provider: "deepseek" },
				model_info: { id: "dep-deepseek" },
			},
			provider: new DeepSeekProvider("deepseek-key"),
		});

		await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				max_tokens: 100,
				thinking: { type: "adaptive" },
				messages: [
					{ role: "user", content: "现在几点？" },
					{
						role: "assistant",
						content: [{ type: "tool_use", id: "tool-1", name: "lookup", input: {} }],
					},
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "18:30" }] },
				],
			})
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		const upstreamBody = JSON.parse(String(init?.body)) as {
			messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
		};
		const assistant = upstreamBody.messages[1]!;
		expect(assistant.content[0]).toEqual({ type: "thinking", thinking: "", signature: "" });
		expect(assistant.content[1]).toEqual({ type: "tool_use", id: "tool-1", name: "lookup", input: {} });
	});

	it("DeepSeek 出口把内联 tool_definition 提升到顶层并用 tool_reference 保持时点语义", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "msg-deepseek-tool-addition",
					type: "message",
					role: "assistant",
					model: "deepseek-v4-flash",
					content: [{ type: "text", text: "ok" }],
					stop_reason: "end_turn",
					usage: { input_tokens: 1, output_tokens: 1 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const app = buildApp();
		const router = (app as unknown as { __router: { getAvailableDeployment: jest.Mock } }).__router;
		router.getAvailableDeployment.mockReturnValue({
			deployment: {
				model_name: "deepseek-group",
				litellm_params: { model: "deepseek/deepseek-v4-flash", api_key: "deepseek-key", custom_llm_provider: "deepseek" },
				model_info: { id: "dep-deepseek" },
			},
			provider: new DeepSeekProvider("deepseek-key"),
		});
		const definition = {
			name: "mcp__claude-vscode__suggestSession",
			description: "Suggest a session",
			input_schema: { type: "object", properties: {} },
		};
		const introduced = { type: "text", text: "The following tools just became available." };

		await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				max_tokens: 100,
				tools: [{ name: "Read", description: "Read files", input_schema: { type: "object", properties: {} } }],
				messages: [
					{ role: "user", content: "hi" },
					{
						role: "system",
						content: [introduced, { type: "tool_addition", tool: { type: "tool_definition", definition } }],
					},
				],
			})
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		const upstreamBody = JSON.parse(String(init?.body)) as {
			tools: Array<Record<string, unknown>>;
			messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
		};
		expect(upstreamBody.tools[1]).toEqual({ ...definition, defer_loading: true });
		expect(upstreamBody.messages[1]?.content).toEqual([
			introduced,
			{ type: "tool_addition", tool: { type: "tool_reference", name: definition.name } },
		]);
	});

	it("上游仍拒绝思考回显时关闭 thinking 重试一次并记录指标", async () => {
		const before = llmThinkingReplayDowngradesTotal.value({ provider: "deepseek", route: "/v1/messages" });
		const fetchSpy = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				new globalThis.Response(
					JSON.stringify({
						error: {
							message: "The `content[].thinking` in the thinking mode must be passed back to the API. (request_id: x)",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new globalThis.Response(
					JSON.stringify({
						id: "msg-deepseek-retry",
						type: "message",
						role: "assistant",
						model: "deepseek-v4-flash",
						content: [{ type: "text", text: "ok" }],
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			);
		const app = buildApp();
		const router = (app as unknown as { __router: { getAvailableDeployment: jest.Mock } }).__router;
		router.getAvailableDeployment.mockReturnValue({
			deployment: {
				model_name: "deepseek-group",
				litellm_params: { model: "deepseek/deepseek-v4-flash", api_key: "deepseek-key", custom_llm_provider: "deepseek" },
				model_info: { id: "dep-deepseek" },
			},
			provider: new DeepSeekProvider("deepseek-key"),
		});

		await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				max_tokens: 100,
				thinking: { type: "adaptive" },
				messages: [
					{ role: "user", content: "现在几点？" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "真实思考", signature: "sig" },
							{ type: "tool_use", id: "tool-1", name: "lookup", input: {} },
						],
					},
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "18:30" }] },
				],
			})
			.expect(200);

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const retryInit = fetchSpy.mock.calls[1]?.[1] as RequestInit | undefined;
		const retryBody = JSON.parse(String(retryInit?.body)) as {
			thinking: Record<string, unknown>;
			messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
		};
		expect(retryBody.thinking).toEqual({ type: "disabled" });
		const assistant = retryBody.messages[1]!;
		expect(assistant.content).toEqual([{ type: "tool_use", id: "tool-1", name: "lookup", input: {} }]);
		expect(llmThinkingReplayDowngradesTotal.value({ provider: "deepseek", route: "/v1/messages" })).toBe(before + 1);
	});

	it("19 轮工具调用历史在强制回退 DeepSeek 后跑完", async () => {
		const rounds = 19;
		const messages: Array<Record<string, unknown>> = [{ role: "user", content: "连续查 19 次时间" }];
		for (let index = 0; index < rounds; index += 1) {
			const toolId = `tool-${index}`;
			messages.push({
				role: "assistant",
				content: [{ type: "tool_use", id: toolId, name: "get_time", input: { round: index } }],
			});
			messages.push({
				role: "user",
				content: [{ type: "tool_result", tool_use_id: toolId, content: `18:${String(index).padStart(2, "0")}` }],
			});
		}

		const primaryProvider = {
			transformAnthropicRequest: jest.fn().mockReturnValue({
				url: "https://opencode.example/v1/messages",
				method: "POST",
				headers: { "x-api-key": "opencode-key" },
				body: {},
			}),
		};
		const deepSeek = {
			deployment: {
				model_name: "deepseek-group",
				litellm_params: { model: "deepseek/deepseek-v4-flash", api_key: "deepseek-key", custom_llm_provider: "deepseek" },
				model_info: { id: "dep-deepseek" },
			},
			provider: new DeepSeekProvider("deepseek-key"),
		};
		const app = buildApp();
		const router = (
			app as unknown as {
				__router: {
					getAvailableDeployment: jest.Mock;
					getNextFallback: jest.Mock;
					hasModel: jest.Mock;
				};
			}
		).__router;
		router.getAvailableDeployment.mockImplementation((model: string) => {
			if (model === "native-group") {
				return {
					deployment: {
						model_name: "opencode-go-group",
						litellm_params: { model: "opencode-go/deepseek-v4.1-flash", custom_llm_provider: "opencode-go" },
						model_info: { id: "dep-opencode" },
					},
					provider: primaryProvider,
				};
			}
			return model === "deepseek/deepseek-v4-flash" ? deepSeek : null;
		});
		router.getNextFallback.mockImplementation((model: string) => (model === "native-group" ? "deepseek/deepseek-v4-flash" : null));
		router.hasModel.mockReturnValue(true);

		let deepSeekRequestBody:
			| {
					messages: Array<{ role: string; content: Array<Record<string, unknown>> }>;
			  }
			| undefined;
		const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
			if (fetchMock.mock.calls.length === 1) {
				return new globalThis.Response(JSON.stringify({ error: { message: "primary unavailable" } }), {
					status: 500,
					headers: { "content-type": "application/json" },
				});
			}
			deepSeekRequestBody = JSON.parse(String((init as RequestInit | undefined)?.body)) as typeof deepSeekRequestBody;
			const missingThinking = deepSeekRequestBody!.messages.some(
				(message) =>
					message.role === "assistant" &&
					Array.isArray(message.content) &&
					message.content.some((block) => block["type"] === "tool_use") &&
					!message.content.some((block) => block["type"] === "thinking" || block["type"] === "redacted_thinking"),
			);
			if (missingThinking) {
				return new globalThis.Response(
					JSON.stringify({
						error: {
							message: "The `content[].thinking` in the thinking mode must be passed back to the API. (request_id: x)",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				);
			}
			return sseResponse([
				{
					type: "message_start",
					message: {
						id: "upstream-id",
						type: "message",
						role: "assistant",
						model: "deepseek-v4-flash",
						content: [],
						usage: { input_tokens: 10, output_tokens: 0 },
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
				{ type: "content_block_stop", index: 0 },
				{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
				{ type: "message_stop" },
			]);
		});

		const response = await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				max_tokens: 100,
				stream: true,
				thinking: { type: "adaptive" },
				tools: [{ name: "get_time", description: "查时间", input_schema: { type: "object", properties: {} } }],
				messages: messages,
			})
			.expect(200);

		expect(response.text).toContain("event: message_stop");
		expect(fetchMock).toHaveBeenCalledTimes(2);
		const assistantMessages = deepSeekRequestBody!.messages.filter((message) => message.role === "assistant");
		expect(assistantMessages).toHaveLength(rounds);
		for (const assistant of assistantMessages) {
			expect(assistant.content[0]).toEqual({ type: "thinking", thinking: "", signature: "" });
		}
	});

	it("流式请求在响应开始前收到 400 也能关闭 thinking 重试", async () => {
		const fetchSpy = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				new globalThis.Response(
					JSON.stringify({
						error: {
							message: "The `content[].thinking` in the thinking mode must be passed back to the API. (request_id: x)",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				sseResponse([
					{
						type: "message_start",
						message: {
							id: "upstream-retry",
							type: "message",
							role: "assistant",
							model: "deepseek-v4-flash",
							content: [],
							usage: { input_tokens: 1, output_tokens: 0 },
						},
					},
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
					{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
					{ type: "message_stop" },
				]),
			);
		const app = buildApp();
		const router = (app as unknown as { __router: { getAvailableDeployment: jest.Mock } }).__router;
		router.getAvailableDeployment.mockReturnValue({
			deployment: {
				model_name: "deepseek-group",
				litellm_params: { model: "deepseek/deepseek-v4-flash", api_key: "deepseek-key", custom_llm_provider: "deepseek" },
				model_info: { id: "dep-deepseek" },
			},
			provider: new DeepSeekProvider("deepseek-key"),
		});

		const response = await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				max_tokens: 100,
				stream: true,
				thinking: { type: "adaptive" },
				messages: [
					{ role: "user", content: "现在几点？" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "真实思考", signature: "sig" },
							{ type: "tool_use", id: "tool-1", name: "lookup", input: {} },
						],
					},
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "tool-1", content: "18:30" }] },
				],
			})
			.expect(200);

		expect(response.text).toContain("event: message_stop");
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const retryInit = fetchSpy.mock.calls[1]?.[1] as RequestInit | undefined;
		const retryBody = JSON.parse(String(retryInit?.body)) as { thinking: Record<string, unknown> };
		expect(retryBody.thinking).toEqual({ type: "disabled" });
	});
});

describe("Claude Code 计费头出站策略", () => {
	let spendSpy: jest.SpyInstance;

	beforeEach(() => {
		spendSpy = jest.spyOn(SpendSettlementWriter, "trackSpendLog").mockResolvedValue({
			status: "committed",
			requestId: "request-1",
			spend: 0,
		});
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	const billing = {
		type: "text",
		text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;",
	};
	const cached = { type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } };

	/**
	 * 构造一条最小的合法 Messages SSE，只用它让端点走完真实上游调用分支。
	 */
	function minimalMessagesSse(): Response {
		return sseResponse([
			{
				type: "message_start",
				message: {
					id: "upstream-id",
					type: "message",
					role: "assistant",
					model: "upstream-model",
					content: [],
					usage: { input_tokens: 1, output_tokens: 0 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
			{ type: "message_stop" },
		]);
	}

	/**
	 * 发一次流式 Messages 请求并把 fetch 看到的 body 解析出来。
	 */
	async function sendWithSystem(system: unknown[], upstreamUrl?: string): Promise<Record<string, unknown>> {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(minimalMessagesSse());
		const app = buildApp(upstreamUrl === undefined ? {} : { upstreamUrl });
		await request(app)
			.post("/v1/messages")
			.send({
				model: "native-group",
				max_tokens: 32,
				stream: true,
				system,
				messages: [{ role: "user", content: "hello" }],
			})
			.expect(200);
		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit | undefined;
		expect(spendSpy).toHaveBeenCalled();
		return JSON.parse(String(init?.body)) as Record<string, unknown>;
	}

	it("非官方 Messages 直连出口清除计费头并保留其它 system 块与缓存标记", async () => {
		const sent = await sendWithSystem([billing, cached, { type: "text", text: "按公司规则回答" }]);
		expect(sent["system"]).toEqual([cached, { type: "text", text: "按公司规则回答" }]);
	});

	it("官方 api.anthropic.com 出口保留计费头原样", async () => {
		const sent = await sendWithSystem([billing, cached], "https://api.anthropic.com/v1/messages");
		expect(sent["system"]).toEqual([billing, cached]);
	});
});

describe("Anthropic Messages 直连 Chat 出口", () => {
	let spendSpy: jest.SpyInstance;

	beforeEach(() => {
		spendSpy = jest
			.spyOn(SpendSettlementWriter, "trackSpendLog")
			.mockResolvedValue({ status: "committed", requestId: "request-1", spend: 0 });
	});

	afterEach(() => {
		jest.restoreAllMocks();
	});

	/**
	 * 只有 OpenAI 兼容 Chat Completions 的部署：模型声明没有 supported_endpoints，
	 * transformAnthropicRequest 不成立，buildUpstreamAttempt 会回落到 /chat/completions。
	 * @returns 挂了 Chat deployment 的 Express 应用
	 */
	function buildChatApp(): express.Express {
		const app = buildApp();
		const router = (app as unknown as { __router: { getAvailableDeployment: jest.Mock } }).__router;
		router.getAvailableDeployment.mockReturnValue({
			deployment: {
				model_name: "local",
				litellm_params: {
					model: "openai/qwen4-35b-a3b",
					api_base: "http://upstream.test/v1",
					api_key: "qwen-key",
					custom_llm_provider: "openai",
					stream_options: { include_usage: true },
				},
				model_info: { id: "dep-qwen", max_output_tokens: 49_152 },
			},
			provider: new OpenAICompatProvider("qwen-key", "http://upstream.test/v1"),
		});
		return app;
	}

	/**
	 * 构造 OpenAI Chat 流。
	 * @param chunks - Chat completion chunk 数组
	 */
	function chatSseResponse(chunks: Record<string, unknown>[]): Response {
		const frames = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("");
		return new globalThis.Response(`${frames}data: [DONE]\n\n`, {
			status: 200,
			headers: { "content-type": "text/event-stream" },
		});
	}

	it("把带 thinking 历史的 Claude Code 流式请求翻译成 Chat 请求并翻译回 Anthropic SSE", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			chatSseResponse([
				{
					id: "chatcmpl-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [{ index: 0, delta: { role: "assistant", reasoning_content: "模型思考" } }],
				},
				{
					id: "chatcmpl-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [{ index: 0, delta: { content: "好的" } }],
				},
				{
					id: "chatcmpl-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [
						{
							index: 0,
							delta: {
								tool_calls: [
									{ index: 0, id: "call_1", type: "function", function: { name: "Read", arguments: '{"file_path":' } },
								],
							},
						},
					],
				},
				{
					id: "chatcmpl-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a.ts"}' } }] } }],
				},
				{
					id: "chatcmpl-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
				},
				{
					id: "chatcmpl-1",
					object: "chat.completion.chunk",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [],
					usage: {
						prompt_tokens: 100,
						completion_tokens: 20,
						total_tokens: 120,
						prompt_tokens_details: { cached_tokens: 30 },
					},
				},
			]),
		);
		const app = buildChatApp();

		const response = await request(app)
			.post("/v1/messages")
			.send({
				model: "local",
				max_tokens: 32000,
				stream: true,
				thinking: { type: "adaptive", display: "updates" },
				output_config: { effort: "high" },
				system: [{ type: "text", text: "You are Claude Code." }],
				tools: [
					{
						name: "Read",
						description: "read files",
						input_schema: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
					},
				],
				messages: [
					{ role: "user", content: [{ type: "text", text: "hi" }] },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "需要读取文件", signature: "sig" },
							{ type: "tool_use", id: "toolu_01", name: "Read", input: { file_path: "a.ts" } },
						],
					},
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "file content" }] },
				],
			})
			.expect(200);

		expect(response.text).toContain("event: message_start");
		expect(response.text).toContain("event: content_block_delta");
		expect(response.text).toContain("模型思考");
		expect(response.text).toContain("好的");
		expect(response.text).toContain('"type":"tool_use"');
		expect(response.text).toContain('"name":"Read"');
		expect(response.text).toContain('"partial_json":"{\\"file_path\\":"');
		expect(response.text).toContain("event: message_stop");
		expect(response.text).toContain('"input_tokens":70');
		expect(response.text).toContain('"cache_read_input_tokens":30');
		expect(response.text).toContain('"stop_reason":"tool_use"');
		expect(response.text).not.toContain("event: error");
		expect(fetchSpy).toHaveBeenCalledWith("http://upstream.test/v1/chat/completions", expect.anything());

		const sentInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
		const sent = JSON.parse(String(sentInit.body)) as {
			model: string;
			stream: boolean;
			reasoning_effort: string;
			max_tokens: number;
			stream_options: Record<string, unknown>;
			tools: Array<{ type: string; function: { name: string } }>;
			messages: Array<Record<string, unknown>>;
		};
		expect(sent.model).toBe("qwen4-35b-a3b");
		expect(sent.stream).toBe(true);
		expect(sent.stream_options).toEqual({ include_usage: true });
		expect(sent.reasoning_effort).toBe("high");
		expect(sent.max_tokens).toBe(32000);
		expect(sent.tools[0]).toMatchObject({ type: "function", function: { name: "Read" } });
		expect(sent.messages[0]).toMatchObject({ role: "system", content: "You are Claude Code." });
		const assistant = sent.messages.find((message) => message["role"] === "assistant");
		expect(assistant).toMatchObject({
			role: "assistant",
			reasoning_content: "需要读取文件",
			tool_calls: [{ id: "toolu_01", type: "function", function: { name: "Read", arguments: '{"file_path":"a.ts"}' } }],
		});
		expect(assistant?.["content"]).toBeNull();
		expect(sent.messages.find((message) => message["role"] === "tool")).toMatchObject({
			role: "tool",
			tool_call_id: "toolu_01",
			content: "file content",
		});
		expect(JSON.stringify(sent)).not.toContain('"type":"thinking"');
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ status: SpendLogStatus.Success });
	});

	it("非流式 Chat 响应翻译回 Anthropic Message（思考与正文并存）", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "chatcmpl-2",
					object: "chat.completion",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [
						{
							index: 0,
							message: { role: "assistant", content: "answer", reasoning_content: "chain" },
							finish_reason: "stop",
						},
					],
					usage: { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const app = buildChatApp();

		const response = await request(app)
			.post("/v1/messages")
			.send({
				model: "local",
				max_tokens: 100,
				stream: false,
				thinking: { type: "enabled", budget_tokens: 2048 },
				messages: [{ role: "user", content: "hi" }],
			})
			.expect(200);

		expect(response.body).toMatchObject({
			type: "message",
			role: "assistant",
			model: "local",
			stop_reason: "end_turn",
			usage: { input_tokens: 12, output_tokens: 7 },
		});
		expect(response.body.content).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ type: "thinking", thinking: "chain" }),
				expect.objectContaining({ type: "text", text: "answer" }),
			]),
		);
		expect(fetchSpy).toHaveBeenCalledWith("http://upstream.test/v1/chat/completions", expect.anything());
		const sentInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
		const sent = JSON.parse(String(sentInit.body)) as { model: string; messages: Array<Record<string, unknown>> };
		expect(sent.model).toBe("qwen4-35b-a3b");
		expect(sent.messages[0]).toMatchObject({ role: "user", content: "hi" });
		expect(JSON.stringify(sent)).not.toContain('"thinking"');
	});

	it("带计费头的 system 在 messages→chat 翻译前清除且保留其它 system 块", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "chatcmpl-billing",
					object: "chat.completion",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);
		const app = buildChatApp();

		await request(app)
			.post("/v1/messages")
			.send({
				model: "local",
				max_tokens: 100,
				stream: false,
				system: [
					{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;" },
					{ type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } },
					{ type: "text", text: "按公司规则回答" },
				],
				messages: [{ role: "user", content: "hi" }],
			})
			.expect(200);

		const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
		const sent = JSON.parse(String(init.body)) as { messages: Array<Record<string, unknown>> };
		expect(sent.messages[0]).toEqual({
			role: "system",
			content: [
				{ type: "text", text: "You are Claude Code.", cache_control: { type: "ephemeral" } },
				{ type: "text", text: "按公司规则回答" },
			],
		});
		expect(JSON.stringify(sent)).not.toContain("x-anthropic-billing-header");
	});

	it.each([
		["minimal", "low"],
		["low", "low"],
		["medium", "high"],
		["high", "high"],
		["xhigh", "xhigh"],
		["max", "xhigh"],
	])("qwen4 把 Claude Code 的 %s effort 折叠为模板接受的 %s", async (from, to) => {
		const fetchSpy = jest.spyOn(global, "fetch").mockImplementation(
			async () =>
				new globalThis.Response(
					JSON.stringify({
						id: "chatcmpl-map",
						object: "chat.completion",
						created: 1,
						model: "qwen4-35b-a3b",
						choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
		);

		await request(buildChatApp())
			.post("/v1/messages")
			.send({
				model: "local",
				max_tokens: 100,
				stream: false,
				output_config: { effort: from },
				messages: [{ role: "user", content: "hi" }],
			})
			.expect(200);

		const sentInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
		const sent = JSON.parse(String(sentInit.body)) as { reasoning_effort: string };
		expect(sent.reasoning_effort).toBe(to);
	});

	it("qwen4 的 thinking.type=disabled 映射为模板的 off，关闭思考而不是报 400", async () => {
		const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue(
			new globalThis.Response(
				JSON.stringify({
					id: "chatcmpl-off",
					object: "chat.completion",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			),
		);

		await request(buildChatApp())
			.post("/v1/messages")
			.send({
				model: "local",
				max_tokens: 100,
				stream: false,
				thinking: { type: "disabled" },
				messages: [{ role: "user", content: "hi" }],
			})
			.expect(200);

		const sentInit = fetchSpy.mock.calls[0]?.[1] as RequestInit;
		const sent = JSON.parse(String(sentInit.body)) as { reasoning_effort: string };
		expect(sent.reasoning_effort).toBe("off");
	});

	it("Chat 上游的数值 429 流内错误映射为 rate_limit_error", async () => {
		// DevEco chat 流在 HTTP 200 里可能返回 {error:{code:429,type:"WaitingInLine"}}。
		// Anthropic 入口必须把 provider 的等价状态放进 error.type 供下游退避重试。
		jest.spyOn(global, "fetch").mockResolvedValue(
			chatSseResponse([
				{
					id: "chatcmpl-429",
					object: "chat.completion.chunk",
					created: 1,
					model: "qwen4-35b-a3b",
					choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
				},
				{
					error: {
						code: 429,
						type: "WaitingInLine",
						message: "The model is currently under high demand. You are now in position 24 of the queue.",
					},
				},
			]),
		);

		const response = await request(buildChatApp())
			.post("/v1/messages")
			.send({ model: "local", max_tokens: 100, stream: true, messages: [{ role: "user", content: "hi" }] })
			.expect(200);

		expect(response.text).toContain("event: error");
		expect(response.text).toContain('"type":"rate_limit_error"');
		expect(response.text).toContain("currently under high demand");
	});

	it("Chat 上游返回 tokenization 400 时关闭思考并剔除思考历史重试一次（非流式）", async () => {
		const fetchSpy = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				new globalThis.Response(
					JSON.stringify({
						error: {
							message:
								"Tokenization failed: Unexpected content part type thinking. Supported types are text, image, image_url, video, video_url, audio and audio_url.",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				new globalThis.Response(
					JSON.stringify({
						id: "chatcmpl-retry",
						object: "chat.completion",
						created: 1,
						model: "qwen4-35b-a3b",
						choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
						usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
					}),
					{ status: 200, headers: { "content-type": "application/json" } },
				),
			);

		const response = await request(buildChatApp())
			.post("/v1/messages")
			.send({
				model: "local",
				max_tokens: 100,
				stream: false,
				thinking: { type: "adaptive" },
				messages: [
					{ role: "user", content: "现在几点？" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "真实思考", signature: "sig" },
							{ type: "text", text: "18:30" },
						],
					},
					{ role: "user", content: "再确认一次" },
				],
			})
			.expect(200);

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const first = JSON.parse(String((fetchSpy.mock.calls[0]?.[1] as RequestInit).body)) as {
			messages: Array<Record<string, unknown>>;
		};
		const retry = JSON.parse(String((fetchSpy.mock.calls[1]?.[1] as RequestInit).body)) as {
			messages: Array<Record<string, unknown>>;
			reasoning_effort?: string;
		};
		expect(JSON.stringify(first)).not.toContain('"thinking"');
		expect(first.messages[1]?.reasoning_content).toBe("真实思考");
		expect(JSON.stringify(retry)).not.toContain('"thinking"');
		expect(retry.messages[1]?.reasoning_content).toBeUndefined();
		expect(retry.reasoning_effort).toBe("off");
		expect(response.body.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: "ok" })]));
	});

	it("Chat 流式请求在首帧前收到 tokenization 400 也关闭思考重试一次", async () => {
		const fetchSpy = jest
			.spyOn(global, "fetch")
			.mockResolvedValueOnce(
				new globalThis.Response(
					JSON.stringify({
						error: {
							message:
								"Tokenization failed: Unexpected content part type thinking. Supported types are text, image, image_url, video, video_url, audio and audio_url.",
						},
					}),
					{ status: 400, headers: { "content-type": "application/json" } },
				),
			)
			.mockResolvedValueOnce(
				chatSseResponse([
					{
						id: "chatcmpl-retry",
						object: "chat.completion.chunk",
						created: 1,
						model: "qwen4-35b-a3b",
						choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
					},
				]),
			);

		const response = await request(buildChatApp())
			.post("/v1/messages")
			.send({
				model: "local",
				max_tokens: 100,
				stream: true,
				thinking: { type: "adaptive" },
				messages: [
					{ role: "user", content: "现在几点？" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "真实思考", signature: "sig" },
							{ type: "text", text: "18:30" },
						],
					},
					{ role: "user", content: "再确认一次" },
				],
			})
			.expect(200);

		expect(fetchSpy).toHaveBeenCalledTimes(2);
		const retry = JSON.parse(String((fetchSpy.mock.calls[1]?.[1] as RequestInit).body)) as {
			messages: Array<Record<string, unknown>>;
			reasoning_effort?: string;
		};
		expect(retry.messages[1]?.reasoning_content).toBeUndefined();
		expect(retry.reasoning_effort).toBe("off");
		expect(response.text).toContain("event: message_start");
		expect(response.text).toContain("ok");
		expect(response.text).toContain("event: message_stop");
	});

	it("count_tokens 走 Chat 出口时按翻译后的消息本地估算而不请求 Chat 地址", async () => {
		const fetchSpy = jest.spyOn(global, "fetch");
		const app = buildChatApp();

		const response = await request(app)
			.post("/v1/messages/count_tokens")
			.send({
				model: "local",
				thinking: { type: "adaptive" },
				messages: [
					{ role: "user", content: "hi" },
					{
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "需要读取文件", signature: "sig" },
							{ type: "tool_use", id: "toolu_01", name: "Read", input: { file_path: "a.ts" } },
						],
					},
					{ role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_01", content: "file content" }] },
				],
			})
			.expect(200);

		expect(response.body).toEqual({ input_tokens: expect.any(Number) });
		expect(response.body.input_tokens).toBeGreaterThan(0);
		expect(fetchSpy).not.toHaveBeenCalled();
	});
});
