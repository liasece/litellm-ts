import { z } from "zod";
import { t } from "@/features/platform/i18n/Locale";
import type { LogEntry } from "../support/LogsModels";
import { ttftMs } from "./LogsPresentationLogic";

const milliseconds = z.number().nonnegative();
const attemptSchema = z.object({
	model: z.string(),
	start_ms: milliseconds,
	duration_ms: milliseconds,
	outcome: z.enum(["success", "failure", "aborted", "skipped"]),
	status_code: z.number().int().nullish(),
	headers_ms: milliseconds.nullish(),
	reason: z.string().nullish(),
});
const timingSchema = z.object({
	ttft_overhead_ms: milliseconds.nullish(),
	first_content_ms: milliseconds.nullish(),
	attempts: z.array(attemptSchema).min(1),
	truncated: z.boolean().optional(),
});

type Attempt = z.infer<typeof attemptSchema>;
function attemptResult(attempt: Attempt) {
	switch (attempt.outcome) {
		case "success":
			return t("Success");
		case "failure":
			return t("Failed");
		case "aborted":
			return t("Aborted");
		case "skipped":
			switch (attempt.reason) {
				case "retry_backoff":
					return t("Retry backoff");
				case "recovery_pending":
					return t("Awaiting recovery");
				case "no_available_deployment":
					return t("No available deployment");
				case "local_failure":
					return t("Local failure");
				default:
					return t("Skipped locally");
			}
	}
}

export function formatAttemptTime(ms: number): string {
	if (ms >= 1000) return (ms / 1000).toFixed(3) + " s";
	if (ms > 0 && ms < 0.1) return "< 0.1 ms";
	return Number(ms.toFixed(1)) + " ms";
}

/** 以服务端记录的串行区间为准。跳转次数、失败耗时之和都无法还原退避、跳过和重试之间的间隔。 */
export function fallbackTimingView(log: LogEntry) {
	const parsed = timingSchema.safeParse(log.metadata?.fallback_timing);
	if (!parsed.success) return null;
	const { attempts, truncated, ttft_overhead_ms } = parsed.data;
	const ttft = ttftMs(log);
	const overhead = log.stream === false || attempts.at(-1)?.outcome !== "success" ? null : (ttft_overhead_ms ?? null);
	const share = ttft !== null && ttft > 0 && overhead !== null && overhead <= ttft ? Math.round((overhead / ttft) * 100) : null;
	const extent = Math.max(1, ...attempts.map((a) => a.start_ms + a.duration_ms));
	return {
		overhead,
		postContent: parsed.data.first_content_ms != null,
		expanded: attempts.length > 1 || attempts[0].outcome !== "success",
		ttft,
		share,
		truncated,
		attempts: attempts.map((attempt) => {
			const network = attempt.outcome !== "skipped";
			const backoff = attempt.reason === "retry_backoff";
			const timed = network || backoff;
			return {
				model: attempt.model,
				start: formatAttemptTime(attempt.start_ms),
				duration: timed ? formatAttemptTime(attempt.duration_ms) : null,
				headers: network && attempt.headers_ms != null ? formatAttemptTime(attempt.headers_ms) : null,
				status: network ? attempt.status_code : null,
				result: attemptResult(attempt),
				tone: backoff ? "backoff" : attempt.outcome,
				left: (100 * attempt.start_ms) / extent,
				width: timed ? (100 * attempt.duration_ms) / extent : 0,
			};
		}),
	};
}
