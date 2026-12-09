import { appendModelResolutionTrace, appendRoutingTrace } from "./ModelResolutionTrace";
import {
	captureUpstreamExchange,
	createPublishedModelResolutionTrace,
	getRecordedModelResolutionTrace,
	getRecordedUpstreamErrors,
	getRecordedUpstreamExchange,
	getRecordedUpstreamIdentity,
	observeUpstreamExchange,
	publishModelResolutionTrace,
	recordUpstreamExchange,
	recordUpstreamIdentity,
	runWithUpstreamExchangeScope,
} from "./UpstreamExchange";
import type { UpstreamLogContext } from "../types/upstreamLog";

function context(url: string): UpstreamLogContext {
	return {
		request: { url: url, method: "POST", headers: {}, body: { model: "provider-model" } },
		response: { status_code: 200, headers: {}, body: { ok: true } },
	};
}

function upstreamError(url: string, status_code: number, body: unknown): UpstreamLogContext {
	return {
		request: { url: url, method: "POST", headers: {}, body: { model: "provider-model" } },
		response: { status_code: status_code, headers: {}, body: body },
	};
}

describe("upstream exchange channel", () => {
	test("重建结果对象的中间层不影响已记录的上游交换", async () => {
		const outer = context("https://provider.example/v1/chat/completions");

		await runWithUpstreamExchangeScope(async () => {
			recordUpstreamExchange(outer);
			// 这些正是历史上把 Symbol 弄丢的重建方式：能力循环累积、对象展开、entries 复制。
			const rebuilt = { ...{ id: "chatcmpl-1", choices: [] } };
			const entriesCopy = Object.fromEntries(Object.entries({ id: "chatcmpl-2" }));

			expect(getRecordedUpstreamExchange()).toBe(outer);
			expect(rebuilt).not.toHaveProperty("upstream");
			expect(entriesCopy).not.toHaveProperty("upstream");
			expect(getRecordedUpstreamExchange()?.request.url).toBe("https://provider.example/v1/chat/completions");
		});
	});

	test("worker 子作用域记录自己的上游交换且不覆盖外层", async () => {
		const outer = context("https://provider.example/v1/responses");
		const worker = context("https://api.deepseek.com/chat/completions");

		await runWithUpstreamExchangeScope(async () => {
			recordUpstreamExchange(outer);

			const captured = await captureUpstreamExchange(async () => {
				recordUpstreamExchange(worker);
				return "worker-result";
			});

			expect(captured.result).toBe("worker-result");
			expect(captured.context).toBe(worker);
			expect(getRecordedUpstreamExchange()).toBe(outer);
		});
	});

	test("上游交换上下文合并当前 key 指纹与账号，切换尝试时移除旧账号", async () => {
		await runWithUpstreamExchangeScope(async () => {
			recordUpstreamIdentity({
				keyHash: "a".repeat(64),
				account: { kind: "credential", id: "credential-a", provider: "openai" },
			});
			recordUpstreamExchange(context("https://provider.example/v1/chat/completions"));
			expect(getRecordedUpstreamExchange()).toMatchObject({
				upstreamKeyHash: "a".repeat(64),
				upstreamAccount: { kind: "credential", id: "credential-a", provider: "openai" },
			});

			// fallback 到另一个没有账号归属的 key：不能沿用上一账号。
			recordUpstreamIdentity({ keyHash: "b".repeat(64) });
			recordUpstreamExchange(context("https://provider.example/v1/chat/completions"));
			expect(getRecordedUpstreamExchange()).toMatchObject({ upstreamKeyHash: "b".repeat(64) });
			expect(getRecordedUpstreamExchange()).not.toHaveProperty("upstreamAccount");

			recordUpstreamIdentity(undefined);
			recordUpstreamExchange(context("https://provider.example/v1/chat/completions"));
			expect(getRecordedUpstreamExchange()).not.toHaveProperty("upstreamKeyHash");
		});
	});

	test("没有作用域时记录被忽略且读取为空", () => {
		recordUpstreamExchange(context("https://provider.example/v1/chat/completions"));
		expect(getRecordedUpstreamExchange()).toBeUndefined();
	});

	test("轨迹每推进一次就通知观察者，纯 alias 与 fallback 决策都不需要上游交换", () => {
		const seen: Array<{ models: readonly string[]; depth: number; routing: number; hasContext: boolean }> = [];
		runWithUpstreamExchangeScope(() => {
			observeUpstreamExchange((latest) => {
				const trace = getRecordedModelResolutionTrace();
				seen.push({
					models: [...(trace?.fallbackModels ?? [])],
					depth: trace?.fallbackDepth ?? -1,
					routing: trace?.routingTrace.length ?? -1,
					hasContext: latest !== undefined,
				});
			});

			// endpoint 的 fallback 循环：建立请求作用域时创建并发布轨迹，不再等 Router 发布。
			const trace = createPublishedModelResolutionTrace();
			// 纯 alias 展开：只有解析轨迹，没有任何上游交换。修复前这里观察者一次都不会被调用，
			// 在途行因此一直停在客户端请求的别名上。轨迹推进必须自己重新发布，
			// 与端点一致的写法是 append 之后紧跟 publishModelResolutionTrace。
			appendModelResolutionTrace(trace, 0, {
				inputModel: "qwen3.8-27b",
				resolvedModel: "anthropic/vllm-qwen3.8-27b",
				resolutionPath: ["qwen3.8-27b", "anthropic/vllm-qwen3.8-27b"],
			});
			publishModelResolutionTrace(trace);
			recordUpstreamExchange(context("https://provider.example/v1/chat/completions"));

			// 首个上游失败后推进 fallback：追加第二项并记录决策，同样没有新的交换。
			appendModelResolutionTrace(trace, 1, {
				inputModel: "minimax-latest-anthropic",
				resolvedModel: "minimax/MiniMax-M3.1-Flash",
				resolutionPath: ["minimax-latest-anthropic", "minimax/MiniMax-M3.1-Flash"],
			});
			appendRoutingTrace(trace, {
				fromModel: "qwen3.8-27b",
				toResolution: {
					inputModel: "minimax-latest-anthropic",
					resolvedModel: "minimax/MiniMax-M3.1-Flash",
					resolutionPath: ["minimax-latest-anthropic", "minimax/MiniMax-M3.1-Flash"],
				},
				routingType: "general_fallback",
				error: new TypeError("fetch failed"),
			});
			publishModelResolutionTrace(trace);
			recordUpstreamExchange(context("https://provider.example/v1/chat/completions"));
		});

		expect(seen).toEqual([
			// 创建即发布：此时还没有解析结果，观察者收到的是「没有交换」的 undefined。
			{ models: [], depth: 0, routing: 0, hasContext: false },
			// 纯 alias 展开，同样没有交换。
			{ models: ["qwen3.8-27b"], depth: 0, routing: 0, hasContext: false },
			// 第一次真实交换。
			{ models: ["qwen3.8-27b"], depth: 0, routing: 0, hasContext: true },
			// fallback 决策：此时通道里还留着上一次（失败）的交换，观察者据此既能保留
			// provider / model_id 的既有归因，又能看到刚刚推进的解析进度。
			{ models: ["qwen3.8-27b", "minimax/MiniMax-M3.1-Flash"], depth: 1, routing: 1, hasContext: true },
			// 第二次真实交换。
			{ models: ["qwen3.8-27b", "minimax/MiniMax-M3.1-Flash"], depth: 1, routing: 1, hasContext: true },
		]);
	});

	test("只换上游账号、没有新交换时观察者也会收到通知", () => {
		const seen: Array<{ exchanges: number; account: string | undefined }> = [];
		runWithUpstreamExchangeScope(() => {
			let exchanges = 0;
			observeUpstreamExchange(() => {
				seen.push({ exchanges: exchanges, account: getRecordedUpstreamIdentity()?.account?.id });
			});

			// 订阅桥接层在换号重试前显式清空身份，随后用新账号重新规划：两次都改变了
			// 「这条请求挂在哪个账号上」，修复前都不会通知观察者，在途行只能挂着旧账号。
			recordUpstreamIdentity(undefined);
			recordUpstreamIdentity({
				keyHash: "a".repeat(64),
				account: { kind: "subscription", id: "account-1", provider: "opencode-go" },
			});
			recordUpstreamIdentity(undefined);
			// 这一段刻意没有 recordUpstreamExchange：通知必须来自身份变化本身。
			expect(exchanges).toBe(0);
		});

		expect(seen).toEqual([
			{ exchanges: 0, account: undefined },
			{ exchanges: 0, account: "account-1" },
			{ exchanges: 0, account: undefined },
		]);
	});

	test("不在请求作用域内创建轨迹时只返回容器", () => {
		const trace = createPublishedModelResolutionTrace();

		expect(trace.fallbackModels).toEqual([]);
		expect(getRecordedModelResolutionTrace()).toBeUndefined();
	});

	test("重试与 fallback 的上游错误按发生顺序累积，成功交换与重复错误不进入列表", () => {
		runWithUpstreamExchangeScope(() => {
			recordUpstreamExchange(
				upstreamError("https://provider.example/a", 429, { error: { type: "server_error", message: "overloaded" } }),
			);
			recordUpstreamExchange(
				upstreamError("https://provider.example/b", 500, { error: { type: "server_error", message: "bad gateway" } }),
			);
			recordUpstreamExchange(context("https://provider.example/ok"));
			// 同一 URL/状态/类别/文案只算一次，避免重试风暴把日志详情刷屏。
			recordUpstreamExchange(
				upstreamError("https://provider.example/a", 429, { error: { type: "server_error", message: "overloaded" } }),
			);

			expect(getRecordedUpstreamErrors()).toEqual([
				{ url: "https://provider.example/a", status_code: 429, type: "server_error", message: "overloaded" },
				{ url: "https://provider.example/b", status_code: 500, type: "server_error", message: "bad gateway" },
			]);
		});
	});

	test("上游错误体为 JSON 字符串或标量错误时也能提取可读文案", () => {
		runWithUpstreamExchangeScope(() => {
			recordUpstreamExchange(
				upstreamError("https://provider.example/a", 429, '{"error":{"type":"rate_limit","message":"quota exceeded"}}'),
			);
			recordUpstreamExchange(upstreamError("https://provider.example/b", 502, { error: "upstream unavailable" }));

			expect(getRecordedUpstreamErrors()).toEqual([
				{ url: "https://provider.example/a", status_code: 429, type: "rate_limit", message: "quota exceeded" },
				{ url: "https://provider.example/b", status_code: 502, type: "upstream_error", message: "upstream unavailable" },
			]);
		});
	});

	test("不同请求作用域的上游错误互不串扰，返回值修改不影响后续读取", () => {
		runWithUpstreamExchangeScope(() => {
			recordUpstreamExchange(upstreamError("https://provider.example/a", 500, { error: { message: "failed" } }));
			expect(getRecordedUpstreamErrors()).toHaveLength(1);
		});
		runWithUpstreamExchangeScope(() => {
			const errors = getRecordedUpstreamErrors();
			expect(errors).toEqual([]);
			errors.push({ url: "x", status_code: 500, type: "x", message: "x" });
			expect(getRecordedUpstreamErrors()).toEqual([]);
		});
	});
});
