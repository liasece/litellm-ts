/**
 * usage 字段的共享归一：把各协议方言（chat / Anthropic / Responses）收敛成同一组 token 字段。
 *
 * 单独拆出来的理由：日志构建、响应计费与结算写入都要按同一口径读取 token（`input_tokens`
 * 与 `prompt_tokens`、cache 字段的不同命名），三处各写一遍必然漂移。这个方法没有任何依赖，
 * 作为叶子被三方共享，谁都不必为了复用而引入对方的模块。
 */

import { normalizeUsageTokens } from "../core/utils/usage";

/**
 * GAP: PY `_transform_response_api_usage_to_chat_usage` (cost_calculator.py:1147-1196)
 * 把 Anthropic/Responses API 的 `input_tokens` / `output_tokens` 字段统一转换到
 * Chat completions 的 `prompt_tokens` / `completion_tokens` 视图，并兜底 cache 字段。
 * TS 之前两端点各自转换 — 现集中到本入口，trackSpendLog / calculateAndSetCost 调用时统一。
 *
 * 接受任意 usage 形状（`prompt_tokens|input_tokens|completion_tokens|output_tokens|
 *   cache_creation_input_tokens|cache_read_input_tokens|prompt_tokens_details|input_tokens_details`）并返回
 * 归一后的字段。返回 undefined 表示无可识别字段（避免误报 0 spend）。
 * @param usage
 */
export function normalizeUsageForSpend(usage: Record<string, unknown> | undefined): ReturnType<typeof normalizeUsageTokens> {
	return normalizeUsageTokens(usage);
}

/**
 * 公开响应和结算必须扣除同一份推理用量。历史记录可能只在顶层保留详情。
 * @param usage - 上游用量
 * @param fallback - 旧记录的输出详情
 */
export function reasoningTokensForSpend(usage: Record<string, unknown> | undefined, fallback?: unknown): number {
	const details = usage?.["completion_tokens_details"] ?? usage?.["output_tokens_details"] ?? fallback;
	const tokens = details && typeof details === "object" && "reasoning_tokens" in details ? details.reasoning_tokens : undefined;
	return typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
}
