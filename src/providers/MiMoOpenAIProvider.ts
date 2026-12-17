/**
 * MiMo OpenAI Provider - 国际 region（OpenAI 兼容协议）
 *
 * 对齐 PY `litellm/llms/openai_like/providers.json:22-23`：
 *   xiaomi_mimo.base_url = "https://api.xiaomimimo.com/v1"
 *   base_class = "openai_gpt"
 *   param_mappings.max_completion_tokens -> max_tokens
 *
 * 因此该 provider 继承 OpenAICompatProvider 并重写 param mapping：
 *   - 默认 api_base: https://api.xiaomimimo.com/v1
 *   - 重映射 max_completion_tokens -> max_tokens（移除 max_completion_tokens）
 *
 * 用法：
 *   - 中国 region 部署：model = "mimo-v2.5-pro" → 走 MiMoProvider（Anthropic 协议）
 *   - 国际 region 部署：model = "mimo-global" 或 model = "mimo-international" → 走 MiMoOpenAIProvider
 */
import type { Message } from "../types/openai";
import type { ProviderRequest } from "../types/provider";
import type { UpstreamRequestCompatibility } from "../types/upstreamCompatibility";
import { OpenAICompatProvider } from "./OpenAICompatProvider";
import { applyChatCompletionsCompatibility } from "./compatibility/ChatCompletionsCompatibility";

const MIMO_OPENAI_REQUEST_COMPATIBILITY: UpstreamRequestCompatibility = {
	chatCompletions: { mapMaxCompletionTokensToMaxTokens: true },
};

/**
 * MiMo 国际 region 提供商（OpenAI 兼容协议）
 */
export class MiMoOpenAIProvider extends OpenAICompatProvider {
	constructor(apiKey = "", apiBase = "https://api.xiaomimimo.com/v1") {
		super(apiKey, apiBase);
	}

	/** MiMo 国际区只启用 max_completion_tokens 的参数名兼容。 */
	upstreamRequestCompatibility(): UpstreamRequestCompatibility {
		return MIMO_OPENAI_REQUEST_COMPATIBILITY;
	}

	/**
	 * 对齐 PY param_mappings: max_completion_tokens -> max_tokens
	 * 透传前把 max_completion_tokens 改写为 max_tokens（MiMo 国际端点不支持 max_completion_tokens）
	 * @param model
	 * @param messages
	 * @param optionalParams
	 */
	override transformRequest(model: string, messages: Message[], optionalParams: Record<string, unknown>): ProviderRequest {
		const normalized = applyChatCompletionsCompatibility(messages, optionalParams, MIMO_OPENAI_REQUEST_COMPATIBILITY.chatCompletions);
		const mapped = normalized.optionalParams;
		// 与 GLMProvider 同步：deployment 上 litellm_params.api_key 优先
		const apiKey = (mapped["api_key"] as string | undefined) ?? this.apiKey;
		const prevApiKey = this.apiKey;
		if (apiKey) {
			this.apiKey = apiKey;
		}
		try {
			return super.transformRequest(model, normalized.messages, mapped);
		} finally {
			this.apiKey = prevApiKey;
		}
	}

	/**
	 * MiMo 标识符无需 provider 前缀剥离
	 * @param model
	 */
	override stripProviderPrefix(model: string): string {
		return model;
	}
}
