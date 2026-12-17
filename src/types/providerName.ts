/**
 * 从模型名解析 provider 前缀。
 *
 * 这是纯字符串规则，被路由（解析 deployment 的 provider）、记账（写 custom_llm_provider）
 * 与 Provider 注册表共同使用。放在 router 里会让它们都反向依赖路由层，放在 providers
 * 里又让 router 依赖 providers；规则本身不认识任何一方，所以放在叶子。
 */

import { LlmProviders } from "./provider";

/**
 * 订阅 Provider 的名字与账号来源。
 *
 * 放在叶子是因为路由、记账与界面契约都要判断「这个 provider 是不是订阅」，而
 * subscriptions 模块会 import 路由与仓储；把这张表留在那里，任何判断都得反向依赖
 * 订阅运行时。运行时的账号、调度与适配器仍全部在 subscriptions。
 */
export const SUBSCRIPTION_PROVIDERS = {
	[LlmProviders.CodexSubscription]: { name: "Codex Subscription", source: "codex" },
	[LlmProviders.CommandCode]: { name: "CommandCode", source: "commandcode" },
	[LlmProviders.OpenCodeGo]: { name: "OpenCode Go", source: "opencode-go" },
	[LlmProviders.KimiSubscription]: { name: "Kimi Subscription", source: "kimi" },
	[LlmProviders.ClaudeSubscription]: { name: "Claude Subscription", source: "claude" },
	[LlmProviders.AntigravitySubscription]: { name: "Antigravity Subscription", source: "antigravity" },
	[LlmProviders.XaiSubscription]: { name: "xAI Subscription", source: "xai" },
	[LlmProviders.DevecoCode]: { name: "DevEco Code", source: "deveco" },
	[LlmProviders.OpenKodo]: { name: "OpenKodo", source: "openkodo" },
} as const;

/** Public subscription provider slug. */
export type SubscriptionProvider = keyof typeof SUBSCRIPTION_PROVIDERS;

/**
 * @param value
 */
export function isSubscriptionProvider(value: unknown): value is SubscriptionProvider {
	return typeof value === "string" && Object.hasOwn(SUBSCRIPTION_PROVIDERS, value);
}

/** 模型前缀 → provider；顺序即优先级，先命中先返回。 */
export const PREFIX_TO_PROVIDER: ReadonlyArray<{ prefixes: readonly string[]; provider: LlmProviders }> = [
	{ prefixes: ["claude-", "anthropic/"], provider: LlmProviders.Anthropic },
	{ prefixes: ["deepseek/", "deepseek-"], provider: LlmProviders.DeepSeek },
	{ prefixes: ["minimax/", "minimax-"], provider: LlmProviders.MiniMax },
	{ prefixes: ["glm/", "glm-", "chatglm-"], provider: LlmProviders.GLM },
	{ prefixes: ["mimo/", "mimo-"], provider: LlmProviders.MiMo },
	// Gemini 模型常直接以 gemini-… 出现；显式 custom_llm_provider 仍优先。
	{ prefixes: ["gemini/", "gemini-"], provider: LlmProviders.Gemini },
	{ prefixes: ["vllm/", "vllm-"], provider: LlmProviders.VLLM },
	{ prefixes: ["gpt/", "gpt-", "o1/", "o1-", "o3/", "o3-"], provider: LlmProviders.OpenAI },
];

/**
 * 从模型名中解析 provider 名称。
 *
 * 优先级：显式 "provider/model" 形式取 "/" 前缀；否则按前缀表匹配；都不中时按 OpenAI 处理。
 * @param model - 模型名
 */
export function parseProviderName(model: string): string {
	const slashIndex = model.indexOf("/");
	if (slashIndex !== -1) {
		return model.slice(0, slashIndex);
	}
	const lower = model.toLowerCase();
	// mimo-global / mimo-international 走国际 region，优先于普通 mimo。
	if (lower.includes("mimo-global") || lower.includes("mimo-international")) {
		return LlmProviders.MiMoGlobal;
	}
	for (const { prefixes, provider } of PREFIX_TO_PROVIDER) {
		for (const prefix of prefixes) {
			if (lower.startsWith(prefix)) {
				return provider;
			}
		}
	}
	return LlmProviders.OpenAI;
}
