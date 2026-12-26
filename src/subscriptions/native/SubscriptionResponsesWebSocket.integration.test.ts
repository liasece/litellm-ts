import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { ApiError } from "../../core/api/ApiError";
import type { DrizzleDb } from "../../core/db/Database";
import { setSubscriptionRequestHandler } from "../../router/SubscriptionDispatch";
import { buildSessionPath } from "../../spend/sessionBranch";
import * as settlement from "../../spend/SpendSettlementQueue";
import type { SpendLog } from "../../types/spend";
import { SubscriptionBridge } from "./bridge";
import { SubscriptionAccountScheduler } from "./scheduler";
import { registerSubscriptionResponsesWebSocket } from "./SubscriptionResponsesWebSocket";
import type { SubscriptionAccount, SubscriptionProviderAdapter } from "./types";
import { wireDialect } from "../../protocol/dialect";

const ACCOUNT: SubscriptionAccount = {
	id: "codex-1",
	source: "codex",
	key: "codex-test.json",
	disabled: false,
	weight: 1,
	raw: { type: "codex", access_token: "token", account_id: "acct" },
};

const DEPLOYMENT = {
	model_name: "client-model",
	litellm_params: { model: "codex-subscription/client-model", custom_llm_provider: "codex-subscription" },
	model_info: { id: "dep-codex" },
};

interface Harness {
	readonly server: Server;
	readonly url: string;
	readonly calls: Array<Record<string, unknown>>;
	/** 本轮记到 router 上的部署失败（用于验证冷却原因是否保留上游原文） */
	readonly failures: Array<{ deployment: { model_info?: { id?: string } }; error: Error }>;
	allow: boolean;
	userId: string;
	drain: () => Promise<void>;
	close: () => Promise<void>;
}

function adapter(calls: Array<Record<string, unknown>>): SubscriptionProviderAdapter {
	return {
		source: "codex",
		displayName: "Codex",
		auth: {
			source: "codex",
			ensureCredential: async () => "token",
			refresh: async () => undefined,
		},
		supports: () => true,
		route: () => wireDialect("fake.responses", "responses"),
		resolveModel: (model) => model,
		build: async (context) => {
			calls.push(context.body);
			return {
				url: "https://upstream.test/responses",
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: context.body,
				model: context.model,
				stream: true,
				protocol: "responses",
			};
		},
		catalog: async () => [],
		quota: async () => ({ fetchedAt: new Date().toISOString() }),
	};
}

async function buildHarness(db?: DrizzleDb): Promise<Harness> {
	const calls: Array<Record<string, unknown>> = [];
	const provider = adapter(calls);
	const bridge = new SubscriptionBridge({
		accounts: {
			list: async () => [ACCOUNT],
			findByKey: async () => ACCOUNT,
		} as never,
		scheduler: new SubscriptionAccountScheduler(),
		providers: {
			get: (source) => (source === "codex" ? provider : undefined),
			list: () => [provider],
		},
	});
	setSubscriptionRequestHandler((req, options) => bridge.execute(req, options));
	const failures: Array<{ deployment: { model_info?: { id?: string } }; error: Error }> = [];
	const router = {
		getAvailableDeployment: () => ({ deployment: DEPLOYMENT, provider: {} }),
		getDeployments: () => [DEPLOYMENT],
		recordDeploymentSuccess: () => undefined,
		recordDeploymentFailure: (deployment: { model_info?: { id?: string } }, error: Error) => {
			failures.push({ deployment, error });
		},
	};
	const container = {
		router: router,
		db: { db: db },
		runtimeConfigService: { runWithSnapshot: async (_router: unknown, callback: () => Promise<unknown>) => await callback() },
		authMiddleware: (req: { auth?: unknown }, _res: unknown, next: (error?: unknown) => void) => {
			if (!harness.allow) {
				next(ApiError.unauthorized("API 密钥无效"));
				return;
			}
			req.auth = { api_key: "sk-test", user_id: harness.userId };
			next();
		},
		authorizationGuard: { middleware: () => (_req: unknown, _res: unknown, next: () => void) => next() },
	};
	const server = createServer();
	const route = registerSubscriptionResponsesWebSocket(server, container as never);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const address = server.address() as AddressInfo;
	const harness: Harness = {
		server: server,
		url: `ws://127.0.0.1:${address.port}/v1/responses`,
		calls: calls,
		failures: failures,
		allow: true,
		userId: "user-1",
		drain: route.close,
		close: async () => {
			await route.close();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
	return harness;
}

class MessageQueue {
	private readonly queue: Array<Record<string, unknown>> = [];
	private readonly waiters: Array<(value: Record<string, unknown>) => void> = [];

	constructor(socket: WebSocket) {
		socket.on("message", (data: WebSocket.RawData) => {
			const value = JSON.parse(data.toString()) as Record<string, unknown>;
			const waiter = this.waiters.shift();
			if (waiter) {
				waiter(value);
			} else {
				this.queue.push(value);
			}
		});
	}

	next(): Promise<Record<string, unknown>> {
		const value = this.queue.shift();
		if (value) {
			return Promise.resolve(value);
		}
		return new Promise((resolve) => this.waiters.push(resolve));
	}
}

function open(url: string, headers: Record<string, string> = {}): Promise<WebSocket> {
	return new Promise((resolve, reject) => {
		const socket = new WebSocket(url, { headers: { ...headers, authorization: "Bearer sk-test" } });
		socket.once("open", () => resolve(socket));
		socket.once("error", reject);
	});
}

function sse(events: unknown[]): Response {
	const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n";
	return new Response(text, { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(() => {
	setSubscriptionRequestHandler(undefined);
	jest.restoreAllMocks();
});

function nextSettledLog(): Promise<SpendLog> {
	return new Promise((resolve) => {
		jest.spyOn(settlement, "queueSpendLog").mockImplementationOnce(async (_db, entry) => resolve(entry));
	});
}

it.each([
	{ type: "response.reasoning_summary_text.delta", delta: "thinking" },
	{ type: "response.output_item.added", item: { type: "function_call", name: "weather", arguments: "" } },
	{ type: "response.image_generation_call.completed", result: "AA==" },
])("按 WebSocket 每轮计时，只在实际内容帧 $type 写出后记录 TTFT", async (content) => {
	const harness = await buildHarness({} as DrizzleDb);
	const socket = await open(harness.url);
	const messages = new MessageQueue(socket);
	const stream = new TransformStream<Uint8Array, Uint8Array>();
	const writer = stream.writable.getWriter();
	const frame = (event: unknown) => writer.write(Buffer.from(`data: ${JSON.stringify(event)}\n\n`));
	const create = () => socket.send(JSON.stringify({ type: "response.create", model: "client-model", input: [] }));
	try {
		const fetchSpy = jest
			.spyOn(globalThis, "fetch")
			.mockResolvedValueOnce(new Response(stream.readable, { headers: { "content-type": "text/event-stream" } }));
		const settled = nextSettledLog();
		await delay(12);
		const submittedAt = Date.now();
		create();
		await frame({ type: "response.created", response: { status: "in_progress", output: [] } });
		expect((await messages.next())["type"]).toBe("response.created");
		await frame({ type: "response.output_text.delta", delta: "" });
		expect((await messages.next())["delta"]).toBe("");
		await frame({ type: "response.output_item.added", item: { type: "message", id: "shell", status: "in_progress", content: [] } });
		expect((await messages.next())["type"]).toBe("response.output_item.added");
		await delay(12);
		const beforeContent = Date.now();
		await frame(content);
		expect(await messages.next()).toEqual(content);
		const deliveredAt = Date.now();
		await delay(12);
		const complete = { type: "response.completed", response: { id: "resp_t", output: [], usage: { output_tokens: 2 } } };
		await frame(complete);
		await writer.close();
		expect((await messages.next())["type"]).toBe("response.completed");
		const log = await settled;
		const first = Date.parse(log.completionStartTime ?? "");
		expect(Date.parse(log.startTime)).toBeGreaterThanOrEqual(submittedAt);
		expect(first).toBeGreaterThanOrEqual(beforeContent);
		expect(first).toBeLessThanOrEqual(deliveredAt);
		expect(first).toBeLessThan(Date.parse(log.endTime));
		const empty = nextSettledLog();
		fetchSpy.mockResolvedValueOnce(sse([complete]));
		create();
		expect((await messages.next())["type"]).toBe("response.completed");
		expect((await empty).completionStartTime).toBeNull();
	} finally {
		socket.close();
		await harness.close();
	}
});

it("WebSocket 逐帧转发 Responses 事件并支持 previous_response_id 合并", async () => {
	const harness = await buildHarness();
	const socket = await open(harness.url);
	const messages = new MessageQueue(socket);
	try {
		jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			sse([
				{ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: { type: "message", role: "assistant", content: [{ type: "output_text", text: "hello" }] },
				},
				{
					type: "response.completed",
					response: {
						id: "resp_1",
						status: "completed",
						output: [],
						usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
					},
				},
			]),
		);
		socket.send(
			JSON.stringify({
				type: "response.create",
				model: "client-model",
				input: [{ role: "user", content: "hi" }],
			}),
		);
		expect((await messages.next())["type"]).toBe("response.created");
		expect((await messages.next())["type"]).toBe("response.output_item.done");
		expect((await messages.next())["type"]).toBe("response.completed");

		jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			sse([
				{ type: "response.created", response: { id: "resp_2", status: "in_progress", output: [] } },
				{ type: "response.completed", response: { id: "resp_2", status: "completed", output: [] } },
			]),
		);
		socket.send(
			JSON.stringify({
				type: "response.create",
				model: "client-model",
				previous_response_id: "resp_1",
				input: [{ role: "user", content: "again" }],
			}),
		);
		expect((await messages.next())["type"]).toBe("response.created");
		expect((await messages.next())["type"]).toBe("response.completed");
		expect(harness.calls).toHaveLength(2);
		const second = harness.calls[1] as { input: unknown[]; previous_response_id?: string };
		expect(second.previous_response_id).toBeUndefined();
		expect(second.input).toHaveLength(3);
		expect(second.input[1]).toMatchObject({ type: "message" });
	} finally {
		socket.close();
		await harness.close();
	}
});

it("预热、续接与独立轮次分别使用本轮归属，切换线程或调用方时不重放其他上下文", async () => {
	jest.replaceProperty(process, "env", { ...process.env, STORE_PROMPTS_IN_SPEND_LOGS: "true" });
	const harness = await buildHarness({} as DrizzleDb);
	const headerSession = "8fbb7c04-c8ef-4c85-b606-422af63354f4";
	const thread = "3224a532-5b3f-4b90-a9e6-7bdebde51f46";
	const socket = await open(harness.url.replace("/v1/responses", "/backend-api/codex/responses"), { "session-id": headerSession });
	const events = new MessageQueue(socket);
	const send = (body: Record<string, unknown>) => socket.send(JSON.stringify(body));
	const first = { role: "user", content: "first" };
	const follow = { type: "function_call_output", call_id: "tool-1", output: "output" };
	const reply = { role: "assistant", content: "reply" };
	const create = { type: "response.create", model: "client-model", input: [first] };
	try {
		const upstream = jest.spyOn(globalThis, "fetch");
		const promptCacheKey = "db3abc9b-cbc0-4b01-9e30-0c1ff2bb9d1b";
		send({ ...create, generate: false, instructions: "keep context", client_metadata: { thread_id: thread } });
		expect((await events.next()).type).toBe("response.created");
		expect((await events.next()).type).toBe("response.completed");
		expect(upstream).not.toHaveBeenCalled();

		const pending = nextSettledLog();
		upstream.mockResolvedValueOnce(sse([{ type: "response.completed", response: { id: "resp_1", output: [reply] } }]));
		send({ type: "response.append", input: [follow], prompt_cache_key: promptCacheKey });
		expect((await events.next()).type).toBe("response.completed");
		const log = await pending;
		expect(log).toMatchObject({
			call_type: "acompletion",
			messages: [first, follow],
			metadata: { session_group_key: "s:" + thread },
			proxy_server_request: { url: "/backend-api/codex/responses", body: { input: [first, follow], instructions: "keep context" } },
		});
		expect(harness.calls[0]?.client_metadata).toBeUndefined();
		expect(harness.calls[0]?.instructions).toBeUndefined();

		send({ ...create, previous_response_id: "resp_1", client_metadata: { thread_id: headerSession } });
		expect(await events.next()).toMatchObject({ type: "error", status: 409 });
		harness.userId = "different-user";
		send({ type: "response.append", input: [follow] });
		expect(await events.next()).toMatchObject({ type: "error", status: 409 });
		expect(harness.calls).toHaveLength(1);
		harness.userId = "user-1";
		const failed = nextSettledLog();
		upstream.mockResolvedValueOnce(
			sse([
				{ type: "response.output_text.delta", delta: "partial" },
				{ type: "response.failed", response: { error: { message: "failed" } } },
			]),
		);
		send({ ...create, previous_response_id: "resp_1" });
		expect((await events.next()).type).toBe("response.output_text.delta");
		const frame = await events.next();
		expect(frame.type).toBe("error");
		const failedLog = await failed;
		expect(failedLog).toMatchObject({
			status: "failure",
			response: { output: [{ type: "message", content: [{ text: "partial" }] }] },
			proxy_server_request: { downstream_error: frame },
			messages: [first, follow, reply, first],
			metadata: { session_group_key: "s:" + thread },
		});

		const path = (row: SpendLog) =>
			buildSessionPath({
				...row,
				groupKey: row.metadata?.session_group_key,
				messages: row.messages,
				proxy_server_request: row.proxy_server_request,
			});
		const firstPath = path(log);
		expect(firstPath?.prefixes).toHaveLength(3);
		expect(path(failedLog)?.prefixes.slice(0, 3)).toEqual(firstPath?.prefixes);
		const fresh = nextSettledLog();
		upstream.mockResolvedValueOnce(sse([{ type: "response.completed", response: { id: "resp_2", output: [] } }]));
		send({ ...create, prompt_cache_key: promptCacheKey });
		expect((await events.next()).type).toBe("response.completed");
		const freshLog = await fresh;
		expect(freshLog).toMatchObject({ status: "success", messages: [first], metadata: { session_group_key: "s:" + headerSession } });
		expect(path(freshLog)?.system).toBeUndefined();
	} finally {
		socket.close();
		await harness.close();
	}
});

it("每轮重新鉴权，撤销密钥后不再发起上游请求", async () => {
	const harness = await buildHarness();
	const socket = await open(harness.url);
	const messages = new MessageQueue(socket);
	try {
		jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			sse([{ type: "response.completed", response: { id: "resp_1", status: "completed", output: [] } }]),
		);
		socket.send(JSON.stringify({ type: "response.create", model: "client-model", input: [] }));
		expect((await messages.next())["type"]).toBe("response.completed");
		harness.allow = false;
		socket.send(JSON.stringify({ type: "response.create", model: "client-model", input: [] }));
		const error = await messages.next();
		expect(error["type"]).toBe("error");
		expect(error["status"]).toBe(401);
		expect(harness.calls).toHaveLength(1);
	} finally {
		socket.close();
		await harness.close();
	}
});

it("上游 429 时保留上游原文作为冷却原因，并落一条失败日志", async () => {
	const harness = await buildHarness({} as DrizzleDb);
	const socket = await open(harness.url);
	const messages = new MessageQueue(socket);
	try {
		jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			new Response(JSON.stringify({ error: { message: "model quota exhausted", type: "rate_limit" } }), {
				status: 429,
				headers: { "content-type": "application/json" },
			}),
		);
		const settled = nextSettledLog();
		socket.send(JSON.stringify({ type: "response.create", model: "client-model", input: [] }));
		const error = await messages.next();
		expect(error["type"]).toBe("error");
		expect(error["status"]).toBe(429);

		// 修复前：失败轮次不写 SpendLog，Dashboard 完全看不到这个入口的上游错误
		const log = await settled;
		expect(log.status).toBe("failure");
		const information = log.metadata?.["error_information"] as Record<string, unknown> | undefined;
		expect(String(information?.["error_message"])).toContain("model quota exhausted");

		// 修复前：冷却原因只有合成的「Responses 上游返回 429」，丢失上游正文与真实状态码
		expect(harness.failures).toHaveLength(1);
		const failure = harness.failures[0];
		expect(failure?.error.message).toContain("model quota exhausted");
		expect((failure?.error as (Error & { status_code?: number }) | undefined)?.status_code).toBe(429);
	} finally {
		socket.close();
		await harness.close();
	}
});

it("完成帧后、记账返回前到达的 append 也能按原会话顺序落账", async () => {
	jest.replaceProperty(process, "env", { ...process.env, STORE_PROMPTS_IN_SPEND_LOGS: "true" });
	const harness = await buildHarness({} as DrizzleDb);
	const socket = await open(harness.url);
	const events = new MessageQueue(socket);
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const logs: SpendLog[] = [];
	const thread = "3224a532-5b3f-4b90-a9e6-7bdebde51f46";
	const first = { role: "user", content: "first" };
	const follow = { role: "user", content: "next" };
	try {
		const recorded = new Promise<void>((done) => {
			jest.spyOn(settlement, "queueSpendLog").mockImplementation(async (_db, entry) => {
				logs.push(entry);
				if (logs.length === 1) await gate;
				else done();
			});
		});
		const complete = (id: string) => sse([{ type: "response.completed", response: { id, output: [] } }]);
		jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(complete("resp_one")).mockResolvedValueOnce(complete("resp_two"));
		socket.send(
			JSON.stringify({ type: "response.create", model: "client-model", input: [first], client_metadata: { thread_id: thread } }),
		);
		expect((await events.next()).type).toBe("response.completed");
		socket.send(JSON.stringify({ type: "response.append", previous_response_id: "resp_one", input: [follow] }));
		// pong 证明服务端已收到前面的 append，不依赖数据库或网络延迟。
		await new Promise<void>((done) => {
			socket.once("pong", () => done());
			socket.ping();
		});
		expect(harness.calls).toHaveLength(1);
		release();
		expect((await events.next()).type).toBe("response.completed");
		await recorded;
		expect(logs).toHaveLength(2);
		expect(logs[1]).toMatchObject({ messages: [first, follow], metadata: { session_group_key: "s:" + thread } });
	} finally {
		release();
		socket.close();
		await harness.close();
	}
});

it("生成中收到 interrupt 即时停止并按当前线程记一次中断", async () => {
	const harness = await buildHarness({} as DrizzleDb);
	const socket = await open(harness.url);
	const events = new MessageQueue(socket);
	const thread = "3224a532-5b3f-4b90-a9e6-7bdebde51f46";
	try {
		const pending = nextSettledLog();
		jest.spyOn(globalThis, "fetch").mockImplementationOnce(async (_url, options) => {
			const stream = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(Buffer.from('data: {"type":"response.created","response":{"id":"resp_busy"}}\n\n'));
					options?.signal?.addEventListener("abort", () => controller.error(new DOMException("Client aborted", "AbortError")), {
						once: true,
					});
				},
			});
			return new Response(stream, { headers: { "content-type": "text/event-stream" } });
		});
		socket.send(
			JSON.stringify({
				type: "response.create",
				model: "client-model",
				input: [{ role: "user", content: "start" }],
				client_metadata: { thread_id: thread },
			}),
		);
		expect((await events.next()).type).toBe("response.created");
		socket.send(JSON.stringify({ type: "response.interrupt", response_id: "resp_busy" }));
		expect(await events.next()).toMatchObject({ type: "response.incomplete", response: { id: "resp_busy" } });
		expect(await pending).toMatchObject({
			status: "aborted",
			metadata: { session_group_key: "s:" + thread, termination_reason: "client_interrupted" },
		});
		expect(settlement.queueSpendLog).toHaveBeenCalledTimes(1);
	} finally {
		socket.close();
		await harness.close();
	}
});

it("停服先释放空闲连接，正在结算的轮次完成后才释放数据库", async () => {
	const harness = await buildHarness({} as DrizzleDb);
	const idle = await open(harness.url);
	const socket = await open(harness.url);
	const idleClosed = new Promise<void>((resolve) => idle.once("close", () => resolve()));
	const finished = new Promise<void>((resolve) => socket.once("close", () => resolve()));
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	try {
		const writing = new Promise<void>((resolve) => {
			jest.spyOn(settlement, "queueSpendLog").mockImplementationOnce(async () => {
				resolve();
				await gate;
			});
		});
		jest.spyOn(globalThis, "fetch").mockResolvedValueOnce(
			sse([{ type: "response.completed", response: { id: "resp_drain", output: [] } }]),
		);
		socket.send(JSON.stringify({ type: "response.create", model: "client-model", input: [] }));
		await writing;
		let stopped = false;
		const closing = harness.drain().then(() => {
			stopped = true;
		});
		await idleClosed;
		expect(stopped).toBe(false);
		expect(socket.readyState).toBe(WebSocket.OPEN);
		release();
		await Promise.all([finished, closing]);
		expect(stopped).toBe(true);
	} finally {
		release();
		idle.terminate();
		socket.terminate();
		await harness.close();
	}
});
