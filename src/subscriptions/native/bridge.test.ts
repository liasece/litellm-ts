/**
 * 订阅执行桥的账号切换测试。
 *
 * 覆盖「什么时候该换账号」这一层判断：账号级失败（限流、鉴权、额度耗尽）换下一个账号
 * 通常就能成功，而请求体的 4xx 换账号也只是重复失败。CommandCode 对余额不足返回
 * 400 invalid_request_error，这种错误曾被当成普通请求错误，导致整个订阅直接判失败、
 * 掉到跨 Provider fallback，同 Provider 的其他账号一次都没试。
 */

import type { SubscriptionAccountStore } from "./accountStore";
import { SubscriptionBridge } from "./bridge";
import type { SubscriptionProviderLookup } from "./bridge";
import { QuotaAvailability } from "./quota/QuotaAvailability";
import { SubscriptionAccountScheduler } from "./scheduler";
import { registerUpstreamModelInfoService, resetUpstreamModelInfoService } from "../../types/upstreamModelInfo";
import {
	getRecordedUpstreamErrorEvents,
	getRecordedUpstreamExchange,
	recordUpstreamExchange,
	runWithUpstreamExchangeScope,
} from "../../router/UpstreamExchange";
import type { DeploymentSpendInfo } from "../../types/spendInfo";
import type { UpstreamModelInfoService } from "./upstream/service";
import { noteRequestAliasAllocation, runWithRequestRoutingContext } from "../../router/RequestRoutingContext";
import { runWithAppliedFeatures, snapshotAppliedFeatures } from "../../router/AppliedFeatures";
import { logger } from "../../core/utils/logger";
import { ApiError } from "../../core/api/ApiError";
import { RecoveryPendingError } from "../../core/api/ProviderErrorPriority";
import { runWithRecoveryAlternative, runRecoveryProbe } from "../../router/RecoveryRoute";
import { beginFallbackTiming, snapshotFallbackTiming } from "../../observability/FallbackTiming";
import { createRequestTrace, runWithRequestTrace } from "../../observability/RequestTrace";
import {
	recoveryProbeTimeoutMs,
	DEFAULT_RECOVERY_PROBATION_MS,
	RECOVERY_PROBE_MAX_OUTPUT_TOKENS,
	RECOVERY_PROBE_PROMPT,
} from "../../shared/RecoveryProbe";
import type { SubscriptionAccount, SubscriptionProviderAdapter, SubscriptionSource } from "./types";
import type { SubscriptionFailureKind } from "../../shared/SubscriptionFailure";
import { wireDialect } from "../../protocol/dialect";

/** 注册只提供 metadata() 的上游元信息服务；record() 不参与本文件的判定。 */
function stubUpstreamMeta(source: SubscriptionSource, modelId: string, metadata: Record<string, unknown>): void {
	const service = {
		metadata: (candidateSource: SubscriptionSource, candidateModel: string) =>
			candidateSource === source && candidateModel === modelId ? metadata : undefined,
	};
	registerUpstreamModelInfoService(service as unknown as UpstreamModelInfoService);
}

/** 一次被记录的上游调用。 */
interface RecordedCall {
	readonly url: string;
	readonly body: unknown;
}

/**
 * 判断一次上游调用是不是恢复探针：探针的提示词是它独有的。
 * @param body - 上游请求体
 */
function isRecoveryProbeBody(body: unknown): boolean {
	if (body === null || typeof body !== "object") {
		return false;
	}
	const record = body as Record<string, unknown>;
	const messages = record["messages"];
	if (Array.isArray(messages) && messages.length === 1) {
		const first = messages[0] as Record<string, unknown> | undefined;
		return first?.["content"] === RECOVERY_PROBE_PROMPT;
	}
	const input = record["input"];
	if (Array.isArray(input) && input.length === 1) {
		const first = input[0] as Record<string, unknown> | undefined;
		return first?.["content"] === RECOVERY_PROBE_PROMPT;
	}
	return false;
}

/**
 * 构造一个带 JSON 正文的响应。
 * @param spec - 状态码与响应体
 */
function jsonResponse(spec: { status: number; body: unknown }): Response {
	return new Response(JSON.stringify(spec.body), {
		status: spec.status,
		headers: { "content-type": "application/json" },
	});
}

/**
 * 按「真实请求 / 恢复探针」分流的上游桩：探针识别靠提示词，两者可以有不同响应序列。
 * @param options - 真实响应、探针响应序列与可选的探针闸门（用来观察并发）
 */
function stubSplitFetch(options: {
	readonly real: { status: number; body: unknown };
	readonly probe: readonly { status: number; body: unknown }[];
	readonly probeGate?: Promise<void>;
}): { realCalls: RecordedCall[]; probeCalls: RecordedCall[]; restore: () => void } {
	const realCalls: RecordedCall[] = [];
	const probeCalls: RecordedCall[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
		const body = typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
		const call: RecordedCall = { url: String(input), body: body };
		if (isRecoveryProbeBody(body)) {
			const index = Math.min(probeCalls.length, options.probe.length - 1);
			probeCalls.push(call);
			if (options.probeGate !== undefined) {
				await options.probeGate;
			}
			return jsonResponse(options.probe[index]!);
		}
		realCalls.push(call);
		return jsonResponse(options.real);
	}) as unknown as typeof fetch;
	return {
		realCalls: realCalls,
		probeCalls: probeCalls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

/**
 * 用固定响应序列构造 fetch，并记录每次调用。
 * @param responses - 依次返回的状态码与响应体；用尽后重复最后一项
 */
function stubFetch(responses: readonly { status: number; body: unknown }[]): {
	calls: RecordedCall[];
	restore: () => void;
} {
	const calls: RecordedCall[] = [];
	const original = globalThis.fetch;
	globalThis.fetch = (async (input: unknown, init?: RequestInit): Promise<Response> => {
		const index = Math.min(calls.length, responses.length - 1);
		const current = responses[index]!;
		calls.push({
			url: String(input),
			body: typeof init?.body === "string" ? JSON.parse(init.body) : init?.body,
		});
		return new Response(JSON.stringify(current.body), {
			status: current.status,
			headers: { "content-type": "application/json" },
		});
	}) as unknown as typeof fetch;
	return {
		calls: calls,
		restore: () => {
			globalThis.fetch = original;
		},
	};
}

/**
 * 构造一个账号。
 * @param key - auth 文件名
 * @param weight - 调度权重
 */
function account(key: string, weight = 1): SubscriptionAccount {
	return {
		id: `id-${key}`,
		source: "commandcode" as SubscriptionSource,
		key: key,

		disabled: false,
		weight: weight,
		priority: 0,
		raw: {},
	};
}

/**
 * 构造只满足桥接层需要的账号仓库与适配器。
 * @param accounts - 参与调度的账号
 */
function harness(
	accounts: readonly SubscriptionAccount[],
	options: {
		quota?: QuotaAvailability;
		onStateChange?: (source: SubscriptionSource, accountId: string) => void;
		/** 指定后，恢复探针的 build 抛错，用来验证构造失败不会惩罚账号。 */
		probeBuildError?: Error;
		/** 账号仓库的写入记录；缺省时写入被忽略。 */
		patched?: Record<string, unknown>[];
		/** 适配器的停用判定；缺省表示该 Provider 不做停用识别。 */
		suspendedReason?: (status: number, body: unknown) => string | undefined;
		/** 适配器对上游错误的语义分类；缺省只用桥接层的通用分类。 */
		classifyFailure?: (status: number, body: unknown) => SubscriptionFailureKind | undefined;
		/** 凭据刷新回调；用来观察失败是否被误判成凭据问题。 */
		refresh?: () => Promise<void>;
		/** 覆盖 build 的返回，用来构造 gzip 这类特殊计划。 */
		planOverride?: (context: import("./types").SubscriptionUpstreamContext) => import("./types").SubscriptionUpstreamPlan;
		/** 覆盖适配器的路由，用来构造非对话操作的用例（图片、视频、语音）。 */
		route?: (context: import("./types").SubscriptionRequestContext) => ReturnType<typeof wireDialect>;
	} = {},
): {
	bridge: SubscriptionBridge;
	scheduler: SubscriptionAccountScheduler;
} {
	const store = {
		list: async () => accounts,
		findByKey: async (key: string) => accounts.find((item) => item.key === key),
		patchRaw: async (key: string, patch: Record<string, unknown>) => {
			options.patched?.push({ key: key, ...patch });
		},
	} as unknown as SubscriptionAccountStore;
	const adapter: SubscriptionProviderAdapter = {
		source: "commandcode",
		displayName: "CommandCode",
		auth: {
			source: "commandcode",
			ensureCredential: async () => "test-key",
			refresh: options.refresh ?? (async () => undefined),
		},
		supports: () => true,
		route: (context) => options.route?.(context) ?? wireDialect("fake.chat", "chat"),
		build: async (context) => {
			if (options.probeBuildError !== undefined && isRecoveryProbeBody(context.upstreamBody)) {
				throw options.probeBuildError;
			}
			if (options.planOverride !== undefined) {
				return options.planOverride(context);
			}
			return {
				url: "https://upstream.test/provider/v1/responses",
				method: "POST",
				headers: { "content-type": "application/json" },
				body: context.upstreamBody,
				stream: false,
				protocol: "chat",
				model: context.model,
			};
		},
		catalog: async () => [],
		// 额度查询不参与账号切换判定，这里只需满足适配器契约。
		quota: async () => ({ fetchedAt: new Date().toISOString(), windows: [], balances: {} }),
		...(options.suspendedReason === undefined ? {} : { suspendedReason: options.suspendedReason }),
		...(options.classifyFailure === undefined ? {} : { classifyFailure: options.classifyFailure }),
	};
	const providers: SubscriptionProviderLookup = {
		get: () => adapter,
		list: () => [adapter],
	};
	const scheduler = new SubscriptionAccountScheduler({
		blocking: options.quota === undefined ? undefined : (source, now) => options.quota!.blocked(source, now),
	});
	return {
		bridge: new SubscriptionBridge({
			accounts: store,
			scheduler: scheduler,
			providers: providers,
			...(options.quota === undefined ? {} : { quota: options.quota }),
			...(options.onStateChange === undefined ? {} : { onStateChange: options.onStateChange }),
		}),
		scheduler: scheduler,
	};
}

/** 一次 responses 桥接请求。 */
const REQUEST = {
	url: "litellm-subscription://commandcode/chat",
	method: "POST" as const,
	headers: {},
	body: { model: "deepseek/deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] },
	model: "deepseek/deepseek-v4.1-flash",
	stream: false,
};

/** 一次图片生成桥接请求；重试判定按操作区分，媒体操作用它验证。 */
const IMAGE_REQUEST = {
	url: "litellm-subscription://commandcode/images/generations",
	method: "POST" as const,
	headers: {},
	body: { model: "grok-imagine", prompt: "a cat" },
	model: "grok-imagine",
	stream: false,
};

/** commandcode 余额不足的真实错误体。 */
const INSUFFICIENT_CREDITS = {
	error: {
		message: "You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
		type: "invalid_request_error",
		code: "BAD_REQUEST",
	},
};

/** CommandCode 免费窗口结束的真实错误体：403，但凭据仍然有效。 */
const MODEL_WINDOW_ENDED = {
	error: {
		message:
			"The free Muse Ember 1.1 window has ended. Run /model and pick Muse Ember 1.1 to keep going.\nhttps://commandcode.ai/models",
		type: "permission_error",
		code: "FORBIDDEN",
	},
};

describe("订阅桥的账号切换", () => {
	it("同一部署的 HTTP 200 限额信封会换号，明细按实际外呼分别保留等价状态和成功结果", async () => {
		const { bridge } = harness([account("first.json"), account("second.json")]);
		const stub = stubFetch([
			{ status: 200, body: { error: { status_code: 429, message: "rate limit" } } },
			{ status: 200, body: { id: "ok", output: [] } },
		]);
		try {
			await runWithRequestTrace(createRequestTrace("POST", "/v1/chat/completions"), async () => {
				const result = await beginFallbackTiming().run("subscription", () => bridge.execute(REQUEST));
				expect(result.response.status).toBe(200);
				expect(snapshotFallbackTiming({ stream: false, status: "success" })?.attempts).toMatchObject([
					{ model: "subscription", outcome: "failure", status_code: 429, headers_ms: expect.any(Number) },
					{ model: "subscription", outcome: "success", status_code: 200, headers_ms: expect.any(Number) },
				]);
			});
		} finally {
			stub.restore();
		}
	});

	it("余额不足的 400 换下一个账号重试，并让该账号冷却", async () => {
		// 权重集中在第一个账号，确保第一次一定选中它。
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		const { bridge, scheduler } = harness([first, second]);
		const fetchStub = stubFetch([
			{ status: 400, body: INSUFFICIENT_CREDITS },
			{ status: 200, body: { id: "resp-ok", output: [] } },
		]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(fetchStub.calls).toHaveLength(2);
			expect(result.response.status).toBe(200);
		} finally {
			fetchStub.restore();
		}
		// 空账号进入冷却：后续请求不会再被会话亲和或加权轮询选中。
		for (let attempt = 0; attempt < 5; attempt += 1) {
			expect(scheduler.select("commandcode", "session-1", [first, second]).account.id).toBe(second.id);
		}
	});

	it("周额度用尽的 429 按额度耗尽处理，并按错误里的重置时间冷却", async () => {
		// 生产形态（2026-11-19）：CommandCode 周额度用尽返回 429 + "weekly usage
		// limit … resets at …"，被当成普通限流只冷却 30 秒，于是每个请求都先撞一次
		// 空账号再换号，TTFT p90 到 30~65 秒。
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		const quota = new QuotaAvailability();
		const changed: string[] = [];
		const { bridge, scheduler } = harness([first, second], {
			quota: quota,
			onStateChange: (source, accountId) => changed.push(`${source}:${accountId}`),
		});
		const resetAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
		const weekly = {
			error: {
				message: `You've reached your weekly usage limit for your plan. Your limit resets at ${resetAt}.`,
				type: "rate_limit_error",
			},
		};
		const fetchStub = stubFetch([
			{ status: 429, body: weekly },
			{ status: 200, body: { id: "resp-ok", output: [] } },
		]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(result.response.status).toBe(200);
			expect(fetchStub.calls).toHaveLength(2);
		} finally {
			fetchStub.restore();
		}
		// 额度闸门记住了这次耗尽：后续请求在选中之前就跳过这个账号。
		const entry = quota.state("commandcode", first.id);
		expect(entry).toBeDefined();
		expect(entry!.exhaustedUntil).toBeGreaterThan(Date.now() + 60 * 60 * 1000);
		expect(changed).toContain(`commandcode:${first.id}`);
		// 冷却也按重置时间走（上限 24 小时），而不是 30 秒。
		for (let attempt = 0; attempt < 5; attempt += 1) {
			expect(scheduler.select("commandcode", "", [first, second]).account.id).toBe(second.id);
		}
	});

	it("普通限流 429 不会被当成额度耗尽", async () => {
		const only = account("commandcode-only.json");
		const quota = new QuotaAvailability();
		const { bridge } = harness([only], { quota: quota });
		const fetchStub = stubFetch([{ status: 429, body: { error: { message: "rate limit exceeded for model" } } }]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(result.response.status).toBe(429);
		} finally {
			fetchStub.restore();
		}
		// 只是限流：不写额度状态，恢复按模型冷却的短窗口，而不是按天。
		expect(quota.entries()).toHaveLength(0);
	});

	it("请求体错误的 400 不换账号", async () => {
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		const { bridge } = harness([first, second]);
		const fetchStub = stubFetch([
			{ status: 400, body: { error: { message: "messages: field required", type: "invalid_request_error" } } },
			{ status: 200, body: { id: "resp-ok" } },
		]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(fetchStub.calls).toHaveLength(1);
			expect(result.response.status).toBe(400);
		} finally {
			fetchStub.restore();
		}
	});

	it("空账号多于重试预算时仍会走到还有额度的账号", async () => {
		// 生产上遇到过：5 个账号里 3 个余额见底，3 次重试预算被它们吃光，
		// 请求仍然掉到跨 Provider fallback。额度耗尽不占预算后应继续试到有额度的账号。
		const healthy = [account("commandcode-healthy-1.json", 1), account("commandcode-healthy-2.json", 1)];
		const depleted = [
			account("commandcode-empty-1.json", 1),
			account("commandcode-empty-2.json", 1),
			account("commandcode-empty-3.json", 1),
		];
		const { bridge } = harness([...depleted, ...healthy]);
		const fetchStub = stubFetch([
			{ status: 400, body: INSUFFICIENT_CREDITS },
			{ status: 400, body: INSUFFICIENT_CREDITS },
			{ status: 400, body: INSUFFICIENT_CREDITS },
			{ status: 200, body: { id: "resp-ok", output: [] } },
		]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(result.response.status).toBe(200);
			expect(fetchStub.calls.length).toBeGreaterThan(3);
		} finally {
			fetchStub.restore();
		}
	});

	it("所有账号都额度耗尽时保留真实上游错误", async () => {
		const accounts = [account("commandcode-empty-1.json"), account("commandcode-empty-2.json")];
		const { bridge } = harness(accounts);
		const fetchStub = stubFetch([{ status: 400, body: INSUFFICIENT_CREDITS }]);
		try {
			const result = await bridge.execute(REQUEST);
			// 不是合成的「都在冷却中」，调用方仍能看到余额不足这个原因。
			expect(result.response.status).toBe(400);
			expect(fetchStub.calls).toHaveLength(2);
			const body = result.body as { error: { message: string } };
			expect(body.error.message).toContain("insufficient credits");
		} finally {
			fetchStub.restore();
		}
	});

	it("429 只冷却被限流的模型，同账号其他模型继续上游", async () => {
		// 生产形态：一个 Provider 只有一个账号。按账号冷却时，免费模型的 429 会连带
		// 同账号的所有模型一起不可用；按模型冷却后只有被限流的那个模型需要等。
		const only = account("commandcode-only.json");
		const { bridge } = harness([only]);
		const other = { ...REQUEST, model: "deepseek/deepseek-v3", body: { ...REQUEST.body, model: "deepseek/deepseek-v3" } };
		const fetchStub = stubFetch([
			{ status: 429, body: { error: { message: "rate limit exceeded for model" } } },
			{ status: 200, body: { id: "resp-ok", output: [] } },
		]);
		try {
			const limited = await bridge.execute(REQUEST);
			expect(limited.response.status).toBe(429);
			const next = await bridge.execute(other);
			expect(next.response.status).toBe(200);
			expect(fetchStub.calls).toHaveLength(2);

			// 同一模型仍在冷却：这次不再打上游，429 文案要带出模型与上游原因
			await expect(bridge.execute(REQUEST)).rejects.toThrow(/deepseek\/deepseek-v4\.1-flash/);
			await expect(bridge.execute(REQUEST)).rejects.toThrow(/rate limit exceeded for model/);
			expect(fetchStub.calls).toHaveLength(2);
		} finally {
			fetchStub.restore();
		}
	});

	it("账号只剩一个时不重试，避免把同一个空账号打两次", async () => {
		const only = account("commandcode-only.json");
		const { bridge } = harness([only]);
		const fetchStub = stubFetch([{ status: 400, body: INSUFFICIENT_CREDITS }]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(fetchStub.calls).toHaveLength(1);
			expect(result.response.status).toBe(400);
		} finally {
			fetchStub.restore();
		}
	});

	it("图片生成被上游拒绝时换账号重试，一个空账号不再打死整个 Provider", async () => {
		// 图片、视频与语音此前完全不在换号范围内：一个没额度的账号会让图片端点直接失败。
		// 上游在开工前拒绝（429/401/402/403）不会产生生成任务，换号重发是安全的。
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		const { bridge } = harness([first, second], { route: () => wireDialect("fake.responses", "responses") });
		const fetchStub = stubFetch([
			{ status: 429, body: { error: { message: "rate limit exceeded for model" } } },
			{ status: 200, body: { created: 1, data: [{ url: "https://images.test/1.png" }] } },
		]);
		try {
			const result = await bridge.execute(IMAGE_REQUEST);
			expect(fetchStub.calls).toHaveLength(2);
			expect(result.response.status).toBe(200);
		} finally {
			fetchStub.restore();
		}
	});

	it("图片生成上游 5xx 不换账号，避免重复创建生成任务", async () => {
		// 5xx 与 408 时上游可能已经建好任务并开始计费，换号重发就是第二份账单；
		// 这类失败原样交回调用方，由调用方决定是否重试。
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		const { bridge } = harness([first, second], { route: () => wireDialect("fake.responses", "responses") });
		const fetchStub = stubFetch([{ status: 500, body: { error: { message: "upstream internal error" } } }]);
		try {
			const result = await bridge.execute(IMAGE_REQUEST);
			expect(result.response.status).toBe(500);
			expect(fetchStub.calls).toHaveLength(1);
		} finally {
			fetchStub.restore();
		}
	});

	it("地区限制的 403 不刷新凭据、不换账号，只冷却该模型", async () => {
		// 生产形态（2026-12-09，请求 4ed5bd3d）：opencode-go 对地区受限的模型返回
		// 403 RegionError。换号与刷新凭据都不会改变出口地区，重试只是多打两次上游、
		// 把 fallback 推迟四秒；按账号冷却还会让同账号其他模型一起停 60 秒。
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		const { bridge, scheduler } = harness([first, second]);
		const regionBlocked = { type: "error", error: { type: "RegionError", message: "This model is not available in your country" } };
		const fetchStub = stubFetch([{ status: 403, body: regionBlocked }]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(result.response.status).toBe(403);
			expect(fetchStub.calls).toHaveLength(1);
		} finally {
			fetchStub.restore();
		}
		// 账号没有失效：同账号的另一个模型仍能选中它。
		const other = { ...REQUEST, model: "deepseek/deepseek-v3", body: { ...REQUEST.body, model: "deepseek/deepseek-v3" } };
		const otherStub = stubFetch([{ status: 200, body: { id: "resp-ok", output: [] } }]);
		try {
			const next = await bridge.execute(other);
			expect(next.response.status).toBe(200);
			expect(otherStub.calls).toHaveLength(1);
		} finally {
			otherStub.restore();
		}
		// 只有被地区拒绝的模型进入冷却。
		expect(() => scheduler.select("commandcode", "", [first], undefined, REQUEST.model)).toThrow(ApiError);
	});

	it("模型权限 403 不是凭据问题：不刷新凭据、不换账号，只冷却该模型", async () => {
		// 生产形态（2026-12-15）：CommandCode 对免费模型窗口结束返回 403
		// permission_error。旧逻辑把所有非地区的 403 当凭据失败：刷新静态 key 是空操作，
		// 再依次换最多 3 个账号重打，让三个账号都留下「凭据错误」。
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		let refreshCalls = 0;
		const { bridge, scheduler } = harness([first, second], {
			refresh: async () => {
				refreshCalls += 1;
			},
			classifyFailure: (status, body) => {
				const error = (body as { error?: { type?: string } } | undefined)?.error;
				return status === 403 && error?.type === "permission_error" ? "permission" : undefined;
			},
		});
		const model = "meta/muse-ember-1.1:free";
		const request = { ...REQUEST, model: model, body: { ...REQUEST.body, model: model } };
		const fetchStub = stubFetch([{ status: 403, body: MODEL_WINDOW_ENDED }]);
		try {
			const result = await bridge.execute(request);
			expect(result.response.status).toBe(403);
			expect(fetchStub.calls).toHaveLength(1);
		} finally {
			fetchStub.restore();
		}
		expect(refreshCalls).toBe(0);
		expect(bridge.lastError(first.id)).toMatchObject({ status: 403, kind: "permission", model: model });
		expect(bridge.lastError(second.id)).toBeUndefined();
		const cooldown = scheduler.cooldown("commandcode", first.id);
		expect(cooldown?.kind).toBe("permission");
		expect(cooldown?.model).toBe(model);
		// 只是这个模型在该账号上不可用，同账号的其他模型仍可被选中。
		expect(scheduler.select("commandcode", "", [first], undefined, "deepseek/deepseek-v3").account.id).toBe(first.id);
		expect(() => scheduler.select("commandcode", "", [first], undefined, model)).toThrow(ApiError);
	});

	it("401 仍按凭据失败刷新一次，刷新后的成功清掉最近错误", async () => {
		const only = account("commandcode-a.json");
		let refreshCalls = 0;
		const { bridge } = harness([only], {
			refresh: async () => {
				refreshCalls += 1;
			},
		});
		const fetchStub = stubFetch([
			{ status: 401, body: { error: { type: "authentication_error", code: "UNAUTHORIZED", message: "invalid api key" } } },
			{ status: 200, body: { id: "resp-ok", output: [] } },
		]);
		try {
			const result = await bridge.execute(REQUEST);
			expect(result.response.status).toBe(200);
			expect(fetchStub.calls).toHaveLength(2);
			expect(refreshCalls).toBe(1);
			expect(bridge.lastError(only.id)).toBeUndefined();
		} finally {
			fetchStub.restore();
		}
	});
});

describe("请求输出上限超过上游上限", () => {
	afterEach(() => {
		resetUpstreamModelInfoService();
	});

	it("按上游上限限缩后照常请求，而不是回 400", async () => {
		// 生产形态：客户端按上下文一半填 max_tokens=384000，而上游上限是 131072。
		// 改写要发生在协议转换之前，上游收到的才是它支持的值。
		stubUpstreamMeta("commandcode", "deepseek/deepseek-v4.1-flash", { maxOutputTokens: 131_072 });
		const { bridge } = harness([account("commandcode-a.json")]);
		const body = { ...REQUEST.body, max_tokens: 384_000 };
		const fetchStub = stubFetch([{ status: 200, body: { id: "resp-ok", output: [] } }]);
		try {
			const result = await bridge.execute({ ...REQUEST, body });
			expect(result.response.status).toBe(200);
			expect((fetchStub.calls[0]!.body as Record<string, unknown>)["max_tokens"]).toBe(131_072);
			// 客户端原始请求体不被改写：日志与费用仍按调用方声明的值记录。
			expect(body["max_tokens"]).toBe(384_000);
		} finally {
			fetchStub.restore();
		}
	});

	it("没有上游上限时不改请求体", async () => {
		const { bridge } = harness([account("commandcode-a.json")]);
		const body = { ...REQUEST.body, max_tokens: 384_000 };
		const fetchStub = stubFetch([{ status: 200, body: { id: "resp-ok", output: [] } }]);
		try {
			await bridge.execute({ ...REQUEST, body });
			expect((fetchStub.calls[0]!.body as Record<string, unknown>)["max_tokens"]).toBe(384_000);
		} finally {
			fetchStub.restore();
		}
	});

	it("把限缩记进日志的 Feature 标记", async () => {
		stubUpstreamMeta("commandcode", "deepseek/deepseek-v4.1-flash", { maxOutputTokens: 131_072 });
		const { bridge } = harness([account("commandcode-a.json")]);
		const fetchStub = stubFetch([{ status: 200, body: { id: "resp-ok", output: [] } }]);
		try {
			// 能力账本由 HTTP 中间件按请求建立；这里用同一入口模拟一次请求作用域。
			const features = await runWithAppliedFeatures(async () => {
				await bridge.execute({ ...REQUEST, body: { ...REQUEST.body, max_tokens: 384_000 } });
				return snapshotAppliedFeatures();
			});
			expect(features).toContainEqual({ id: "output_limit:clamped", detail: "max_tokens: 384000 → 131072" });
			expect(features).toContainEqual({ id: "subscription_account", detail: "commandcode/commandcode-a.json" });
		} finally {
			fetchStub.restore();
		}
	});

	it("同一改写一分钟内只记一条 warn", async () => {
		// 客户端把值写死在代码里时，每次请求都会触发同一条限缩；日志按改写形态去重，
		// 次数交给计数指标。
		stubUpstreamMeta("commandcode", "deepseek/deepseek-v3", { maxOutputTokens: 65_536 });
		const { bridge } = harness([account("commandcode-a.json")]);
		const warn = jest.spyOn(logger, "warn").mockImplementation(() => logger);
		const fetchStub = stubFetch([{ status: 200, body: { id: "resp-ok", output: [] } }]);
		const request = {
			...REQUEST,
			model: "deepseek/deepseek-v3",
			body: { ...REQUEST.body, model: "deepseek/deepseek-v3", max_tokens: 384_000 },
		};
		try {
			await bridge.execute(request);
			await bridge.execute(request);
			expect(warn).toHaveBeenCalledTimes(1);
			// winston 的 warn 重载在类型层只声明了一个参数，元数据要从实际调用里取。
			const call = warn.mock.calls[0] as unknown as [string, Record<string, unknown>];
			expect(String(call[0])).toContain("限缩");
			expect(call[1]).toMatchObject({ model: "deepseek/deepseek-v3", limit: 65_536 });
		} finally {
			warn.mockRestore();
			fetchStub.restore();
		}
	});
});

describe("别名分配规则透传到账号层", () => {
	it("least-recently-used 让桥按最久未用选号，而不是权重轮询", async () => {
		// 权重故意与候选顺序相反：默认轮询必选 light，LRU 必选 heavy。
		const heavy = account("commandcode-a.json", 1);
		const light = account("commandcode-b.json", 10);
		const { bridge, scheduler } = harness([heavy, light]);
		const fetchStub = stubFetch([{ status: 200, body: { id: "resp-ok", output: [] } }]);
		try {
			await runWithRequestRoutingContext("session-1", async () => {
				noteRequestAliasAllocation("least-recently-used");
				await bridge.execute(REQUEST);
			});
		} finally {
			fetchStub.restore();
		}
		// 桥若用了 LRU，heavy 已被用过，下一次应选 light；若忽略提示走了加权轮询，
		// light 已被用过，下一次 LRU 会选 heavy。两种结果正好相反。
		expect(
			scheduler.select("commandcode", "another-session", [heavy, light], undefined, undefined, "least-recently-used").account.id,
		).toBe(light.id);
	});
});

it("在途真实请求晚到的成功不能解除并发请求写入的账号冷却", async () => {
	const only = account("only.json");
	const { bridge, scheduler } = harness([only]);
	const stub = stubFetch([{ status: 200, body: { id: "ok", output: [] } }]);
	const dispatch = jest.spyOn(globalThis, "fetch");
	dispatch.mockImplementationOnce(async () => {
		scheduler.markExhausted("commandcode", only.id, "额度耗尽");
		return jsonResponse({ status: 200, body: { id: "ok", output: [] } });
	});
	try {
		await expect(bridge.execute(REQUEST)).resolves.toMatchObject({ response: { status: 200 } });
		expect(scheduler.cooldown("commandcode", only.id)?.kind).toBe("quota");
	} finally {
		dispatch.mockRestore();
		stub.restore();
	}
});

describe("冷却到期后的账号恢复探针", () => {
	const MODEL = "deepseek/deepseek-v4.1-flash";

	/**
	 * 造一个「冷却已过期」的账号：先按限流冷却，再把时间拨过冷却窗口。
	 * @param scheduler - 调度器
	 * @param id - 账号 ID
	 */
	function expireCooldown(scheduler: SubscriptionAccountScheduler, id: string): void {
		jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
		scheduler.markFailure("commandcode", id, 429, 60_000, MODEL);
		jest.setSystemTime(new Date(Date.now() + 60_001));
	}

	it("额度尚未重置时有后备就跳过，到期后验证同一模型，不能将本地退回算成上游失败", async () => {
		jest.useFakeTimers();
		const only = account("only.json");
		const quota = new QuotaAvailability();
		const { bridge, scheduler } = harness([only], { quota });
		expireCooldown(scheduler, only.id);
		quota.markExhausted("commandcode", only.id, Date.now() + 60_000, "quota");
		const stub = stubSplitFetch({
			real: { status: 200, body: { id: "ok" } },
			probe: [{ status: 200, body: { id: "ok" } }],
		});
		const request = () =>
			runWithRecoveryAlternative(
				() => true,
				() => bridge.execute(REQUEST),
			);
		try {
			await expect(request()).rejects.toThrow("额度已用尽");
			await bridge.settleRecoveryProbes();
			expect(stub.probeCalls).toHaveLength(0);
			expect(stub.realCalls).toHaveLength(0);
			jest.setSystemTime(Date.now() + 60_001);
			await expect(request()).rejects.toThrow(RecoveryPendingError);
			await bridge.settleRecoveryProbes();
			await expect(request()).resolves.toMatchObject({ response: { status: 200 } });
			expect(stub.probeCalls).toHaveLength(1);
			expect(stub.realCalls).toHaveLength(1);
		} finally {
			stub.restore();
			jest.useRealTimers();
		}
	});

	it("短请求和真实调用的 HTTP 200 限流信封都不能清掉账号冷却", async () => {
		jest.useFakeTimers();
		const only = account("only.json");
		const { bridge, scheduler } = harness([only]);
		const error = { status: 200, body: { error: { status_code: 429, message: "rate limit" } } };
		const stub = stubSplitFetch({ real: error, probe: [error] });
		const request = () =>
			runWithRecoveryAlternative(
				() => true,
				() => bridge.execute(REQUEST, { readJson: false }),
			);
		try {
			await expect(request()).resolves.toMatchObject({ response: { status: 429 } });
			await expect(request()).rejects.toThrow(RecoveryPendingError);
			jest.setSystemTime(Date.now() + 30_001);
			await expect(request()).rejects.toThrow(RecoveryPendingError);
			await bridge.settleRecoveryProbes();
			expect(scheduler.cooldown("commandcode", only.id)).toMatchObject({ status: 429, model: MODEL });
			expect(stub.realCalls).toHaveLength(1);
			expect(stub.probeCalls).toHaveLength(1);
		} finally {
			stub.restore();
			jest.useRealTimers();
		}
	});

	it("仅提供 Responses 事件流的订阅可以通过短探测恢复，且每个计划只收尾一次", async () => {
		jest.useFakeTimers();
		const only = account("only.json");
		const settled = jest.fn();
		const { bridge, scheduler } = harness([only], {
			route: () => wireDialect("fake.responses", "responses"),
			planOverride: (context) => ({
				url: "https://upstream.test/responses",
				method: "POST",
				headers: {},
				body: context.upstreamBody,
				stream: true,
				aggregateSse: true,
				protocol: "responses",
				model: context.model,
				onResponseSettled: settled,
			}),
		});
		expireCooldown(scheduler, only.id);
		const fetch = jest.spyOn(globalThis, "fetch").mockImplementation(
			async () =>
				new Response('data: {"type":"response.completed","response":{"status":"completed","id":"ok","output":[]}}\n\n', {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		const request = () =>
			runWithRecoveryAlternative(
				() => true,
				() =>
					bridge.execute({
						...REQUEST,
						url: "litellm-subscription://commandcode/responses",
						body: { model: MODEL, input: "hi" },
					}),
			);
		try {
			await expect(request()).rejects.toThrow(RecoveryPendingError);
			await bridge.settleRecoveryProbes();
			expect(settled).toHaveBeenCalledTimes(1);
			await expect(request()).resolves.toMatchObject({ response: { status: 200 }, body: { id: "ok" } });
			expect(settled).toHaveBeenCalledTimes(2);
			expect(fetch).toHaveBeenCalledTimes(2);
		} finally {
			fetch.mockRestore();
			jest.useRealTimers();
		}
	});

	it("收尾钩子卡住时探测有截止时间，名额可重用且迟到的成功不放行", async () => {
		jest.useFakeTimers();
		const only = account("only.json");
		let release: () => void = () => undefined;
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const settled = jest.fn().mockReturnValueOnce(held);
		const { bridge, scheduler } = harness([only], {
			planOverride: (context) => ({
				url: "https://upstream.test/chat",
				method: "POST",
				headers: {},
				body: context.upstreamBody,
				stream: false,
				protocol: "chat",
				model: context.model,
				onResponseSettled: settled,
			}),
		});
		expireCooldown(scheduler, only.id);
		const stub = stubSplitFetch({ real: { status: 200, body: { id: "ok" } }, probe: [{ status: 200, body: { id: "probe-ok" } }] });
		const request = () =>
			runWithRecoveryAlternative(
				() => true,
				() => bridge.execute(REQUEST),
			);
		try {
			await expect(request()).rejects.toThrow(RecoveryPendingError);
			await jest.advanceTimersByTimeAsync(recoveryProbeTimeoutMs() + 1);
			await bridge.settleRecoveryProbes();
			release();
			await jest.advanceTimersByTimeAsync(1);
			expect(scheduler.cooldown("commandcode", only.id)?.status).toBe(503);
			jest.setSystemTime(Date.now() + 10_001);
			await expect(request()).rejects.toThrow(RecoveryPendingError);
			await bridge.settleRecoveryProbes();
			expect(stub.probeCalls).toHaveLength(2);
			expect(stub.realCalls).toHaveLength(0);
		} finally {
			release();
			stub.restore();
			jest.useRealTimers();
		}
	});

	it("部署探测选中稳定账号时不会再派生第二个账号探测", async () => {
		jest.useFakeTimers();
		const recovering = account("recovering.json");
		const { bridge, scheduler } = harness([recovering, account("healthy.json")]);
		expireCooldown(scheduler, recovering.id);
		const stub = stubFetch([{ status: 200, body: { id: "ok" } }]);
		try {
			await runRecoveryProbe(() => bridge.execute(REQUEST));
			await bridge.settleRecoveryProbes();
			expect(stub.calls).toHaveLength(1);
			expect(scheduler.selectForRequest("commandcode", "", [recovering], () => true, { model: MODEL }).account).toBeUndefined();
		} finally {
			stub.restore();
			jest.useRealTimers();
		}
	});

	it("真实请求照常选可用账号，探针在后台用最小请求验证并通过后清冷却", async () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
			const recovering = account("commandcode-recovering.json", 10);
			const healthy = account("commandcode-healthy.json", 1);
			const { bridge, scheduler } = harness([recovering, healthy]);
			expireCooldown(scheduler, recovering.id);
			// 给可用账号也记一次失败：没有待验证机制时，失败更早的 recovering 会被优先选中。
			scheduler.markFailure("commandcode", healthy.id, 429, 0, MODEL);
			const stub = stubSplitFetch({
				real: { status: 200, body: { id: "resp-ok", output: [] } },
				probe: [{ status: 200, body: { id: "probe-ok", output: [] } }],
			});
			try {
				const result = await bridge.execute(REQUEST);
				expect(result.response.status).toBe(200);
				await bridge.settleRecoveryProbes();
			} finally {
				stub.restore();
			}
			// 真实请求只有一次，探针是额外的一次小请求。
			expect(stub.realCalls).toHaveLength(1);
			expect(stub.probeCalls).toHaveLength(1);
			const probeBody = stub.probeCalls[0]!.body as Record<string, unknown>;
			expect(probeBody["messages"]).toEqual([{ role: "user", content: RECOVERY_PROBE_PROMPT }]);
			expect(probeBody["tools"]).toBeUndefined();
			expect(probeBody["stream"]).toBe(false);
			expect(probeBody["max_tokens"]).toBe(RECOVERY_PROBE_MAX_OUTPUT_TOKENS);
			// 探针通过：冷却与待验证一起清掉，账号立刻回到轮转。
			expect(scheduler.cooldown("commandcode", recovering.id)).toBeUndefined();
			expect(scheduler.select("commandcode", "", [recovering, healthy], undefined, MODEL).pendingVerification).toBeUndefined();
		} finally {
			jest.useRealTimers();
		}
	});

	it("探针失败按现有退避重新冷却，账号继续被真实选号跳过", async () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
			const recovering = account("commandcode-recovering.json");
			const healthy = account("commandcode-healthy.json");
			const { bridge, scheduler } = harness([recovering, healthy]);
			expireCooldown(scheduler, recovering.id);
			const stub = stubSplitFetch({
				real: { status: 200, body: { id: "resp-ok", output: [] } },
				probe: [{ status: 500, body: { error: { message: "upstream exploded" } } }],
			});
			try {
				await bridge.execute(REQUEST);
				await bridge.settleRecoveryProbes();
			} finally {
				stub.restore();
			}
			const cooldown = scheduler.cooldown("commandcode", recovering.id);
			expect(cooldown?.status).toBe(500);
			// 500 按瞬时故障冷却 10 秒：冷却必须真的被延长，而不是停在「已到期」。
			expect(cooldown!.until).toBeGreaterThan(Date.now());
			expect(() => scheduler.select("commandcode", "", [recovering], undefined, MODEL)).toThrow(ApiError);
		} finally {
			jest.useRealTimers();
		}
	});

	it("探针遇到模型权限 403 也只冷却该模型，不按凭据失败处理", async () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
			const recovering = account("commandcode-recovering.json");
			const healthy = account("commandcode-healthy.json");
			const { bridge, scheduler } = harness([recovering, healthy], {
				classifyFailure: (status, body) => {
					const error = (body as { error?: { type?: string } } | undefined)?.error;
					return status === 403 && error?.type === "permission_error" ? "permission" : undefined;
				},
			});
			expireCooldown(scheduler, recovering.id);
			const stub = stubSplitFetch({
				real: { status: 200, body: { id: "resp-ok", output: [] } },
				probe: [{ status: 403, body: MODEL_WINDOW_ENDED }],
			});
			try {
				await bridge.execute(REQUEST);
				await bridge.settleRecoveryProbes();
			} finally {
				stub.restore();
			}
			const cooldown = scheduler.cooldown("commandcode", recovering.id);
			expect(cooldown?.kind).toBe("permission");
			expect(cooldown?.model).toBe(MODEL);
			expect(() => scheduler.select("commandcode", "", [recovering], undefined, MODEL)).toThrow(ApiError);
			expect(scheduler.select("commandcode", "", [recovering], undefined, "deepseek/deepseek-v3").account.id).toBe(recovering.id);
		} finally {
			jest.useRealTimers();
		}
	});

	it("探针构造失败后仍只走其他账号，退避到期重新验证，不改真实失败时间", async () => {
		jest.useFakeTimers();
		const recovering = account("commandcode-recovering.json");
		const healthy = account("commandcode-healthy.json");
		const { bridge, scheduler } = harness([recovering, healthy], { probeBuildError: new Error("协议不支持 messages") });
		expireCooldown(scheduler, recovering.id);
		const failureAt = scheduler.lastFailureAt("commandcode", recovering.id);
		const stub = stubSplitFetch({
			real: { status: 200, body: { id: "resp-ok", output: [] } },
			probe: [],
		});
		try {
			await bridge.execute(REQUEST);
			await bridge.settleRecoveryProbes();
			expect(stub.probeCalls).toHaveLength(0);
			expect(scheduler.cooldown("commandcode", recovering.id)).toBeUndefined();
			expect(scheduler.lastFailureAt("commandcode", recovering.id)).toBe(failureAt);
			const select = () => scheduler.selectForRequest("commandcode", "", [recovering], () => true, { model: MODEL });
			expect(select()).toEqual({ account: undefined, pendingVerification: [] });
			jest.setSystemTime(Date.now() + DEFAULT_RECOVERY_PROBATION_MS);
			expect(select()).toEqual({ account: undefined, pendingVerification: [recovering.id] });
		} finally {
			stub.restore();
			jest.useRealTimers();
		}
	});

	it("有后备部署时单账号也必须先探测，真实请求不等待，探测不污染请求记录", async () => {
		jest.useFakeTimers();
		const only = account("only.json");
		const { bridge, scheduler } = harness([only]);
		expireCooldown(scheduler, only.id);
		let releaseProbe: () => void = () => undefined;
		const stub = stubSplitFetch({
			real: { status: 200, body: { id: "resp-ok", output: [] } },
			probe: [{ status: 200, body: { id: "probe-ok", output: [] } }],
			probeGate: new Promise<void>((resolve) => {
				releaseProbe = resolve;
			}),
		});
		const request = () =>
			runWithRecoveryAlternative(
				() => true,
				() => bridge.execute(REQUEST),
			);
		const trace = createRequestTrace("POST", "/v1/messages");
		try {
			await runWithRequestTrace(trace, () =>
				runWithAppliedFeatures(() =>
					runWithUpstreamExchangeScope(async () => {
						await expect(request()).rejects.toThrow(RecoveryPendingError);
						jest.setSystemTime(Date.now() + DEFAULT_RECOVERY_PROBATION_MS + 1);
						await expect(request()).rejects.toThrow(RecoveryPendingError);
						releaseProbe();
						await bridge.settleRecoveryProbes();
						expect(stub.probeCalls).toHaveLength(1);
						expect(stub.realCalls).toHaveLength(0);
						expect(trace.attempts).toHaveLength(0);
						expect(getRecordedUpstreamExchange()).toBeUndefined();
						expect(snapshotAppliedFeatures() ?? []).toHaveLength(0);
					}),
				),
			);
			await expect(request()).resolves.toMatchObject({ response: { status: 200 } });
			expect(stub.realCalls).toHaveLength(1);
		} finally {
			releaseProbe();
			await bridge.settleRecoveryProbes();
			stub.restore();
			jest.useRealTimers();
		}
	});

	it("探测期间最后选择也遇到限额，迟到的成功不能清掉新冷却", async () => {
		jest.useFakeTimers();
		const only = account("only.json");
		const { bridge, scheduler } = harness([only]);
		expireCooldown(scheduler, only.id);
		let releaseProbe: () => void = () => undefined;
		const stub = stubSplitFetch({
			real: { status: 429, body: { error: { message: "rate limit" } } },
			probe: [{ status: 200, body: { id: "probe-ok", output: [] } }],
			probeGate: new Promise<void>((resolve) => {
				releaseProbe = resolve;
			}),
		});
		try {
			await expect(
				runWithRecoveryAlternative(
					() => true,
					() => bridge.execute(REQUEST),
				),
			).rejects.toThrow(RecoveryPendingError);
			await expect(bridge.execute(REQUEST)).resolves.toMatchObject({ response: { status: 429 } });
			releaseProbe();
			await bridge.settleRecoveryProbes();
			expect(stub.probeCalls).toHaveLength(1);
			expect(stub.realCalls).toHaveLength(1);
			expect(scheduler.cooldown("commandcode", only.id)?.until).toBeGreaterThan(Date.now());
		} finally {
			releaseProbe();
			await bridge.settleRecoveryProbes();
			stub.restore();
			jest.useRealTimers();
		}
	});

	it("同一账号同时只有一个探针在飞，第二个真实请求不会重复探测", async () => {
		jest.useFakeTimers();
		try {
			jest.setSystemTime(new Date("2026-12-06T00:00:00Z"));
			const recovering = account("commandcode-recovering.json");
			const healthy = account("commandcode-healthy.json");
			const { bridge, scheduler } = harness([recovering, healthy]);
			expireCooldown(scheduler, recovering.id);
			let releaseProbe: () => void = () => undefined;
			const probeGate = new Promise<void>((resolve) => {
				releaseProbe = resolve;
			});
			const stub = stubSplitFetch({
				real: { status: 200, body: { id: "resp-ok", output: [] } },
				probe: [{ status: 200, body: { id: "probe-ok", output: [] } }],
				probeGate: probeGate,
			});
			try {
				await Promise.all([bridge.execute(REQUEST), bridge.execute(REQUEST)]);
				// 两个真实请求都看到同一个待验证账号；没有闸门时这里会发两个探针。
				expect(stub.probeCalls).toHaveLength(1);
				releaseProbe();
				await bridge.settleRecoveryProbes();
			} finally {
				stub.restore();
			}
			expect(stub.probeCalls).toHaveLength(1);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe("上游停用与请求体编码", () => {
	/** 上游以 TOS_VIOLATION 拒绝时的真实错误体。 */
	const TOS_VIOLATION = {
		error: {
			code: 403,
			status: "PERMISSION_DENIED",
			message: "Permission denied",
			details: [{ reason: "TOS_VIOLATION", domain: "googleapis.com" }],
		},
	};

	it("上游判定停用后停用账号并换下一个账号", async () => {
		const first = account("commandcode-a.json", 10);
		const second = account("commandcode-b.json", 1);
		const patched: Record<string, unknown>[] = [];
		const { bridge } = harness([first, second], {
			patched: patched,
			suspendedReason: (status, body) =>
				status === 403 && JSON.stringify(body).includes("TOS_VIOLATION") ? "服务访问已被停用（TOS_VIOLATION）" : undefined,
		});
		const fetchStub = stubFetch([
			{ status: 403, body: TOS_VIOLATION },
			{ status: 200, body: { id: "resp-ok", output: [] } },
		]);
		try {
			const result = await bridge.execute(REQUEST, { timeoutMs: 20_000 });
			await result.body;

			expect(result.response.status).toBe(200);
			// 被停用的账号要写回账号文件：disabled 与原因，且不累加刷新失败次数（那不是刷新问题）。
			expect(patched).toHaveLength(1);
			expect(patched[0]).toMatchObject({ key: "commandcode-a.json", disabled: true });
			expect(String(patched[0]?.last_error)).toContain("TOS_VIOLATION");
			expect(patched[0]?.refresh_failures).toBeUndefined();
			expect(fetchStub.calls).toHaveLength(2);
		} finally {
			fetchStub.restore();
		}
	});

	it("没有其他账号时把上游的停用错误原样交回", async () => {
		const only = account("commandcode-a.json");
		const patched: Record<string, unknown>[] = [];
		const { bridge } = harness([only], {
			patched: patched,
			suspendedReason: (status) => (status === 403 ? "服务访问已被停用（TOS_VIOLATION）" : undefined),
		});
		const fetchStub = stubFetch([{ status: 403, body: TOS_VIOLATION }]);
		try {
			const result = await bridge.execute(REQUEST, { timeoutMs: 20_000 });

			expect(result.response.status).toBe(403);
			// 换不换号都不改变「这套凭据被停用」的结论，但账号必须被摘掉。
			expect(patched).toHaveLength(1);
			expect(patched[0]?.disabled).toBe(true);
		} finally {
			fetchStub.restore();
		}
	});

	it("桥接发送后把适配器真实请求头覆盖进上游交换通道", async () => {
		const only = account("commandcode-a.json");
		const { bridge } = harness([only], {
			planOverride: (context) => ({
				url: "https://upstream.test/provider/v1/responses",
				method: "POST",
				headers: {
					"content-type": "application/json",
					"x-commandcode-session": "session-2b0f9fa4-91ab-4930-b414-9fbc6f7b15d0",
					Authorization: "Bearer test-key",
				},
				body: context.upstreamBody,
				stream: false,
				protocol: "chat",
				model: context.model,
			}),
		});
		const fetchStub = stubFetch([{ status: 200, body: { id: "resp-ok", output: [] } }]);
		const spendInfo: DeploymentSpendInfo = {
			modelId: "deployment-1",
			customLlmProvider: "commandcode",
			apiBase: "https://upstream.test/provider/v1",
			deploymentModel: "meta/muse-ember-1.1:free",
		};
		try {
			// 路由层先用桥接伪请求留下一条只有 Content-Type 的记录（生产详情页的原问题）。
			await runWithUpstreamExchangeScope(async () => {
				recordUpstreamExchange({
					spendInfo: spendInfo,
					request: {
						url: "litellm-subscription://commandcode/responses",
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: { model: "meta/muse-ember-1.1:free" },
					},
				});
				const result = await bridge.execute(REQUEST, { timeoutMs: 20_000 });
				expect(result.response.status).toBe(200);
				const recorded = getRecordedUpstreamExchange();
				expect(recorded?.request.url).toBe("https://upstream.test/provider/v1/responses");
				expect(recorded?.request.headers).toEqual({
					"content-type": "application/json",
					"x-commandcode-session": "session-2b0f9fa4-91ab-4930-b414-9fbc6f7b15d0",
					Authorization: "Bearer test-key",
				});
				// 适配器记录没有 deployment，但路由层已经确定的部署归因不能被覆盖掉。
				expect(recorded?.spendInfo).toEqual(spendInfo);
				expect(recorded?.response?.status_code).toBe(200);
			});
		} finally {
			fetchStub.restore();
		}
	});

	it("上游回 415 时改发未压缩请求体并成功", async () => {
		const only = account("commandcode-a.json");
		const compressed = new Uint8Array([31, 139, 8, 0]);
		const plaintext = { model: "deepseek/deepseek-v4.1-flash", messages: [{ role: "user", content: "hi" }] };
		const { bridge } = harness([only], {
			planOverride: (context) => ({
				url: "https://upstream.test/provider/v1/responses",
				method: "POST",
				headers: { "content-type": "application/json", "content-encoding": "gzip" },
				body: compressed,
				bodyEncoding: "raw",
				logBody: plaintext,
				stream: false,
				protocol: "chat",
				model: context.model,
				gzipFallback: { headers: { "content-type": "application/json" }, body: plaintext },
			}),
		});
		const fetchStub = stubFetch([
			{ status: 415, body: { error: { message: "Unsupported Media Type" } } },
			{ status: 200, body: { id: "resp-ok", output: [] } },
		]);
		try {
			const result = await bridge.execute(REQUEST, { timeoutMs: 20_000 });

			expect(result.response.status).toBe(200);
			expect(fetchStub.calls).toHaveLength(2);
			// 第二次是同一条请求的明文：不能带上 gzip 头，否则又会拿到 415。
			expect(fetchStub.calls[1]?.body).toEqual(plaintext);
			expect(fetchStub.calls[1]?.url).toBe(fetchStub.calls[0]?.url);
		} finally {
			fetchStub.restore();
		}
	});

	it("方言把 HTTP 200 错误体改写成真实状态后才判定成功", async () => {
		const only = account("commandcode-a.json");
		const { bridge } = harness([only], {
			route: () => ({
				...wireDialect("fake.chat", "chat"),
				validateResponse: async (response: Response, body: unknown) => {
					const record = body as Record<string, unknown> | undefined;
					if (record?.["errorCode"] !== 4016) {
						return undefined;
					}
					return new Response(JSON.stringify(body), {
						status: 401,
						headers: { "content-type": "application/json" },
					});
				},
			}),
		});
		const fetchStub = stubFetch([{ status: 200, body: { errorCode: 4016, errorMsg: "登录失效" } }]);
		try {
			const result = await bridge.execute(REQUEST);
			// 只有一个账号时桥接层会把最后一次真实错误交回调用方，而不是合成异常。
			expect(result.response.status).toBe(401);
			expect(result.body).toMatchObject({ errorCode: 4016 });
		} finally {
			fetchStub.restore();
		}
	});

	it.each([false, true])("非流式每个计划收尾一次，换号 %s", async (retry) => {
		const only = account("commandcode-a.json");
		let settled = 0;
		const { bridge } = harness(retry ? [only, account("commandcode-b.json")] : [only], {
			planOverride: (context) => ({
				url: "https://upstream.test/provider/v1/chat/completions",
				method: "POST",
				headers: { "content-type": "application/json" },
				body: context.upstreamBody,
				stream: false,
				protocol: "chat",
				model: context.model,
				onResponseSettled: () => {
					settled += 1;
				},
			}),
		});
		const fetchStub = stubFetch([
			...(retry ? [{ status: 503, body: { error: { message: "temporary" } } }] : []),
			{ status: 200, body: { id: "chat-ok", choices: [] } },
		]);
		try {
			await bridge.execute(REQUEST);
			expect(settled).toBe(retry ? 2 : 1);
		} finally {
			fetchStub.restore();
		}
	});

	it("Responses 订阅流翻译前保留 Chat 原始错误，备用模型接管后仍可回查", async () => {
		const { bridge } = harness([account("commandcode-a.json")], {
			planOverride: (context) => ({
				url: "https://upstream.test/chat/completions",
				method: "POST",
				headers: { "x-api-key": "private-value" },
				body: { model: context.model },
				stream: true,
				protocol: "chat",
				model: context.model,
			}),
		});
		const frame = {
			error: { type: "ModerationBannedWords", code: 403, message: "account temporarily suspended private-value", token: "hidden" },
		};
		const stub = jest.spyOn(globalThis, "fetch").mockResolvedValue(
			new Response(`data: ${JSON.stringify(frame)}\n\n`, {
				headers: { "content-type": "text/event-stream" },
			}),
		);
		try {
			await runWithUpstreamExchangeScope(async () => {
				const result = await bridge.execute({
					...REQUEST,
					url: "litellm-subscription://commandcode/responses",
					body: { model: REQUEST.model, input: "hi", stream: true },
					stream: true,
				});
				await expect(result.response.text()).rejects.toThrow("account temporarily suspended ********");
				const body = { error: { ...frame.error, message: "account temporarily suspended ********", token: "********" } };
				expect(getRecordedUpstreamExchange()?.response?.body).toEqual(body);
				recordUpstreamExchange({
					request: { url: "https://backup.test", method: "POST", headers: {}, body: { model: "backup" } },
					response: { status_code: 200, headers: {} },
				});
				expect(getRecordedUpstreamErrorEvents()).toEqual([{ model: REQUEST.model, status_code: 200, body }]);
			});
		} finally {
			stub.mockRestore();
		}
	});

	it("同协议 Chat 直到流读完才确认成功，流内 429 按调度模型冷却且不重复发送", async () => {
		const only = account("only.json");
		const settled = jest.fn();
		const { bridge, scheduler } = harness([only], {
			planOverride: (context) => ({
				url: "https://upstream.test/chat",
				method: "POST",
				headers: {},
				body: context.upstreamBody,
				stream: true,
				protocol: "chat",
				model: "provider-renamed-model",
				onResponseSettled: settled,
			}),
		});
		let fail: () => void = () => undefined;
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				fail = () => {
					controller.enqueue(new TextEncoder().encode('data: {"error":{"status_code":429,"message":"rate limit"}}\n\n'));
					controller.close();
				};
			},
		});
		const stub = jest
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(stream, { headers: { "content-type": "text/event-stream" } }));
		try {
			const result = await bridge.execute({ ...REQUEST, stream: true });
			expect(settled).not.toHaveBeenCalled();
			fail();
			await expect(result.response.text()).rejects.toThrow("rate limit");
			expect(settled).toHaveBeenCalledTimes(1);
			expect(scheduler.cooldown("commandcode", only.id)).toMatchObject({ status: 429, model: REQUEST.model });
			await expect(bridge.execute(REQUEST)).rejects.toThrow("冷却中");
			expect(stub).toHaveBeenCalledTimes(1);
		} finally {
			stub.mockRestore();
		}
	});

	it("下游取消同协议流时关闭上游并释放计划，不能按 200 响应头提前恢复账号", async () => {
		jest.useFakeTimers();
		const only = account("only.json");
		const settled = jest.fn();
		const cancel = jest.fn();
		const { bridge, scheduler } = harness([only], {
			planOverride: (context) => ({
				url: "https://upstream.test/chat",
				method: "POST",
				headers: {},
				body: context.upstreamBody,
				stream: true,
				protocol: "chat",
				model: context.model,
				onResponseSettled: settled,
			}),
		});
		scheduler.markFailure("commandcode", only.id, 429, 1000, REQUEST.model);
		jest.setSystemTime(Date.now() + 1001);
		const stub = jest
			.spyOn(globalThis, "fetch")
			.mockResolvedValue(new Response(new ReadableStream({ cancel }), { headers: { "content-type": "text/event-stream" } }));
		try {
			const result = await bridge.execute({ ...REQUEST, stream: true });
			await result.response.body!.cancel();
			await jest.advanceTimersByTimeAsync(0);
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(settled).toHaveBeenCalledTimes(1);
			expect(scheduler.selectForRequest("commandcode", "", [only], () => true, { model: REQUEST.model }).account).toBeUndefined();
		} finally {
			stub.mockRestore();
			jest.useRealTimers();
		}
	});

	it("流式响应读完后只触发一次计划收尾", async () => {
		const only = account("commandcode-a.json");
		let settled = 0;
		const { bridge } = harness([only], {
			planOverride: (context) => ({
				url: "https://upstream.test/provider/v1/chat/completions",
				method: "POST",
				headers: { "content-type": "application/json" },
				body: context.upstreamBody,
				stream: true,
				protocol: "chat",
				model: context.model,
				onResponseSettled: () => {
					settled += 1;
				},
			}),
		});
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response('data: {"id":"chat-ok","choices":[]}\n\ndata: [DONE]\n\n', {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			})) as unknown as typeof fetch;
		try {
			const result = await bridge.execute({ ...REQUEST, stream: true });
			await result.response.text();
			expect(settled).toBe(1);
		} finally {
			globalThis.fetch = original;
		}
	});

	it("Responses 订阅流在 EOF 没有终态事件时失败并撤回账号成功判定", async () => {
		// 生产请求 0c854768：上游 HTTP 200 后只发到 response.created，随后 EOF。
		// 502/503 的最终错误由 Router 汇总；这里守住桥接层不能把该账号当成功清掉冷却。
		const only = account("commandcode-a.json");
		const { bridge, scheduler } = harness([only], {
			route: () => wireDialect("fake.responses", "responses"),
			planOverride: (context) => ({
				url: "https://upstream.test/provider/v1/responses",
				method: "POST",
				headers: { "content-type": "application/json" },
				body: context.upstreamBody,
				stream: true,
				protocol: "responses",
				model: context.model,
			}),
		});
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(
				'data: {"type":"response.created","sequence_number":0,"response":{"id":"resp_cut","status":"in_progress","output":[]}}\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			)) as unknown as typeof fetch;
		try {
			const result = await bridge.execute({
				...REQUEST,
				url: "litellm-subscription://commandcode/responses",
				body: { model: REQUEST.model, input: "hi", stream: true },
				stream: true,
			});
			await expect(result.response.text()).rejects.toThrow("未返回终态事件");
			expect(scheduler.cooldown("commandcode", only.id)).toMatchObject({
				status: 503,
				kind: "upstream",
				model: REQUEST.model,
			});
			expect(scheduler.cooldown("commandcode", only.id)!.until).toBeGreaterThan(Date.now());
			expect(bridge.lastError(only.id)).toMatchObject({
				status: 503,
				kind: "upstream",
				model: REQUEST.model,
				detail: expect.stringContaining("未返回终态事件"),
			});
		} finally {
			globalThis.fetch = original;
		}
	});

	it("Responses 订阅流以 response.completed 收尾时照常返回且不冷却账号", async () => {
		const only = account("commandcode-a.json");
		const { bridge, scheduler } = harness([only], {
			route: () => wireDialect("fake.responses", "responses"),
			planOverride: (context) => ({
				url: "https://upstream.test/provider/v1/responses",
				method: "POST",
				headers: { "content-type": "application/json" },
				body: context.upstreamBody,
				stream: true,
				protocol: "responses",
				model: context.model,
			}),
		});
		const original = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(
				'data: {"type":"response.completed","sequence_number":0,"response":{"id":"resp_ok","status":"completed","output":[]}}\n\n',
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			)) as unknown as typeof fetch;
		try {
			const result = await bridge.execute({
				...REQUEST,
				url: "litellm-subscription://commandcode/responses",
				body: { model: REQUEST.model, input: "hi", stream: true },
				stream: true,
			});
			await expect(result.response.text()).resolves.toContain("response.completed");
			expect(scheduler.cooldown("commandcode", only.id)).toBeUndefined();
			expect(bridge.lastError(only.id)).toBeUndefined();
		} finally {
			globalThis.fetch = original;
		}
	});
});

describe("订阅桥的 Claude Code 计费头策略", () => {
	const billing = {
		type: "text",
		text: "x-anthropic-billing-header: cc_version=2.1.290.561; cc_entrypoint=sdk-cli;",
	};
	const cached = {
		type: "text",
		text: "You are Claude Code.",
		cache_control: { type: "ephemeral" },
	};
	const messagesRequest = {
		...REQUEST,
		url: "litellm-subscription://commandcode/messages",
		body: {
			model: REQUEST.model,
			max_tokens: 32,
			system: [billing, cached],
			messages: [{ role: "user", content: "hi" }],
		},
	};

	/**
	 * 让假适配器用给定最终 URL 产生 messages 协议计划。
	 * @param url - 适配器解析后的真实出站 URL
	 */
	function messagesHarness(url: string) {
		return harness([account("commandcode-a.json")], {
			route: () => wireDialect("fake.messages", "messages"),
			planOverride: (context) => ({
				url: url,
				method: "POST",
				headers: { "content-type": "application/json" },
				body: context.upstreamBody,
				stream: false,
				protocol: "messages",
				model: context.model,
			}),
		});
	}

	it("非官方最终 URL 的 messages 订阅计划清除计费头并保留其它 system 块", async () => {
		const { bridge } = messagesHarness("https://relay.example/anthropic/v1/messages");
		const fetchStub = stubFetch([{ status: 200, body: { id: "msg-ok", type: "message" } }]);
		try {
			await bridge.execute(messagesRequest);
			const sent = fetchStub.calls[0]?.body as Record<string, unknown>;
			expect(sent["system"]).toEqual([cached]);
		} finally {
			fetchStub.restore();
		}
	});

	it("api.anthropic.com 的 messages 订阅计划保留计费头", async () => {
		const { bridge } = messagesHarness("https://api.anthropic.com/v1/messages?beta=true");
		const fetchStub = stubFetch([{ status: 200, body: { id: "msg-ok", type: "message" } }]);
		try {
			await bridge.execute(messagesRequest);
			const sent = fetchStub.calls[0]?.body as Record<string, unknown>;
			expect(sent["system"]).toEqual([billing, cached]);
		} finally {
			fetchStub.restore();
		}
	});
});
