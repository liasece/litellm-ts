import { fallbackTimingView, formatAttemptTime } from "./LogDetailsFallbackTimingLogic";
import { mergeLogDetails } from "./LogDetailsMergeLogic";
import type { LogEntry } from "../support/LogsModels";

const row: LogEntry = {
	request_id: "sample",
	stream: true,
	status: "success",
	startTime: "2026-12-01T00:00:00Z",
	completionStartTime: "2026-12-01T00:00:02Z",
	metadata: { status: "success", fallback_models: ["a", "b"] },
};
const timing = {
	ttft_overhead_ms: 800,
	attempts: [
		{ model: "a", start_ms: 100, duration_ms: 400, outcome: "failure", status_code: 429, headers_ms: 390 },
		{ model: "a", start_ms: 500, duration_ms: 300, outcome: "skipped", reason: "retry_backoff" },
		{ model: "a", start_ms: 805, duration_ms: 0, outcome: "skipped", reason: "recovery_pending" },
		{ model: "b", start_ms: 900, duration_ms: 1100, outcome: "success", status_code: 200, headers_ms: 250 },
	],
};
function details(value: unknown, overrides: Partial<LogEntry> = {}) {
	return mergeLogDetails({ ...row, ...overrides }, { metadata: { fallback_timing: value } })!;
}

describe("日志详情回退计时", () => {
	it("合并完成态详情时保留列表路由。额外等待直接使用首末外呼起点差，退避与未发出的请求分开呈现", () => {
		const merged = details(timing);
		expect(merged.metadata?.fallback_models).toEqual(["a", "b"]);
		expect(merged.metadata?.status).toBe("success");
		const view = fallbackTimingView(merged);
		expect(view).toMatchObject({ overhead: 800, share: 40, ttft: 2000 });
		expect(view?.attempts[0]).toMatchObject({ headers: "390 ms", status: 429, width: 20 });
		expect(view?.attempts[1]).toMatchObject({ duration: "300 ms", headers: null, tone: "backoff", width: 15 });
		expect(view?.attempts[2]).toMatchObject({ duration: null, headers: null, status: null, width: 0 });
		expect(view?.attempts[3]).toMatchObject({ left: 45, width: 55 });
	});
	it("旧记录和不完整数据不伪造零耗时，零开销直连仍能展开看响应头", () => {
		expect(fallbackTimingView(row)).toBeNull();
		expect(fallbackTimingView(details({ attempts: [{}] }))).toBeNull();
		expect(fallbackTimingView(details({ ttft_overhead_ms: 0, attempts: timing.attempts.slice(-1) }))).toMatchObject({
			overhead: 0,
			share: 0,
			expanded: false,
		});
		expect(formatAttemptTime(0)).toBe("0 ms");
	});
	it("非流式和未测得最终成功时间的请求只展示尝试明细，截断记录保留缺口", () => {
		expect(fallbackTimingView(details(timing, { stream: false }))).toMatchObject({ overhead: null, share: null, ttft: null });
		expect(
			fallbackTimingView(details({ attempts: timing.attempts.slice(0, 1), truncated: true }, { status: "failure" })),
		).toMatchObject({ overhead: null, share: null, truncated: true });
	});
	it("先收到思考再换路时，后续尝试仍展示且不计入首字等待", () => {
		const view = fallbackTimingView(
			details({ ...timing, first_content_ms: 250, ttft_overhead_ms: 0 }, { completionStartTime: "2026-12-01T00:00:00.250Z" }),
		);
		expect(view).toMatchObject({ postContent: true, overhead: 0, share: 0, expanded: true });
		expect(view?.attempts.at(-1)?.model).toBe("b");
	});
	it("时钟差异导致额外等待大于首字时长时不展示百分比", () => {
		expect(fallbackTimingView(details({ ...timing, ttft_overhead_ms: 2001 }))).toMatchObject({ overhead: 2001, share: null });
	});
});
