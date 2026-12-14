/**
 * DevEco Code 适配器的离线测试。
 *
 * 覆盖模型目录白名单、流式/非流式端点、华为会话头、思考开关、HTTP 200
 * 错误体、额度查询与响应结束后的 exitSessionQueue。
 */

import { ApiError } from "../../../core/api/ApiError";
import type { SubscriptionAccountStore } from "../accountStore";
import type {
	SubscriptionAccount,
	SubscriptionInboundProtocol,
	SubscriptionOperation,
	SubscriptionRequestContext,
	SubscriptionUpstreamContext,
	SubscriptionWireProtocol,
} from "../types";
import { createDevecoProvider, DEVECO_SOURCE } from "./deveco";

/** 目录响应。 */
const MODEL_CONFIG = {
	code: 200,
	body: {
		inner_models: [
			{
				group_name: "DeepSeek",
				model_configs: [
					{
						model_id: "DeepSeek-V4.1-Flash-1017",
						thinking_mode: "on",
						tool_call_mode: "tool_calls",
						reasoning_effort: '{"level":["low","high"],"default":"high"}',
						context_window: 131072,
						output: 16384,
					},
				],
			},
			{
				group_name: "GLM",
				model_configs: [{ model_id: "GLM-5.3", thinking_mode: "off", tool_call_mode: "tool_calls" }],
			},
		],
	},
};

/** 一次被记录的请求。 */
interface Call {
	readonly url: string;
	readonly method: string;
	readonly headers: Record<string, string>;
	readonly body: unknown;
}

/** 桩响应。 */
interface StubResponse {
	readonly status?: number;
	readonly body?: unknown;
}

/** 按顺序返回响应的 fetch。 */
function stubFetch(responses: readonly StubResponse[]): { calls: Call[]; fetchImpl: typeof fetch } {
	const calls: Call[] = [];
	const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
		const response = responses[calls.length];
		calls.push({
			url: String(input),
			method: init?.method ?? "GET",
			headers: { ...(init?.headers as Record<string, string>) },
			body: init?.body,
		});
		if (!response) {
			throw new Error(`意外的请求 ${calls.length}`);
		}
		const status = response.status ?? 200;
		return new Response(typeof response.body === "string" ? response.body : JSON.stringify(response.body ?? {}), {
			status: status,
			headers: { "content-type": "application/json" },
		});
	}) as unknown as typeof fetch;
	return { calls: calls, fetchImpl: fetchImpl };
}

/** 构造账号。 */
function fakeAccount(): SubscriptionAccount {
	return {
		id: "acct-deveco",
		source: "deveco",
		key: "deveco.json",
		disabled: false,
		weight: 1,
		raw: { type: "deveco", access_token: "access-1" },
	};
}

/** 内存账号仓库。 */
function fakeStore(accounts: readonly SubscriptionAccount[]): SubscriptionAccountStore {
	return {
		list: async () => [...accounts],
		readRaw: async () => ({ ...accounts[0]!.raw }),
	} as unknown as SubscriptionAccountStore;
}

/** 入口请求上下文。 */
function requestContext(
	options: {
		readonly operation?: SubscriptionOperation;
		readonly model?: string;
		readonly inbound?: SubscriptionInboundProtocol;
		readonly body?: Record<string, unknown>;
		readonly stream?: boolean;
	} = {},
): SubscriptionRequestContext {
	const body = options.body ?? {
		model: "DeepSeek-V4.1-Flash-1017",
		messages: [{ role: "user", content: "你好" }],
		stream: options.stream ?? false,
	};
	return {
		source: DEVECO_SOURCE,
		operation: options.operation ?? "chat",
		model: options.model ?? "DeepSeek-V4.1-Flash-1017",
		inbound: options.inbound ?? "chat",
		body: body,
		headers: {},
		stream: options.stream ?? false,
		sessionKey: "x-session-id:conversation-1",
	};
}

/** 上游请求上下文。 */
function upstreamContext(
	options: {
		readonly model?: string;
		readonly stream?: boolean;
		readonly body?: Record<string, unknown>;
	} = {},
): SubscriptionUpstreamContext {
	const base = requestContext(options);
	return {
		...base,
		upstream: "chat" as SubscriptionWireProtocol,
		upstreamBody: options.body ?? base.body,
		account: fakeAccount(),
		credential: "access-1",
	};
}

/** 断言对象。 */
function record(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("预期为对象");
	}
	return value as Record<string, unknown>;
}

describe("DevecoProvider.build", () => {
	it("supports 只按操作与模型形状判断，账号级目录交给 build", async () => {
		const stub = stubFetch([{ body: MODEL_CONFIG }]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		expect(provider.supports("chat", "Some-New-Model")).toBe(true);
		await provider.catalog();
		expect(provider.supports("chat", "DeepSeek-V4.1-Flash-1017")).toBe(true);
		expect(provider.supports("chat", "Some-New-Model")).toBe(true);
	});

	it("流式请求使用 SSE 路径并带齐华为会话头", async () => {
		const stub = stubFetch([{ body: MODEL_CONFIG }, { body: {} }]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		const plan = await provider.build(upstreamContext({ stream: true }));
		expect(plan.url).toBe("https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/chat/completions");
		expect(plan.stream).toBe(true);
		expect(plan.headers).toMatchObject({
			Accept: "text/event-stream",
			lang: "en",
			"x-deveco-client": "deveco-code@0.3.1-stable",
			"User-Agent": "deveco/0.3.1-stable",
			"X-DevEco-Improvement-Enabled": "false",
			Authorization: "Bearer access-1",
		});
		const sessionId = plan.headers["Session-Id"];
		expect(sessionId).toMatch(/^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
		expect(plan.headers["x-deveco-session"]).toBe(sessionId);
		expect(plan.headers["x-deveco-task"]).toMatch(/^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/);
		expect(plan.headers["Chat-Id"]).toMatch(/^[0-9a-f]{32}$/);
		const body = record(plan.body);
		expect(body).toMatchObject({
			model: "DeepSeek-V4.1-Flash-1017",
			stream: true,
			thinking: { type: "enabled" },
			reasoning_effort: "high",
			max_tokens: 8192,
		});
		expect(body["stream_options"]).toBeUndefined();
		await plan.onResponseSettled?.();
		expect(stub.calls[1]?.url).toContain("/sse/codeGenie/exitSessionQueue?modelId=DeepSeek-V4.1-Flash-1017");
		expect(stub.calls[1]?.headers["Session-Id"]).toBe(sessionId);
	});

	it("非流式请求使用 no-stream 路径并移除思考字段", async () => {
		const stub = stubFetch([{ body: MODEL_CONFIG }]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		const plan = await provider.build(
			upstreamContext({
				model: "GLM-5.3",
				body: {
					model: "GLM-5.3",
					messages: [{ role: "user", content: "hi" }],
					stream: false,
					thinking: { type: "enabled" },
					reasoning_effort: "high",
					stream_options: { include_usage: true },
				},
			}),
		);
		expect(plan.url).toBe("https://cn.devecostudio.huawei.com/sse/codeGenie/maas/v2/no-stream/chat/completions");
		expect(plan.headers["Accept"]).toBe("application/json");
		const body = record(plan.body);
		expect(body["thinking"]).toBeUndefined();
		expect(body["reasoning_effort"]).toBeUndefined();
		expect(body["stream_options"]).toBeUndefined();
		expect(body["stream"]).toBe(false);
	});

	it("把目录里的权威大小写写进请求体，并强制开启思考", async () => {
		const stub = stubFetch([{ body: MODEL_CONFIG }]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		const plan = await provider.build(
			upstreamContext({
				model: "deveco/deepseek-v4.1-flash-1017",
				body: {
					model: "deveco/deepseek-v4.1-flash-1017",
					messages: [{ role: "user", content: "hi" }],
					stream: false,
					thinking: { type: "disabled" },
				},
			}),
		);
		const body = record(plan.body);
		expect(body["model"]).toBe("DeepSeek-V4.1-Flash-1017");
		expect(body["thinking"]).toEqual({ type: "enabled" });
	});

	it("拒绝账号目录里没有的模型，避免上游静默回落", async () => {
		const stub = stubFetch([{ body: MODEL_CONFIG }]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		await expect(provider.build(upstreamContext({ model: "unknown-model" }))).rejects.toBeInstanceOf(ApiError);
	});

	it("同一会话的后续工具步骤复用 Session 与 Task", async () => {
		const stub = stubFetch([{ body: MODEL_CONFIG }, { body: MODEL_CONFIG }]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		const first = await provider.build(upstreamContext());
		const second = await provider.build(
			upstreamContext({
				body: {
					model: "DeepSeek-V4.1-Flash-1017",
					messages: [
						{ role: "user", content: "你好" },
						{ role: "tool", content: "result" },
					],
					stream: false,
				},
			}),
		);
		expect(second.headers["Session-Id"]).toBe(first.headers["Session-Id"]);
		expect(second.headers["x-deveco-task"]).toBe(first.headers["x-deveco-task"]);
	});
});

describe("DevecoProvider.route", () => {
	it("把 HTTP 200 的 errorCode 改写成真实状态", async () => {
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]) });
		const dialect = provider.route(requestContext());
		const validate = dialect.validateResponse;
		expect(validate).toBeDefined();
		const response = new Response(JSON.stringify({ errorCode: 4016, errorMsg: "登录失效" }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
		const result = await validate!(response, { errorCode: 4016, errorMsg: "登录失效" });
		expect(result?.status).toBe(401);
		expect(await result?.json()).toEqual({ errorCode: 4016, errorMsg: "登录失效" });
	});

	it("正常 200 响应保持原样", async () => {
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]) });
		const dialect = provider.route(requestContext());
		const result = await dialect.validateResponse!(
			new Response(JSON.stringify({ id: "ok" }), { status: 200, headers: { "content-type": "application/json" } }),
			{ id: "ok" },
		);
		expect(result).toBeUndefined();
	});

	it("SSE 错误帧抛出 ApiError", () => {
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]) });
		const dialect = provider.route(requestContext());
		expect(() => dialect.unwrapEvent!(requestContext(), { errorCode: 4016, message: "expired" })).toThrow(ApiError);
	});
});

describe("DevecoProvider catalog/quota", () => {
	it("catalog 使用账号目录，失败时回退内置模型", async () => {
		const stub = stubFetch([{ body: MODEL_CONFIG }]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		const models = await provider.catalog();
		expect(models.map((model) => model.id)).toEqual(["DeepSeek-V4.1-Flash-1017", "GLM-5.3"]);

		const failing = createDevecoProvider({
			accounts: fakeStore([fakeAccount()]),
			fetch: (async () => new Response("no", { status: 500 })) as unknown as typeof fetch,
		});
		expect((await failing.catalog()).map((model) => model.id)).toEqual(["DeepSeek-V4.1-Flash-1017", "GLM-5.3"]);
	});

	it("积分接口成功时展示可用积分", async () => {
		const stub = stubFetch([
			{
				body: {
					code: 200,
					data: { availableCredit: 80, totalUsedCredit: 20, totalGrantedCredit: 100 },
				},
			},
		]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		const snapshot = await provider.quota(fakeAccount());
		expect(snapshot.balances).toMatchObject({ availableCredit: 80, totalUsedCredit: 20 });
		expect(snapshot.windows?.[0]?.remainingFraction).toBeCloseTo(0.8);
		expect(stub.calls[0]?.url).toContain("/codeGenie/credit/query");
		expect(stub.calls[0]?.headers["lang"]).toBe("cn");
	});

	it("积分未开通时退回小时/周/月窗口", async () => {
		const stub = stubFetch([
			{ body: { code: 409 } },
			{
				body: {
					code: 200,
					data: {
						userHourly: {
							enabled: true,
							usage: { chat: { used: 25, total: 100 } },
							nextResetTime: "2026-12-14T01:00:00Z",
						},
						userWeekly: { enabled: false },
					},
				},
			},
		]);
		const provider = createDevecoProvider({ accounts: fakeStore([fakeAccount()]), fetch: stub.fetchImpl });
		const snapshot = await provider.quota(fakeAccount());
		expect(snapshot.windows).toHaveLength(1);
		expect(snapshot.windows?.[0]).toMatchObject({
			name: "Hourly",
			remainingFraction: 0.75,
			resetTime: "2026-12-14T01:00:00.000Z",
		});
		expect(stub.calls[1]?.url).toContain("/sse/codeGenie/queryUsageQuota");
	});
});
