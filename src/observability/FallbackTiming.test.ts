import { performance } from "node:perf_hooks";
import type { Request } from "express";
import { beginFallbackTiming, runWithFallbackTiming, snapshotFallbackTiming } from "./FallbackTiming";
import { createRequestTrace, noteUpstreamFirstChunk, runWithRequestTrace } from "./RequestTrace";
import { markFirstContentFrame } from "../spend/FirstContentFrame";
import { runRecoveryProbe } from "../router/RecoveryRoute";
import { captureUpstreamExchange } from "../router/UpstreamExchange";
import { executeProviderRequest } from "../router/ProviderRequestExecutor";
import { buildSpendLogsMetadata } from "../spend/log/SpendLogBuilder";
import { projectSpendMetadata } from "../core/validation/SpendMetadataFields";
import { CallType, SpendLogStatus } from "../types/spend";

let now = 0;
const success = { stream: true, status: "success" };

function call() {
	return executeProviderRequest({
		url: "https://provider.invalid/private",
		method: "POST",
		headers: {},
		model: "internal",
		body: { prompt: "not for metrics" },
	});
}

function request() {
	return { body: { stream: true, model: "cheap" }, headers: {}, ip: "127.0.0.1", originalUrl: "/v1/messages" } as unknown as Request;
}

beforeEach(() => {
	now = 0;
	jest.spyOn(performance, "now").mockImplementation(() => now);
	jest.spyOn(globalThis, "fetch").mockImplementation(async () => {
		now += 7;
		return Response.json({ id: "ok" });
	});
});
afterEach(() => jest.restoreAllMocks());

it("同部署换号、流内失败、真实退避和本地跳过共同决定首字前的额外等待", async () => {
	await runWithRequestTrace(createRequestTrace("POST", "/v1/messages"), async () => {
		const req = request();
		const timing = beginFallbackTiming();
		jest.mocked(globalThis.fetch).mockImplementationOnce(async () => {
			now += 7;
			return Response.json({ error: "busy" }, { status: 429 });
		});
		await timing.run("primary", async () => {
			now += 5;
			await call();
			now += 3;
			await call();
			noteUpstreamFirstChunk();
		});
		// 流迭代器已离开 run；上游首块只有包络或暂存思考，还不能算首字。
		now += 13;
		timing.failure(503);
		await timing.backoff("primary", async () => {
			now += 40;
		});
		await expect(
			timing.run("pending", async () => {
				now += 4;
				throw new Error("local details");
			}),
		).rejects.toThrow("local details");
		timing.failure(429, false, "recovery_pending");
		timing.skip("cooling");
		await timing.run("last", call);
		now += 21;
		markFirstContentFrame(req);
		now += 1000;
		await beginFallbackTiming().run("after-answer", call);

		const context = {
			req: req,
			model: "cheap",
			callType: CallType.ACompletion,
			startTime: new Date(),
			endTime: new Date(),
			status: SpendLogStatus.Success,
		};
		const metadata = buildSpendLogsMetadata(context);
		const projected = projectSpendMetadata({ ...metadata }, { include: [] });
		expect(projected.fallback_timing).toEqual({
			ttft_overhead_ms: 74,
			attempts: [
				{ model: "primary", outcome: "failure", start_ms: 5, duration_ms: 7, headers_ms: 7, status_code: 429 },
				{ model: "primary", outcome: "failure", start_ms: 15, duration_ms: 20, headers_ms: 7, status_code: 503 },
				{ model: "primary", outcome: "skipped", start_ms: 35, duration_ms: 40, reason: "retry_backoff" },
				{ model: "pending", outcome: "skipped", start_ms: 75, duration_ms: 4, reason: "recovery_pending" },
				{ model: "cooling", outcome: "skipped", start_ms: 79, duration_ms: 0, reason: "no_available_deployment" },
				{ model: "last", outcome: "success", start_ms: 79, duration_ms: 28, headers_ms: 7, status_code: 200 },
			],
		});
		expect(buildSpendLogsMetadata({ ...context, disableAmbientUpstreamContext: true }).fallback_timing).toBeUndefined();
		expect(buildSpendLogsMetadata({ ...context, status: SpendLogStatus.Failure }).fallback_timing?.ttft_overhead_ms).toBeUndefined();
	});
});

it("先交付思考再重播时仍记录后来外呼，但不能回填首内容前的额外等待", async () => {
	await runWithFallbackTiming(now, async () => {
		const timing = beginFallbackTiming();
		await timing.run("thinking", call);
		now += 11;
		markFirstContentFrame(request());
		now += 40;
		timing.failure(429);
		timing.skip("cooling");
		await timing.run("recovery", call);
		now += 30;
		expect(snapshotFallbackTiming(success)).toEqual({
			ttft_overhead_ms: 0,
			first_content_ms: 18,
			attempts: [
				{ model: "thinking", outcome: "failure", status_code: 429, start_ms: 0, headers_ms: 7, duration_ms: 58 },
				{ model: "cooling", outcome: "skipped", start_ms: 58, duration_ms: 0, reason: "no_available_deployment" },
				{ model: "recovery", outcome: "success", status_code: 200, start_ms: 58, headers_ms: 7, duration_ms: 37 },
			],
		});
	});
});

it("不同工具轮次、后台探测与内置能力不能被算作同一次选路的失败尝试", async () => {
	await runWithRequestTrace(createRequestTrace("POST", "/v1/responses"), async () => {
		await beginFallbackTiming().run("previous-round", call);
		now += 2000;
		const timing = beginFallbackTiming();
		await timing.run("actual", async () => {
			await runRecoveryProbe(call);
			await captureUpstreamExchange(() => beginFallbackTiming().run("internal", call));
			await call();
		});
		expect(snapshotFallbackTiming(success)?.ttft_overhead_ms).toBeUndefined();
		markFirstContentFrame(request());
		expect(snapshotFallbackTiming(success)).toEqual({
			ttft_overhead_ms: 0,
			attempts: [{ model: "actual", outcome: "success", start_ms: 2021, duration_ms: 7, headers_ms: 7, status_code: 200 }],
		});
		expect(snapshotFallbackTiming({ ...success, stream: false })?.ttft_overhead_ms).toBeUndefined();
	});
});

it("本地序列化失败没有外呼，后续取消也不能覆盖此前失败或制造首字样本", async () => {
	await runWithFallbackTiming(now, async () => {
		const timing = beginFallbackTiming();
		await expect(
			timing.run("encoding", () =>
				executeProviderRequest({
					url: "https://provider.invalid",
					method: "POST",
					headers: {},
					body: { invalid: BigInt(1) },
					model: "test",
				}),
			),
		).rejects.toThrow();
		await timing.run("aborted", call);
		timing.failure(undefined, true);
		timing.failure(503);
		expect(globalThis.fetch).toHaveBeenCalledTimes(1);
		expect(snapshotFallbackTiming({ stream: true, status: "aborted" })).toEqual({
			attempts: [
				{ model: "encoding", outcome: "skipped", start_ms: 0, duration_ms: 0, reason: "local_failure" },
				{ model: "aborted", outcome: "aborted", start_ms: 0, duration_ms: 7, headers_ms: 7, status_code: 200 },
			],
		});
	});
});

it("截断中间记录仍能按首笔外呼与最后一次成功的起点计算增量", async () => {
	await runWithFallbackTiming(now, async () => {
		const timing = beginFallbackTiming();
		timing.skip("initial");
		for (let i = 0; i < 40; i++) {
			await timing.run("attempt-" + i, call);
			timing.failure(503);
		}
		await timing.run("final", call);
		markFirstContentFrame(request());
		const snapshot = snapshotFallbackTiming(success);
		expect(snapshot).toMatchObject({ truncated: true, ttft_overhead_ms: 280 });
		expect(snapshot?.attempts).toHaveLength(32);
		expect(snapshot?.attempts[0]?.model).toBe("initial");
		expect(snapshot?.attempts.at(-1)?.model).toBe("final");
	});
});
