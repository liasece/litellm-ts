import { parseRetryAfterSecondsDelegate, calculateBackoffDelegate } from "./RouterTestDelegates";
import { computeSleepBeforeRetry } from "./RouterExecutionBackoff";

describe("Router retry policy", () => {
	it("429 没有可达后备时，原部署重试走指数退避", () => {
		const sleep = computeSleepBeforeRetry({
			statusCode: 429,
			numRetries: 0,
			minTimeoutMs: 0,
			policyOverride: false,
			hasReachableFallback: () => false,
		});
		expect(sleep).toBeGreaterThanOrEqual(0.5);
		expect(sleep).toBeLessThan(1.25);
	});

	it("Retry-After 在可等待范围内时仍优先使用可达后备", () => {
		const args = { statusCode: 503, numRetries: 0, minTimeoutMs: 0, policyOverride: false, retryAfterHeader: "20" };
		expect(computeSleepBeforeRetry({ ...args, hasReachableFallback: () => true })).toBeUndefined();
		expect(computeSleepBeforeRetry({ ...args, hasReachableFallback: () => false })).toBeGreaterThanOrEqual(20);
	});

	describe("parseRetryAfterSeconds (60s cap)", () => {
		it("整数 <= 60s 接受", () => {
			expect(parseRetryAfterSecondsDelegate("30")).toBe(30);
		});

		it("整数 > 60s 返回 null (60s cap)", () => {
			expect(parseRetryAfterSecondsDelegate("120")).toBeNull();
		});

		it("DIFF-RT-RETRY-01: Retry-After: 0 返回 null (无效值，走指数退避)", () => {
			expect(parseRetryAfterSecondsDelegate("0")).toBeNull();
		});

		it("DIFF-RT-RETRY-01: Retry-After: 9999 远超 60s 上限返回 null", () => {
			expect(parseRetryAfterSecondsDelegate("9999")).toBeNull();
		});

		it("DIFF-RT-RETRY-01: Retry-After: 60 边界值 (恰好 60s) 接受", () => {
			expect(parseRetryAfterSecondsDelegate("60")).toBe(60);
		});

		it("DIFF-RT-RETRY-01: HTTP-date 格式（10s 后）解析后接受", () => {
			const future = new Date(Date.now() + 30_000);
			const httpDate = future.toUTCString();
			const r = parseRetryAfterSecondsDelegate(httpDate);
			expect(r).not.toBeNull();
			expect(r!).toBeGreaterThan(0);
			expect(r!).toBeLessThanOrEqual(60);
		});
	});
	describe("DIFF-RT-01: calculateBackoff max/min 顺序（floor 先于 cap）", () => {
		it("retry_after=10 + numRetries=0 → baseMs floor 到 10000ms (max(500,10000))", () => {
			// PY 顺序：sleep = 500*2^0 = 500; sleep = max(500, 10000) = 10000;
			//         sleep = min(10000, 8000) = 8000 (cap); + jitter
			// TS 旧版颠倒顺序 max 后 min，结果是 min(500, 8000) → 500 (错)
			// 修正后：baseMs 应该是 min(max(500, 10000), 8000) = 8000ms
			const r = calculateBackoffDelegate(0, 10);
			// sleep = 8.0 + jitter[0..0.75] = 8.0..8.75 秒
			expect(r).toBeGreaterThanOrEqual(8.0);
			expect(r).toBeLessThan(8.8);
		});

		it("retry_after=2 (min_timeoutMs=2000) 提升下限（floor）", () => {
			const r = calculateBackoffDelegate(0, 2);
			// baseMs = max(500, 2000) = 2000; min(2000, 8000) = 2000ms
			// sleep = 2.0 + jitter[0..0.75] = 2.0..2.75 秒
			expect(r).toBeGreaterThanOrEqual(2.0);
			expect(r).toBeLessThan(2.8);
		});
	});
});
