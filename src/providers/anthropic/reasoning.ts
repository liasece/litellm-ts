/**
 * 模型识别与思考预算
 *
 * Provider 在决定 thinking 参数和 beta 头之前，需要判断模型属于哪一代、
 * 是否长上下文、是否支持扩展 effort。这些判定只看模型名，不依赖请求上下文；
 * 与思考预算映射、provider 前缀剥离一起放在这里，避免请求组装里散落字符串比较。
 */

import { anthropicModelCapabilities } from "../compatibility/AnthropicThinkingCompatibility";
import {
	DEFAULT_REASONING_EFFORT_HIGH_THINKING_BUDGET,
	DEFAULT_REASONING_EFFORT_LOW_THINKING_BUDGET,
	DEFAULT_REASONING_EFFORT_MEDIUM_THINKING_BUDGET,
	DEFAULT_REASONING_EFFORT_MINIMAL_THINKING_BUDGET,
} from "./constants";
import type { AnthropicThinkingParam } from "./types";

/**
 * PY: get_llm_provider("provider/model") 返回给 provider 的 model 会剥离 provider 前缀。
 * @param model
 */
export function stripProviderPrefix(model: string): string {
	const slashIndex = model.indexOf("/");
	if (slashIndex !== -1) {
		return model.slice(slashIndex + 1);
	}
	return model;
}

/**
 * PY: Only Claude Opus 4.6, not Sonnet 4.6 (transformation.py:L179-L184)
 * @param model
 */
export function isOpus46Model(model: string): boolean {
	const lower = model.toLowerCase();
	return lower.includes("opus-4-6") || lower.includes("opus_4_6") || lower.includes("opus-4.6") || lower.includes("opus_4.6");
}

/**
 * DIFF-ANTH-03: 检测长上下文模型，对齐 PY `transformation.py:220-258 get_max_tokens_for_model`。
 * 触发条件：
 *   1. 模型名以 `-1m` / `_1m` 结尾（如 claude-sonnet-4-5-1m）
 *   2. 显式 context_window >= 1_000_000（通过 litellm_params 传入）
 * @param model
 * @param contextWindow - 可选，context window 上限
 */
export function isLongContextModel(model: string, contextWindow?: number): boolean {
	const lower = model.toLowerCase();
	if (lower.endsWith("-1m") || lower.endsWith("_1m") || lower.includes("-1m-") || lower.includes("_1m_")) {
		return true;
	}
	if (contextWindow !== undefined && contextWindow >= 1_000_000) {
		return true;
	}
	return false;
}

/**
 * 把校验过的 effort 映射成 Anthropic thinking 参数，Claude 4.6 走 adaptive。
 * @param reasoningEffort - 调用方传入的 effort
 * @param model - 上游模型名
 * @throws {Error} When the effort value has no thinking budget mapping
 */
export function mapReasoningEffort(reasoningEffort: string | undefined | null, model: string): AnthropicThinkingParam | undefined {
	if (reasoningEffort == null || reasoningEffort === "none") {
		return undefined;
	}
	if (isClaude46Model(model)) {
		return { type: "adaptive" };
	}
	switch (reasoningEffort) {
		case "low":
			return { type: "enabled", budget_tokens: DEFAULT_REASONING_EFFORT_LOW_THINKING_BUDGET };
		case "medium":
			return { type: "enabled", budget_tokens: DEFAULT_REASONING_EFFORT_MEDIUM_THINKING_BUDGET };
		case "high":
			return { type: "enabled", budget_tokens: DEFAULT_REASONING_EFFORT_HIGH_THINKING_BUDGET };
		case "xhigh":
		case "max":
			return { type: "enabled", budget_tokens: DEFAULT_REASONING_EFFORT_HIGH_THINKING_BUDGET };
		case "minimal":
			return { type: "enabled", budget_tokens: DEFAULT_REASONING_EFFORT_MINIMAL_THINKING_BUDGET };
		default:
			throw new Error(`Unmapped reasoning effort: ${reasoningEffort}`);
	}
}

/**
 * Qwen3.8 names its highest effort xhigh; normalize equivalent OpenAI values before building the Anthropic-compatible body.
 * @param reasoningEffort - Validated caller effort
 * @param model - Upstream model name
 */
export function normalizeReasoningEffortForModel(reasoningEffort: string, model: string): string {
	if (isQwen38Model(model) && (reasoningEffort === "high" || reasoningEffort === "max")) {
		return "xhigh";
	}
	return reasoningEffort;
}

function isQwen38Model(model: string): boolean {
	return model.toLowerCase().includes("qwen3.8");
}

function isClaude46Model(model: string): boolean {
	if (anthropicModelCapabilities(model)?.["supports_adaptive_thinking"] === true) {
		return true;
	}
	const lower = model.toLowerCase();
	return (
		lower.includes("opus-4-6") ||
		lower.includes("opus_4_6") ||
		lower.includes("opus-4.6") ||
		lower.includes("opus_4.6") ||
		lower.includes("sonnet-4-6") ||
		lower.includes("sonnet_4_6") ||
		lower.includes("sonnet-4.6") ||
		lower.includes("sonnet_4.6")
	);
}

/**
 * 判断模型是否支持 xhigh / max 两档扩展 effort。
 * @param model - 上游模型名
 */
export function supportsExtendedReasoningEffort(model: string): boolean {
	const lower = model.toLowerCase();
	return lower.includes("claude") || lower.includes("fable") || lower.includes("mythos") || isQwen38Model(model);
}
