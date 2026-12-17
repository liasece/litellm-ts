/**
 * OpenKodo 适配器的离线测试。
 *
 * 覆盖协议路由、`openkodo/` 前缀、三条上游请求构造、额度窗口映射与 429 额度错误码
 * 分类；全部使用桩 fetch，不依赖真实账号。
 */

import {
	getUpstreamModelInfoService,
	registerUpstreamModelInfoService,
	resetUpstreamModelInfoService,
} from "../../../types/upstreamModelInfo";
import type { SubscriptionAccountStore } from "../accountStore";
import type {
	SubscriptionAccount,
	SubscriptionInboundProtocol,
	SubscriptionOperation,
	SubscriptionRequestContext,
	SubscriptionSource,
	SubscriptionUpstreamContext,
	SubscriptionWireProtocol,
} from "../types";
import type { UpstreamModelMetaRecord } from "../upstream/types";
import { createOpenKodoProvider, OPENKODO_SOURCE } from "./openkodo";

/** 一次被记录的请求。 */
interface RecordedCall {
	/** 请求地址。 */
	readonly url: string;
	/** 请求方法。 */
	readonly method: string;
	/** 请求头。 */
	readonly headers: Record<string, string>;
	/** 请求体。 */
	readonly body: unknown;
}

/** 桩响应。 */
interface StubResponse {
	/** HTTP 状态；缺省 200。 */
	readonly status?: number;
	/** 响应体；字符串原样返回，其余 JSON 序列化。 */
	readonly body?: unknown;
}

/** 按调用顺序返回桩响应的 fetch。 */
function stubFetch(responses: readonly StubResponse[]): { calls: RecordedCall[]; fetchImpl: typeof fetch } {
	const calls: RecordedCall[] = [];
	const fetchImpl = (async (input: unknown, init?: RequestInit): Promise<Response> => {
		const response = responses[calls.length];
		calls.push({
			url: String(input),
			method: init?.method ?? "GET",
			headers: { ...((init?.headers ?? {}) as Record<string, string>) },
			body: init?.body,
		});
		if (!response) {
			throw new TypeError(`unexpected request ${calls.length}`);
		}
		const status = response.status ?? 200;
		return {
			ok: status >= 200 && status < 300,
			status: status,
			text: async (): Promise<string> => (typeof response.body === "string" ? response.body : JSON.stringify(response.body ?? {})),
		} as unknown as Response;
	}) as unknown as typeof fetch;
	return { calls: calls, fetchImpl: fetchImpl };
}

/** 构造一个 OpenKodo 账号。 */
function fakeAccount(overrides: Partial<SubscriptionAccount> = {}): SubscriptionAccount {
	return {
		id: "acct-1",
		source: "openkodo",
		key: "openkodo-key.json",
		disabled: false,
		weight: 1,
		raw: { api_key: "ok_live_test" },
		...overrides,
	};
}

/** 内存账号仓库。 */
function fakeStore(accounts: readonly SubscriptionAccount[]): SubscriptionAccountStore {
	return {
		list: async (source?: SubscriptionSource): Promise<SubscriptionAccount[]> =>
			accounts.filter((account) => source === undefined || account.source === source),
		findByKey: async (key: string): Promise<SubscriptionAccount | undefined> => accounts.find((account) => account.key === key),
	} as unknown as SubscriptionAccountStore;
}

/** 请求上下文参数。 */
interface RequestOptions {
	/** 端点操作。 */
	readonly operation?: SubscriptionOperation;
	/** 请求模型。 */
	readonly model?: string;
	/** 入口协议。 */
	readonly inbound?: SubscriptionInboundProtocol;
	/** 请求体。 */
	readonly body?: Record<string, unknown>;
	/** 请求头。 */
	readonly headers?: Record<string, string>;
	/** 是否流式。 */
	readonly stream?: boolean;
	/** 会话键。 */
	readonly sessionKey?: string;
}

/** 构造请求上下文。 */
function requestContext(options: RequestOptions = {}): SubscriptionRequestContext {
	const body = options.body ?? { model: "glm-5.3", messages: [{ role: "user", content: "hi" }] };
	return {
		source: "openkodo",
		operation: options.operation ?? "chat",
		model: options.model ?? "glm-5.3",
		inbound: options.inbound ?? "chat",
		body: body,
		headers: options.headers ?? {},
		stream: options.stream ?? false,
		sessionKey: options.sessionKey ?? "",
	};
}

/** 上游请求上下文参数。 */
interface UpstreamOptions extends RequestOptions {
	/** 上游协议；缺省 chat。 */
	readonly upstream?: SubscriptionWireProtocol;
	/** 上游请求体；缺省与请求体同一对象。 */
	readonly upstreamBody?: Record<string, unknown>;
	/** 凭据。 */
	readonly credential?: string;
}

/** 构造上游请求上下文。 */
function upstreamContext(options: UpstreamOptions = {}): SubscriptionUpstreamContext {
	const base = requestContext(options);
	return {
		...base,
		upstream: options.upstream ?? "chat",
		upstreamBody: options.upstreamBody ?? base.body,
		account: fakeAccount(),
		credential: options.credential ?? "ok_live_test",
	};
}

/** 断言对象。 */
function record(value: unknown): Record<string, unknown> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("预期为 JSON 对象");
	}
	return value as Record<string, unknown>;
}

afterEach(() => {
	resetUpstreamModelInfoService();
});

describe("OpenKodo 路由与支持范围", () => {
	const adapter = createOpenKodoProvider({ accounts: fakeStore([fakeAccount()]) });

	it.each([
		["claude-haiku-5-5", "messages"],
		["gpt-6-luna", "responses"],
		["deepseek-v4.1-flash-1017", "responses"],
		["glm-5.3", "chat"],
		["MiniMax-M4", "chat"],
		["mystery-1", "chat"],
	] as const)("%s 没有目录元信息时走 %s", (model, protocol) => {
		expect(adapter.route(requestContext({ model: model })).base).toBe(protocol);
	});

	it("支持三条对话操作，不接受其他操作或空模型", () => {
		for (const operation of ["chat", "messages", "responses"] as const) {
			expect(adapter.supports(operation, "glm-5.3")).toBe(true);
		}
		expect(adapter.supports("count_tokens", "glm-5.3")).toBe(false);
		expect(adapter.supports("images.generations", "glm-5.3")).toBe(false);
		expect(adapter.supports("chat", "   ")).toBe(false);
	});

	it("去掉 openkodo/ 前缀后再路由", () => {
		const context = requestContext({ model: "openkodo/claude-haiku-5-5" });
		expect(adapter.supports("chat", context.model)).toBe(true);
		expect(adapter.resolveModel?.(context.model)).toBe("claude-haiku-5-5");
		expect(adapter.route(context).base).toBe("messages");
	});

	it("目录元信息里的协议优先于模型名前缀", () => {
		const record_: UpstreamModelMetaRecord = {
			source: OPENKODO_SOURCE,
			modelId: "glm-5.3",
			status: "ok",
			metadata: { protocol: "messages" },
			fetchedAt: new Date(0),
			expiresAt: new Date(0),
		};
		registerUpstreamModelInfoService({
			get: () => record_,
			metadata: () => record_.metadata,
			record: (source, modelId) => (source === OPENKODO_SOURCE && modelId === "glm-5.3" ? record_ : undefined),
			models: () => [],
		});
		expect(adapter.route(requestContext({ model: "glm-5.3" })).base).toBe("messages");
		expect(getUpstreamModelInfoService()).toBeDefined();
	});
});

describe("OpenKodo 上游请求构造", () => {
	const adapter = createOpenKodoProvider({ accounts: fakeStore([fakeAccount()]) });

	it("Chat 路由使用 /v1/chat/completions、Bearer，并修复 developer 角色", async () => {
		const context = upstreamContext({
			operation: "chat",
			model: "openkodo/glm-5.3",
			body: {
				model: "openkodo/glm-5.3",
				messages: [
					{ role: "developer", content: "sys" },
					{ role: "user", content: "hi" },
				],
				temperature: 0.2,
			},
		});
		const plan = await adapter.build(context);
		expect(plan.url).toBe("https://api.openkodo.ai/v1/chat/completions");
		expect(plan.protocol).toBe("chat");
		expect(plan.headers["Authorization"]).toBe("Bearer ok_live_test");
		expect(plan.headers["Content-Type"]).toBe("application/json");
		expect(record(plan.body)["model"]).toBe("glm-5.3");
		const messages = record(plan.body)["messages"] as Record<string, unknown>[];
		expect(messages[0]?.["role"]).toBe("system");
		expect(messages[1]?.["role"]).toBe("user");
	});

	it("Messages 路由使用 /v1/messages、Anthropic 版本头，并补齐 max_tokens", async () => {
		const context = upstreamContext({
			operation: "messages",
			inbound: "messages",
			model: "claude-haiku-5-5",
			upstream: "messages",
			body: { model: "claude-haiku-5-5", messages: [{ role: "user", content: "hi" }] },
		});
		const plan = await adapter.build(context);
		expect(plan.url).toBe("https://api.openkodo.ai/v1/messages");
		expect(plan.protocol).toBe("messages");
		expect(plan.headers["anthropic-version"]).toBe("2023-06-01");
		expect(plan.headers["Authorization"]).toBe("Bearer ok_live_test");
		expect(record(plan.body)["max_tokens"]).toBe(4096);
	});

	it("Responses 路由使用 /v1/responses 并改写模型名", async () => {
		const context = upstreamContext({
			operation: "responses",
			inbound: "responses",
			model: "gpt-6-luna",
			upstream: "responses",
			body: { model: "gpt-6-luna", input: "hi" },
		});
		const plan = await adapter.build(context);
		expect(plan.url).toBe("https://api.openkodo.ai/v1/responses");
		expect(plan.protocol).toBe("responses");
		expect(record(plan.body)["model"]).toBe("gpt-6-luna");
	});

	it("流式请求带 SSE Accept，并归一化超长工具名", async () => {
		const context = upstreamContext({
			stream: true,
			operation: "chat",
			model: "glm-5.3",
			body: {
				model: "glm-5.3",
				messages: [{ role: "user", content: "hi" }],
				tools: [{ type: "function", function: { name: "mcp." + "x".repeat(80), parameters: {} } }],
			},
		});
		const plan = await adapter.build(context);
		expect(plan.headers["Accept"]).toBe("text/event-stream");
		expect(plan.toolNames?.size).toBe(1);
		const tools = record(plan.body)["tools"] as Record<string, unknown>[];
		expect(String(record(tools[0]?.["function"])["name"]).length).toBeLessThanOrEqual(64);
	});
});

describe("OpenKodo 额度与失败分类", () => {
	it("把 /api/plugin/usage 的三个窗口映射为可展示的额度快照", async () => {
		const { calls, fetchImpl } = stubFetch([
			{
				body: {
					plan: "Pro",
					email: "pro@example.com",
					plan_used_pct: 19.3,
					window_5h_used_pct: 94.4,
					window_7d_used_pct: 38.6,
					resets_5h_at: "2026-11-30T16:11:44Z",
					resets_7d_at: "2026-12-07T10:02:22Z",
					period_end: "2026-12-30T10:02:22Z",
				},
			},
		]);
		const adapter = createOpenKodoProvider({ accounts: fakeStore([fakeAccount()]), fetch: fetchImpl });
		const snapshot = await adapter.quota(fakeAccount());

		expect(calls[0]?.url).toBe("https://api.openkodo.ai/api/plugin/usage");
		expect(calls[0]?.headers["Authorization"]).toBe("Bearer ok_live_test");
		expect(snapshot.plan).toBe("Pro");
		expect(snapshot.email).toBe("pro@example.com");
		expect(snapshot.windows?.map((window) => window.name)).toEqual(["5 小时", "周", "月"]);
		expect(snapshot.windows?.[0]?.remainingFraction).toBeCloseTo(0.056, 5);
		expect(snapshot.windows?.[0]?.resetTime).toBe("2026-11-30T16:11:44.000Z");
		expect(snapshot.windows?.[1]?.remainingFraction).toBeCloseTo(0.614, 5);
		expect(snapshot.windows?.[2]?.remainingFraction).toBeCloseTo(0.807, 5);
	});

	it("旧服务端缺百分比时按金额推算，旧块起点也能推出重置时间", async () => {
		const { fetchImpl } = stubFetch([
			{
				body: {
					plan: "Go",
					credits_included_micros: 100_000_000,
					credits_remaining_micros: 87_500_000,
					credits_per_5h_micros: 25_000_000,
					cost_5h_micros: 12_500_000,
					credits_per_week_micros: 50_000_000,
					cost_7d_micros: 20_000_000,
					oldest_5h: "2026-11-18T15:00:00Z",
				},
			},
		]);
		const adapter = createOpenKodoProvider({ accounts: fakeStore([fakeAccount()]), fetch: fetchImpl });
		const snapshot = await adapter.quota(fakeAccount());
		expect(snapshot.windows?.[0]?.remainingFraction).toBeCloseTo(0.5, 5);
		expect(snapshot.windows?.[0]?.resetTime).toBe("2026-11-18T20:00:00.000Z");
		expect(snapshot.windows?.[1]?.remainingFraction).toBeCloseTo(0.6, 5);
		expect(snapshot.windows?.[2]?.remainingFraction).toBeCloseTo(0.875, 5);
	});

	it("429 的窗口额度错误码按 quota 处理，普通限流不误判", () => {
		const adapter = createOpenKodoProvider({ accounts: fakeStore([fakeAccount()]) });
		expect(adapter.classifyFailure?.(429, { error: { code: "five_hour_credit_limit", message: "limit reached" } })).toBe("quota");
		expect(adapter.classifyFailure?.(429, { error: { code: "weekly_credit_limit" } })).toBe("quota");
		expect(adapter.classifyFailure?.(429, { error: { type: "rate_limit_error", message: "slow down" } })).toBeUndefined();
		expect(adapter.classifyFailure?.(401, { error: { code: "five_hour_credit_limit" } })).toBeUndefined();
	});
});
