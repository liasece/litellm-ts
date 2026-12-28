import express from "express";
import { getLiveResponse } from "../spend/LiveResponseRegistry";
import { upstreamExchangeScope } from "../middleware/UpstreamExchangeScope";
import { MiniMaxProvider } from "../providers/MiniMaxProvider";
import request from "supertest";
import { registerChatCompletionsRoutes } from "./ChatCompletionsEndpoint";
import { requestArrivalMiddleware } from "../core/api/RequestArrival";
import * as WebCapability from "../capabilities/WebCapability";
import * as SpendReservationLedger from "../spend/ledger/SpendReservationLedger";
import * as ActiveRequestStore from "../spend/ledger/ActiveRequestStore";
import * as SpendSettlementWriter from "../spend/ledger/SpendSettlementWriter";
import { SpendLogStatus } from "../types/spend";
import { RateLimitError } from "../core/api/RouterErrors";

const auth = { api_key: "sk-test", user_id: "user-1" };

function buildApp(
	provider: Record<string, unknown>,
	getNextFallback = jest.fn().mockReturnValue(null),
	options: {
		arrivalDelayMs?: number;
		onArrival?: (at: number | undefined) => void;
		journal?: { observeUpstream: () => boolean; markCompletionStart: (at?: Date) => void; flush: () => Promise<void> };
		llmProvider?: string;
	} = {},
) {
	const providerName = options.llmProvider ?? "anthropic";
	const deployment = {
		model_name: "chat-group",
		litellm_params: { model: `${providerName}/upstream-model`, custom_llm_provider: providerName },
		model_info: { id: "dep-1" },
	};
	const router = {
		completion: jest.fn(),
		getAvailableDeployment: jest.fn().mockReturnValue({ deployment: deployment, provider: provider }),
		resolveModelGroupWithTrace: jest.fn((model: string) => ({
			inputModel: model,
			resolvedModel: model,
			resolutionPath: [model],
		})),
		getNextFallback: getNextFallback,
		getNextFallbackWithTrace: jest.fn((model: string, fallbackDepth: number) => {
			const fallback = getNextFallback(model, fallbackDepth) as string | null;
			return fallback === null ? null : { inputModel: fallback, resolvedModel: fallback, resolutionPath: [fallback] };
		}),
		hasModel: jest.fn().mockReturnValue(true),
		getNoAvailableDeploymentInfo: jest.fn().mockReturnValue({ cooldownSeconds: 60, cooldownList: [], preCallChecks: false }),
		maxFallbacks: 3,
		trackActiveRequest: jest.fn(),
		markFailed: jest.fn(),
	};
	const app = express();
	app.use(requestArrivalMiddleware);
	app.use(upstreamExchangeScope);
	app.use(express.json());
	app.use((req, _res, next) => {
		options.onArrival?.(req.litellmRequestArrivalAt);
		next();
	});
	if (options.arrivalDelayMs !== undefined) {
		// 模拟鉴权 / 费用预留这类 handler 之前的本地等待，验证 TTFT 不会从等待之后才起算。
		app.use((_req, _res, next) => {
			setTimeout(next, options.arrivalDelayMs);
		});
	}
	app.use((req, _res, next) => {
		req.auth = auth as never;
		if (options.journal) {
			req.activeRequestJournal = options.journal as never;
		}
		next();
	});
	const expressRouter = express.Router();
	registerChatCompletionsRoutes(expressRouter, router as never, {} as never);
	app.use(expressRouter);
	return { app: app, router: router };
}

function baseProvider(overrides: Record<string, unknown> = {}) {
	return {
		transformRequest: jest.fn().mockReturnValue({
			url: "https://provider.example/v1/messages",
			method: "POST",
			headers: {},
			body: {},
		}),
		supportsStreaming: jest.fn().mockReturnValue(true),
		...overrides,
	};
}

describe("Chat streaming SpendLog", () => {
	it.each([undefined, { include_usage: false }, { include_usage: true }])(
		"MiniMax records cached usage while respecting client stream_options=%j",
		async (streamOptions) => {
			const provider = new MiniMaxProvider("minimax-key");
			jest.spyOn(global, "fetch").mockImplementation(async (_url, init) => {
				const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
				const upstreamOptions = body["stream_options"] as Record<string, unknown> | undefined;
				const chunks: Record<string, unknown>[] = [
					{
						id: "chatcmpl-minimax-usage",
						object: "chat.completion.chunk",
						created: 1,
						model: "MiniMax-M3.1-Flash",
						choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
					},
				];
				if (upstreamOptions?.["include_usage"] === true) {
					chunks.push({
						id: "chatcmpl-minimax-usage",
						object: "chat.completion.chunk",
						created: 1,
						model: "MiniMax-M3.1-Flash",
						choices: [],
						usage: {
							prompt_tokens: 1200,
							completion_tokens: 30,
							total_tokens: 1230,
							prompt_tokens_details: { cached_tokens: 1024 },
						},
					});
				}
				return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
					headers: { "content-type": "text/event-stream" },
				});
			});
			const { app } = buildApp(provider as unknown as Record<string, unknown>);
			const response = await request(app)
				.post("/v1/chat/completions")
				.send({
					model: "chat-group",
					messages: [{ role: "user", content: "Return OK" }],
					stream: true,
					...(streamOptions ? { stream_options: streamOptions } : {}),
				})
				.expect(200);
			expect(response.text).toContain('"content":"OK"');
			const chunks = response.text
				.split("\n")
				.filter((line) => line.startsWith("data: {"))
				.map((line) => JSON.parse(line.slice(6)));
			if (streamOptions?.include_usage) {
				expect(chunks.filter((chunk) => chunk.usage)).toHaveLength(1);
				expect(chunks.at(-1)?.usage).toMatchObject({
					prompt_tokens: 1200,
					completion_tokens: 30,
					prompt_tokens_details: { cached_tokens: 1024 },
				});
			} else {
				expect(chunks).toHaveLength(1);
				expect(response.text).not.toContain('"usage":');
			}
			expect(response.text).not.toContain('"_usage":');
			expect(spendSpy).toHaveBeenCalledTimes(1);
			expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
				status: SpendLogStatus.Success,
				prompt_tokens: 1200,
				completion_tokens: 30,
				total_tokens: 1230,
				cache_read_input_tokens: 1024,
			});
		},
	);

	it("clamps the streaming direct request's max_completion_tokens to the deployment max_output_tokens", async () => {
		const provider = baseProvider({
			transformRequest: jest.fn().mockImplementation((_model, messages, params) => ({
				url: "https://provider.example/v1/chat/completions",
				method: "POST",
				headers: {},
				body: {
					model: "upstream-model",
					messages: messages,
					stream: true,
					max_completion_tokens: params["max_completion_tokens"],
				},
			})),
			streamResponse: async function* () {
				yield {
					id: "chatcmpl-clamp",
					object: "chat.completion.chunk",
					created: 1,
					model: "upstream-model",
					choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }],
				};
			},
		});
		const { app, router } = buildApp(provider as unknown as Record<string, unknown>);
		const candidate = router.getAvailableDeployment() as { deployment: { model_info?: Record<string, unknown> } };
		candidate.deployment.model_info = { ...(candidate.deployment.model_info ?? {}), max_output_tokens: 49_152 };

		await request(app)
			.post("/v1/chat/completions")
			.send({
				model: "chat-group",
				messages: [{ role: "user", content: "Return OK" }],
				stream: true,
				max_completion_tokens: 128_000,
			})
			.expect(200);

		const fetchMock = jest.mocked(global.fetch);
		const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
		const sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
		expect(sentBody["max_completion_tokens"]).toBe(49_152);
	});

	let spendSpy: jest.SpyInstance;
	let previousStorePrompts: string | undefined;

	beforeEach(() => {
		previousStorePrompts = process.env["STORE_PROMPTS_IN_SPEND_LOGS"];
		process.env["STORE_PROMPTS_IN_SPEND_LOGS"] = "true";
		spendSpy = jest
			.spyOn(SpendSettlementWriter, "trackSpendLog")
			.mockResolvedValue({ status: "committed", requestId: "request-1", spend: 0 });
		jest.spyOn(global, "fetch").mockResolvedValue(new globalThis.Response("stream"));
	});

	afterEach(() => {
		if (previousStorePrompts === undefined) {
			delete process.env["STORE_PROMPTS_IN_SPEND_LOGS"];
		} else {
			process.env["STORE_PROMPTS_IN_SPEND_LOGS"] = previousStorePrompts;
		}
		jest.restoreAllMocks();
	});

	it.each(["http", "network"])("attributes exhausted streaming fallbacks to the last actual deployment (%s)", async (failure) => {
		const provider = baseProvider();
		const { app, router } = buildApp(
			provider,
			jest.fn((model: string) => (model === "chat-group" ? "fallback-group" : null)),
		);
		const first = router.getAvailableDeployment();
		const finalDeployment = {
			model_name: "fallback-group",
			litellm_params: { model: "MiniMax-M3.1-Flash", custom_llm_provider: "minimax" },
			model_info: { id: "dep-final" },
		};
		router.getAvailableDeployment.mockImplementation((model: string) =>
			model === "chat-group" ? first : { deployment: finalDeployment, provider },
		);
		const fetchMock = jest.mocked(global.fetch);
		fetchMock.mockReset().mockResolvedValueOnce(new Response('{"error":"initial unavailable"}', { status: 503 }));
		if (failure === "network") {
			fetchMock.mockRejectedValueOnce(new TypeError("final connection failed"));
		} else {
			fetchMock.mockResolvedValueOnce(new Response('{"error":"final overloaded"}', { status: 529 }));
		}
		await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hello" }], stream: true });
		expect(fetchMock).toHaveBeenCalledTimes(2);
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			model: "MiniMax-M3.1-Flash",
			model_group: "chat-group",
			model_id: "dep-final",
			custom_llm_provider: "minimax",
			metadata: { fallback_models: ["chat-group", "fallback-group"] },
		});
	});

	it("聚合多 choice、tool calls、reasoning、真实 usage，并不向客户端泄漏内部 usage", async () => {
		const provider = baseProvider({
			streamResponse: async function* () {
				yield {
					id: "chatcmpl-stream",
					object: "chat.completion.chunk",
					created: 123,
					model: "upstream-model",
					choices: [
						{ index: 0, delta: { role: "assistant", content: "Hel", reasoning_content: "think-" }, finish_reason: null },
						{
							index: 1,
							delta: {
								role: "assistant",
								tool_calls: [{ index: 0, id: "call_", type: "function", function: { name: "look", arguments: '{"q":' } }],
							},
							finish_reason: null,
						},
					],
				};
				yield {
					id: "chatcmpl-stream",
					object: "chat.completion.chunk",
					created: 123,
					model: "upstream-model",
					choices: [
						{
							index: 0,
							delta: {
								content: "lo",
								reasoning_content: "done",
								thinking_blocks: [{ type: "thinking", thinking: "t", signature: "s" }],
								provider_specific_fields: { citations: [{ url: "https://example.com" }] },
							},
							finish_reason: "stop",
						},
						{
							index: 1,
							delta: { tool_calls: [{ index: 0, id: "1", function: { name: "up", arguments: '"x"}' } }] },
							finish_reason: "tool_calls",
						},
					],
					_usage: {
						prompt_tokens: 11,
						completion_tokens: 7,
						total_tokens: 18,
						cache_creation_input_tokens: 3,
						cache_read_input_tokens: 5,
					},
				};
			},
		});
		const { app, router } = buildApp(provider);
		router.resolveModelGroupWithTrace.mockReturnValue({
			inputModel: "chat-group",
			resolvedModel: "resolved-chat-group",
			resolutionPath: ["chat-group", "nested-alias", "resolved-chat-group"],
		});

		const response = await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).not.toContain("_usage");
		expect(response.text).not.toContain("_modelResolutionChain");
		expect(global.fetch).toHaveBeenCalledWith(
			"https://provider.example/v1/messages",
			expect.objectContaining({ signal: expect.any(AbortSignal) }),
		);
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Success,
			prompt_tokens: 11,
			completion_tokens: 7,
			total_tokens: 18,
			cache_creation_input_tokens: 3,
			cache_read_input_tokens: 5,
			metadata: {
				model_resolution_chain: [
					{
						fallback_index: 0,
						input_model: "chat-group",
						resolved_model: "resolved-chat-group",
						resolution_path: ["chat-group", "nested-alias", "resolved-chat-group"],
					},
				],
			},
			messages: [{ role: "user", content: "hello" }],
			response: {
				id: "chatcmpl-stream",
				object: "chat.completion",
				created: 123,
				model: "chat-group",
				choices: [
					{
						index: 0,
						finish_reason: "stop",
						message: {
							role: "assistant",
							content: "Hello",
							reasoning_content: "think-done",
							thinking_blocks: [{ type: "thinking", thinking: "t", signature: "s" }],
							provider_specific_fields: { citations: [{ url: "https://example.com" }] },
						},
					},
					{
						index: 1,
						finish_reason: "tool_calls",
						message: {
							role: "assistant",
							content: null,
							tool_calls: [{ id: "call_1", type: "function", function: { name: "lookup", arguments: '{"q":"x"}' } }],
						},
					},
				],
			},
		});
	});

	it("include_usage 按 OpenAI 契约在 DONE 前发送唯一 usage chunk", async () => {
		const provider = baseProvider({
			streamResponse: async function* () {
				yield {
					id: "chatcmpl-usage",
					object: "chat.completion.chunk",
					created: 123,
					model: "upstream-model",
					choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }],
				};
				yield {
					id: "chatcmpl-usage",
					object: "chat.completion.chunk",
					created: 123,
					model: "upstream-model",
					choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
					_usage: {
						prompt_tokens: 11,
						completion_tokens: 2,
						total_tokens: 13,
						cache_creation_input_tokens: 3,
						cache_read_input_tokens: 5,
					},
				};
			},
		});
		const { app } = buildApp(provider);

		const response = await request(app)
			.post("/v1/chat/completions")
			.send({
				model: "chat-group",
				messages: [{ role: "user", content: "hello" }],
				stream: true,
				stream_options: { include_usage: true },
			})
			.expect(200);

		const payloads = response.text
			.split("\n\n")
			.filter((event) => event.startsWith("data: ") && event !== "data: [DONE]")
			.map((event) => JSON.parse(event.slice("data: ".length)) as Record<string, unknown>);
		expect(payloads).toHaveLength(3);
		expect(payloads.slice(0, -1)).toEqual([
			expect.objectContaining({ choices: expect.any(Array), usage: null }),
			expect.objectContaining({ choices: expect.any(Array), usage: null }),
		]);
		expect(payloads.at(-1)).toEqual({
			id: "chatcmpl-usage",
			object: "chat.completion.chunk",
			created: 123,
			model: "chat-group",
			choices: [],
			usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 },
		});
		expect(response.text.trimEnd().endsWith("data: [DONE]")).toBe(true);
		expect(response.text).not.toContain("_usage");
		expect(response.text).not.toContain("cache_creation_input_tokens");
	});

	it("provider JSON fallback 也记录 response 与 usage", async () => {
		jest.spyOn(global, "fetch").mockResolvedValue({
			ok: true,
			body: null,
			json: async () => ({ id: "raw" }),
		} as unknown as Response);
		const transformed = {
			id: "chatcmpl-json",
			object: "chat.completion",
			created: 456,
			model: "upstream-model",
			choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "fallback" } }],
			usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
		};
		const provider = baseProvider({
			supportsStreaming: jest.fn().mockReturnValue(false),
			transformResponse: jest.fn().mockReturnValue(transformed),
		});
		const { app } = buildApp(provider);

		await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Success,
			prompt_tokens: 4,
			completion_tokens: 2,
			response: expect.objectContaining({ id: "chatcmpl-json", model: "chat-group" }),
		});
	});

	it("provider 已完成后的 accounting failure 不追加 provider failure 账务", async () => {
		spendSpy.mockRejectedValueOnce(new Error("accounting unavailable"));
		const releaseSpy = jest.spyOn(SpendReservationLedger, "releaseSpend").mockResolvedValue({
			status: "released",
			requestId: "request-1",
			reserved: 0,
			actual: null,
		});
		const provider = baseProvider({
			streamResponse: async function* () {
				yield {
					id: "chatcmpl-accounting",
					object: "chat.completion.chunk",
					created: 123,
					model: "upstream-model",
					choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }],
					_usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
				};
			},
		});
		const { app } = buildApp(provider);

		await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ status: SpendLogStatus.Success });
		expect(releaseSpy).not.toHaveBeenCalled();
	});

	it("无可用 deployment 的终止失败日志保存初始 alias 轨迹和 fallback 统计", async () => {
		const provider = baseProvider();
		const { app, router } = buildApp(provider);
		router.getAvailableDeployment.mockReturnValue(null);
		router.resolveModelGroupWithTrace.mockReturnValue({
			inputModel: "request-alias",
			resolvedModel: "resolved-chat-group",
			resolutionPath: ["request-alias", "nested-alias", "resolved-chat-group"],
		});

		await request(app)
			.post("/v1/chat/completions")
			.send({ model: "request-alias", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(429);

		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			metadata: {
				attempted_retries: 0,
				max_retries: 3,
				fallback_models: ["request-alias"],
				model_resolution_chain: [
					{
						fallback_index: 0,
						input_model: "request-alias",
						resolved_model: "resolved-chat-group",
						resolution_path: ["request-alias", "nested-alias", "resolved-chat-group"],
					},
				],
			},
		});
	});

	it("partial failure 保存已聚合 response/usage，且已输出内容后不 fallback", async () => {
		const getNextFallback = jest.fn().mockReturnValue("fallback-model");
		const provider = baseProvider({
			streamResponse: async function* () {
				yield {
					id: "chatcmpl-partial",
					object: "chat.completion.chunk",
					created: 789,
					model: "upstream-model",
					choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }],
					_usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
				};
				throw new Error("stream broke");
			},
		});
		const { app } = buildApp(provider, getNextFallback);

		const response = await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		// 通用异常按 server_error 下发；旧实现固定 "stream_error"，下游无法判断可重试性。
		expect(response.text).toContain('"code":"server_error"');
		expect(getNextFallback).not.toHaveBeenCalled();
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Failure,
			prompt_tokens: 2,
			completion_tokens: 1,
			response: expect.objectContaining({
				id: "chatcmpl-partial",
				choices: [expect.objectContaining({ message: expect.objectContaining({ content: "partial" }) })],
			}),
			error_information: expect.objectContaining({ error_message: expect.stringContaining("stream broke") }),
		});
	});

	it("流内失败的 429 保留可重试分类而不是通用 server_error", async () => {
		// 生产回归：上游 429 在 SSE 已开始后只能走流内错误帧，若压成 server_error
		// 下游不会按限流退避重试。这里验证分类真的落到了线上帧里。
		const provider = baseProvider({
			streamResponse: async function* () {
				yield {
					id: "chatcmpl-429",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }],
				};
				throw new RateLimitError("upstream overloaded", { status_code: 429 });
			},
		});
		const { app } = buildApp(provider);

		const response = await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).toContain('"code":"rate_limit_exceeded"');
		expect(response.text).toContain('"type":"rate_limit_error"');
	});

	it("把 provider 特有的流内错误码归一成下游 rate_limit_exceeded", async () => {
		// DevEco 的 WaitingInLine 流内错误体把排队状态放在数值 code=429，type 则是
		// 供应商私有词表。旧路径只 String(JSON) 成裸 Error，下游只看到 server_error；
		// 现在应由 provider 策略还原 429，并把可重试语义写进 OpenAI 流错误帧。
		const provider = baseProvider({
			streamResponse: async function* () {
				yield {
					id: "chatcmpl-deveco-429",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { role: "assistant", content: "partial" }, finish_reason: null }],
				};
				yield {
					error: {
						code: 429,
						type: "WaitingInLine",
						message: "The model is currently under high demand. You are now in position 24 of the queue.",
					},
				};
			},
		});
		const { app } = buildApp(provider, jest.fn().mockReturnValue(null), { llmProvider: "deveco" });

		const response = await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hello" }], stream: true })
			.expect(200);

		expect(response.text).toContain('"code":"rate_limit_exceeded"');
		expect(response.text).toContain('"type":"rate_limit_error"');
		expect(response.text).toContain("currently under high demand");
		const sent = response.text.split("\n").find((line) => line.startsWith('data: {"error":'));
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			proxy_server_request: { downstream_error: JSON.parse(sent!.slice(6)) },
			metadata: { upstream_errors: [expect.objectContaining({ type: "WaitingInLine", status_code: 200 })] },
		});
	});

	it("preserves cost supplied by the final streaming usage", async () => {
		const provider = baseProvider({
			streamResponse: async function* () {
				yield { id: "cost-stream", choices: [], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3, cost: 0.12 } };
			},
		});
		const { app } = buildApp(provider);
		const response = await request(app)
			.post("/v1/chat/completions")
			.send({
				model: "chat-group",
				messages: [{ role: "user", content: "hi" }],
				stream: true,
				stream_options: { include_usage: true },
			});
		expect(response.status).toBe(200);
		expect(response.text).toContain('"cost":0.12');
	});
	it("链耗尽时保留已知的限流分类并归账到最后实际部署", async () => {
		const provider = baseProvider({
			streamResponse: async function* () {
				yield { error: { message: "unknown upstream failure" } };
			},
		});
		const { app, router } = buildApp(
			provider,
			jest.fn((model: string) => (model === "chat-group" ? "other" : null)),
		);
		const primary = router.getAvailableDeployment();
		router.getAvailableDeployment.mockImplementation((model: string) =>
			model === "chat-group"
				? primary
				: { provider, deployment: { ...primary.deployment, model_name: model, model_info: { id: "other" } } },
		);
		jest.mocked(global.fetch)
			.mockReset()
			.mockResolvedValueOnce(new Response('{"error":"rate limited"}', { status: 429 }))
			.mockResolvedValueOnce(new Response("stream"));
		const response = await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hi" }], stream: true });
		expect(response.text).toContain('"code":"rate_limit_exceeded"');
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ status: SpendLogStatus.Failure, model_id: "other" });
	});

	it.each(["连接", "接收流"])("%s时取消仍然结算一次并释放预算，不转发给下一个模型", async (stage) => {
		const aborted = new DOMException("cancelled", "AbortError");
		const { app, router } = buildApp(
			baseProvider({
				streamResponse: async function* () {
					yield { choices: [{ index: 0, delta: { role: "assistant" } }] };
					throw aborted;
				},
			}),
			jest.fn().mockReturnValue("other"),
		);
		const release = jest
			.spyOn(SpendReservationLedger, "releaseSpend")
			.mockResolvedValue({ status: "released", requestId: "request-1", reserved: 0, actual: null });
		if (stage === "连接") {
			jest.mocked(global.fetch).mockRejectedValueOnce(aborted);
		}
		await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hi" }], stream: true });
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
			status: SpendLogStatus.Aborted,
			metadata: { termination_reason: "client_disconnected" },
		});
		expect(getLiveResponse(spendSpy.mock.calls[0]![1].request_id)).toBeUndefined();
		expect(release).toHaveBeenCalledTimes(1);
		expect(router.markFailed).not.toHaveBeenCalled();
		expect(global.fetch).toHaveBeenCalledTimes(1);
	});

	it("tries sibling fallback before first output and records only the successful deployment", async () => {
		let attempts = 0;
		const provider = baseProvider({
			streamResponse: async function* () {
				attempts++;
				if (attempts < 3) throw new Error("before output");
				yield {
					id: "recovered",
					choices: [{ index: 0, delta: { content: "recovered" }, finish_reason: "stop" }],
					usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
				};
			},
		});
		const next = jest.fn((model: string, index: number) => (model === "chat-group" ? (["fb1", "fb2"][index] ?? null) : null));
		const { app, router } = buildApp(provider, next);
		const forget = jest.fn();
		Object.assign(router, { forgetSessionAliasAffinity: forget });
		router.getAvailableDeployment.mockImplementation((model: string) => ({
			provider: provider,
			deployment: {
				model_name: model,
				litellm_params: { model: "anthropic/upstream-model", custom_llm_provider: "anthropic" },
				model_info: { id: model },
			},
		}));
		const response = await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hi" }], stream: true });
		expect(response.status).toBe(200);
		expect(response.text).toContain("recovered");
		expect(response.text).not.toContain('"error"');
		expect(attempts).toBe(3);
		expect(forget).toHaveBeenCalledTimes(2);
		expect(spendSpy).toHaveBeenCalledTimes(1);
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ model_id: "fb2", status: SpendLogStatus.Success });
	});
});

describe("Dashboard TTFT 口径", () => {
	let spendSpy: jest.SpyInstance;
	let previousStorePrompts: string | undefined;

	beforeEach(() => {
		previousStorePrompts = process.env["STORE_PROMPTS_IN_SPEND_LOGS"];
		process.env["STORE_PROMPTS_IN_SPEND_LOGS"] = "true";
		spendSpy = jest
			.spyOn(SpendSettlementWriter, "trackSpendLog")
			.mockResolvedValue({ status: "committed", requestId: "request-1", spend: 0 });
		jest.spyOn(global, "fetch").mockResolvedValue(new globalThis.Response("stream"));
	});

	afterEach(() => {
		if (previousStorePrompts === undefined) {
			delete process.env["STORE_PROMPTS_IN_SPEND_LOGS"];
		} else {
			process.env["STORE_PROMPTS_IN_SPEND_LOGS"] = previousStorePrompts;
		}
		jest.restoreAllMocks();
	});

	it("从请求到达起算，handler 之前的本地等待计入 TTFT", async () => {
		let arrivedAt: number | undefined;
		const provider = baseProvider({
			streamResponse: async function* () {
				yield { id: "arrival", choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] };
			},
		});
		const { app } = buildApp(provider, jest.fn().mockReturnValue(null), {
			arrivalDelayMs: 30,
			onArrival: (at) => {
				arrivedAt = at;
			},
		});
		await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hi" }], stream: true })
			.expect(200);
		const log = spendSpy.mock.calls[0]?.[1] as unknown as { startTime: string; completionStartTime: string };
		expect(arrivedAt).toBeDefined();
		// 起点必须等于到达时刻；修复前这里是进入 handler 的时间，会把 30ms 的本地等待排除掉。
		expect(log.startTime).toBe(new Date(arrivedAt!).toISOString());
		expect(new Date(log.completionStartTime).getTime() - new Date(log.startTime).getTime()).toBeGreaterThanOrEqual(20);
	});

	it("流式 TTFT 取首个写回下游的内容帧，被过滤的上游 chunk 不算首字", async () => {
		let afterIgnoredChunk = 0;
		const provider = baseProvider({
			streamResponse: async function* () {
				// 只有 usage、没有 choices 的 chunk 在 include_usage=false 时不会写给客户端，
				// 上游先吐出它不代表客户端拿到了首字。
				yield {
					id: "ttft",
					object: "chat.completion.chunk",
					choices: [],
					usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
				};
				afterIgnoredChunk = Date.now();
				await new Promise((resolve) => setTimeout(resolve, 30));
				yield {
					id: "ttft",
					object: "chat.completion.chunk",
					choices: [{ index: 0, delta: { content: "hi" }, finish_reason: "stop" }],
				};
			},
		});
		const { app } = buildApp(provider);
		const response = await request(app)
			.post("/v1/chat/completions")
			.send({ model: "chat-group", messages: [{ role: "user", content: "hi" }], stream: true })
			.expect(200);
		expect(response.text).toContain('"content":"hi"');
		const log = spendSpy.mock.calls[0]?.[1] as unknown as { completionStartTime: string; endTime: string };
		// 修复前首字记在上游第一个 chunk 到达时（早于这里的 30ms），客户端此刻还没收到任何内容。
		expect(new Date(log.completionStartTime).getTime()).toBeGreaterThanOrEqual(afterIgnoredChunk + 20);
		expect(new Date(log.completionStartTime).getTime()).toBeLessThanOrEqual(new Date(log.endTime).getTime());
	});

	it.each([
		["正文", { content: "hello" }],
		["思考", { reasoning_content: "thinking" }],
		["拒绝", { refusal: "declined" }],
		["工具", { tool_calls: [{ index: 0, id: "call", function: { name: "lookup", arguments: "" } }] }],
	])("首个%s增量出现时补写在途 TTFT，保留已经写出的角色和用量帧", async (_kind, delta) => {
		const markCompletionStart = jest.fn();
		let marksBeforeContent = -1;
		let marksAfterContent = -1;
		const provider = baseProvider({
			streamResponse: async function* () {
				yield { id: "in-flight", choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] };
				yield {
					id: "in-flight",
					object: "chat.completion.chunk",
					choices: [],
					usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
				};
				marksBeforeContent = markCompletionStart.mock.calls.length;
				yield { id: "in-flight", choices: [{ index: 0, delta: delta, finish_reason: null }] };
				marksAfterContent = markCompletionStart.mock.calls.length;
				yield { id: "in-flight", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
			},
		});
		const { app } = buildApp(provider, jest.fn().mockReturnValue(null), {
			journal: { observeUpstream: () => false, markCompletionStart: markCompletionStart, flush: async () => undefined },
		});
		const response = await request(app)
			.post("/v1/chat/completions")
			.send({
				model: "chat-group",
				messages: [{ role: "user", content: "hi" }],
				stream: true,
				stream_options: { include_usage: true },
			})
			.expect(200);
		expect(response.text).toContain('"role":"assistant"');
		expect(response.text).toContain('"total_tokens":1');
		expect(marksBeforeContent).toBe(0);
		expect(marksAfterContent).toBe(1);
		const log = spendSpy.mock.calls[0]?.[1] as unknown as { completionStartTime: string };
		expect(markCompletionStart).toHaveBeenCalledTimes(1);
		const persistedAt = markCompletionStart.mock.calls[0]?.[0] as Date;
		expect(persistedAt.toISOString()).toBe(log.completionStartTime);
	});

	it.each([
		[false, SpendLogStatus.Success],
		[false, SpendLogStatus.Failure],
		[true, SpendLogStatus.Success],
		[true, SpendLogStatus.Failure],
	] as const)("内置能力=%s，%s 的结束时间不计入最终检查点写入", async (builtin, status) => {
		const start = Date.now();
		const checkpoint = jest.spyOn(ActiveRequestStore, "checkpointActiveRequest").mockImplementation(async () => {
			jest.setSystemTime(start + 5100);
			return true;
		});
		async function* streamResponse() {
			yield { id: "timed", choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }] };
			jest.setSystemTime(start + 100);
			if (status === SpendLogStatus.Failure) {
				throw new Error("interrupted");
			}
			yield { id: "timed", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] };
		}
		const { app, router } = buildApp(baseProvider({ streamResponse }));
		if (builtin) {
			jest.spyOn(WebCapability, "prepareOpenAIWebRequest").mockResolvedValue({
				messages: [{ role: "user", content: "hi" }],
				binding: { executors: [], maxIterations: 1, maxOutputTokens: 10 },
			});
			router.completion.mockResolvedValue({ stream: streamResponse() });
		}
		jest.useFakeTimers({ now: start, doNotFake: ["nextTick", "queueMicrotask", "setImmediate", "clearImmediate"] });
		try {
			const response = await request(app)
				.post("/v1/chat/completions")
				.send({ model: "chat-group", messages: [{ role: "user", content: "hi" }], stream: true })
				.expect(200);
			expect(response.text).toContain(status === SpendLogStatus.Success ? "data: [DONE]" : '"error"');
			expect(checkpoint).toHaveBeenCalledTimes(1);
			expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({
				status: status,
				completionStartTime: new Date(start).toISOString(),
				endTime: new Date(start + 100).toISOString(),
			});
		} finally {
			jest.useRealTimers();
		}
	});

	it("内置能力轮次只有角色、用量和终止帧时保留空 TTFT", async () => {
		jest.spyOn(WebCapability, "prepareOpenAIWebRequest").mockResolvedValue({
			messages: [{ role: "user", content: "hi" }],
			binding: { executors: [], maxIterations: 1, maxOutputTokens: 10 },
		});
		const markCompletionStart = jest.fn();
		const { app, router } = buildApp(baseProvider(), jest.fn(), {
			journal: { observeUpstream: () => false, markCompletionStart: markCompletionStart, flush: async () => undefined },
		});
		router.completion.mockResolvedValue({
			stream: (async function* () {
				yield { id: "no-output", choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: "stop" }] };
				yield { id: "no-output", choices: [], usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } };
			})(),
		});
		const response = await request(app)
			.post("/v1/chat/completions")
			.send({
				model: "chat-group",
				messages: [{ role: "user", content: "hi" }],
				stream: true,
				stream_options: { include_usage: true },
			})
			.expect(200);
		expect(response.text).toContain("data: [DONE]");
		expect(response.text).toContain('"finish_reason":"stop"');
		expect(markCompletionStart).not.toHaveBeenCalled();
		expect(spendSpy.mock.calls[0]?.[1]).toMatchObject({ status: SpendLogStatus.Success, total_tokens: 1, completionStartTime: null });
	});
});
