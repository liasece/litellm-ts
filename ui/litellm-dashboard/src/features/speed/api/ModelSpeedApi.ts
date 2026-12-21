import { z } from "zod";
import { requestJson } from "../../platform/api/HttpApiClient";
// avg_ttft / p50_ttft 是后加的字段：旧服务端或缓存响应里没有它们，用 nullish 归一成 null，
// 图表据此只画 TPS 曲线，而不是因为解析失败让整页报错或把缺失画成 0 秒。
// 部分旧响应只有中位数，不能据此推断请求分布。
const quantiles = z
	.array(z.number().finite().nonnegative())
	.length(11)
	.refine((values) => values.every((v, i) => i === 0 || v >= values[i - 1]))
	.nullish()
	.transform((values) => values ?? undefined);
const boundary = z.number().finite().nonnegative().optional();
const point = z.object({
	bucket: z.string(),
	tps_quantiles: quantiles,
	ttft_quantiles: quantiles,
	p01_tps: boundary,
	p99_tps: boundary,
	p01_ttft: boundary,
	p99_ttft: boundary,
	avg_tps: z.number().finite(),
	p50_tps: z.number().finite(),
	avg_ttft: z
		.number()
		.finite()
		.nullish()
		.transform((value) => value ?? null),
	p50_ttft: z
		.number()
		.finite()
		.nullish()
		.transform((value) => value ?? null),
	requests: z.number(),
});
const report = z
	.object({
		start_date: z.string(),
		end_date: z.string(),
		bucket: z.enum(["hour", "day"]),
		timezone: z.string(),
		min_output_tokens: z.number(),
		min_generation_window_ms: z.number(),
		min_bucket_requests: z.number(),
		buckets: z.array(z.string()),
		models: z.array(
			z.object({
				model: z.string(),
				provider: z.string(),
				calls: z.number(),
				requests: z.number(),
				avg_tps: z.number().finite(),
				p50_tps: z.number().finite(),
				avg_ttft: z
					.number()
					.finite()
					.nullish()
					.transform((value) => value ?? null),
				p50_ttft: z
					.number()
					.finite()
					.nullish()
					.transform((value) => value ?? null),
				points: z.array(point),
			}),
		),
		models_without_speed: z.array(z.object({ model: z.string(), provider: z.string(), calls: z.number() })),
	})
	.passthrough();
export function modelSpeed(query: { startDate: string; endDate: string; timezone: string }, signal?: AbortSignal) {
	const search = new URLSearchParams({ start_date: query.startDate, end_date: query.endDate, timezone: query.timezone });
	return requestJson("/global/model_speed?" + search, { signal, headers: { "Content-Type": "application/json" } }, (data) =>
		report.parse(data),
	);
}
