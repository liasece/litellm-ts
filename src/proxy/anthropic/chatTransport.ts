/**
 * Anthropic Messages → Chat Completions 的直连翻译通道。
 *
 * `/v1/messages` 的原生路径把 Anthropic 请求体直接透传给说 Messages 协议的上游。
 * 但只有 OpenAI 兼容 Chat Completions 的部署无法消费
 * Anthropic 的内容块：上游模板遇到 `thinking` 之类的 part 会直接 400。这里用
 * `src/protocol` 已有的 messages→chat 转换器完成请求、非流式响应与 SSE 流两个
 * 方向的翻译，并保持与 Chat 直连路径相同的口径（响应改写、输出上限限缩、脱敏、
 * 超时与上游日志上下文）。
 *
 * 它只服务 `messagesProtocol === "chat"` 的 attempt；原生 Messages 出口和订阅桥
 * 不经过这里，也不改变任何路由候选。
 */

import { currentRequestTrace } from "../../observability/RequestTrace";
import type { Message } from "../../types/openai";
import type { ProviderRequest } from "../../types/provider";
import type { ProtocolEvent, TranslationContext } from "../../protocol/types";
import type { UpstreamLogContext } from "../../types/upstreamLog";
import { createStreamTranslator, translateRequest, translateResponse } from "../../protocol/translate";
import { encodeSseEvent } from "../../protocol/sse";
import { redactConfiguredSecrets } from "../../core/api/redactConfiguredSecrets";
import { applyPrivacyMaskingToUpstream } from "../../privacy/PrivacyDispatch";
import { privacyScopeTargetOf } from "../../privacy/PrivacyScope";
import { clampDeploymentOutputLimit } from "../../router/OutputLimitClamp";
import { checkReasoningResponse, guardReasoningStream } from "../../router/ReasoningRepetition";
import { resolveDeploymentProvider } from "../../router/RouterSpendInfo";
import { streamErrorPayloadMessage } from "../../router/StreamErrorPayload";
import { recordUpstreamStreamError } from "../../router/UpstreamExchange";
import { classifyProviderStreamEvent } from "../../core/api/providerErrorPolicy";
import { attachProviderFailure } from "../../core/api/ProviderFailure";
import { describeUpstreamErrorBody, executeProviderRequest } from "../../router/ProviderRequestExecutor";
import { createUpstreamLogContext } from "../../router/UpstreamLogContext";
import { countInputTokens } from "../../core/utils/inputTokens";
import { ProviderUpstreamError, type UpstreamAttempt } from "../AnthropicUpstreamDispatch";

/** 一次 Chat 翻译执行需要的请求身份信息。 */
export interface AnthropicChatRequestContext {
	/** 客户端请求里的模型名；翻译响应时写回，避免泄露上游模型名。 */
	readonly requestedModel: string;
	/** 调用方在请求体里透传的 api_key；deployment 没有自带密钥时按 buildUpstreamAttempt 的同一顺序兜底。 */
	readonly requestApiKey?: string;
	/** 调用方透传的 anthropic-version；只用于构造 provider 参数，不会写进 Chat 请求体。 */
	readonly requestAnthropicVersion?: string;
}

/**
 * qwen4 官方档位到早期本地模板可接受档位的映射。
 *
 * qwen4-35b-a3b 的 Chat API 声明支持 minimal/low/medium/high/xhigh/max/none 并
 * 自行收敛，但早期本地部署的 chat_template 直接拒绝这 4 个之外的字符串；Claude
 * Code 的 effortLevel=medium 因此会收到 400。映射按 Qwen 官方等价关系折叠，
 * none/off 交给模板的 off 分支关闭思考。
 */
const QWEN4_REASONING_EFFORT_MAP: Readonly<Record<string, string>> = {
	minimal: "low",
	low: "low",
	medium: "high",
	high: "high",
	xhigh: "xhigh",
	max: "xhigh",
	none: "off",
	off: "off",
};

/**
 * 在交给 provider 前把 qwen4 的通用 effort 档位折叠为模型模板接受的档位。
 * @param chatBody - messages→chat 翻译后的 Chat 请求体
 * @param upstreamModel - 剥掉 provider 前缀后的上游模型名
 */
function applyQwen4ReasoningEffortMapping(chatBody: Record<string, unknown>, upstreamModel: string): Record<string, unknown> {
	const modelName = upstreamModel.toLowerCase().split("/").at(-1) ?? "";
	if (!modelName.startsWith("qwen4")) {
		return chatBody;
	}
	const effort = chatBody["reasoning_effort"];
	if (typeof effort !== "string") {
		return chatBody;
	}
	const mapped = QWEN4_REASONING_EFFORT_MAP[effort.toLowerCase()];
	if (mapped === undefined || mapped === effort) {
		return chatBody;
	}
	return { ...chatBody, reasoning_effort: mapped };
}

/**
 * 构造翻译后的 Chat 上游请求。
 *
 * 顺序与原生/buildAnthropicUpstreamBody 相同：入站 body 已剥掉内部字段、套过
 * 部署覆盖与兼容改写（调用方传入），这里只做协议翻译，再把 deployment 参数与
 * 翻译出的 Chat 参数合在一起交给 provider.transformRequest；随后沿用 Chat 直连
 * 路径的限缩与脱敏，避免两种协议在预算和隐私上出现两套口径。
 * @param attempt - 当前 Chat attempt
 * @param anthropicBody - 已按原生路径准备好的 Anthropic 请求体
 * @param context - 请求身份
 */
export function buildAnthropicChatProviderRequest(
	attempt: UpstreamAttempt,
	anthropicBody: Record<string, unknown>,
	context: AnthropicChatRequestContext,
): ProviderRequest {
	const translation: TranslationContext = {
		model: context.requestedModel,
		upstreamModel: attempt.upstreamModel,
		requestBody: anthropicBody,
	};
	const translated = applyQwen4ReasoningEffortMapping(
		translateRequest("messages", "chat", anthropicBody, translation),
		attempt.upstreamModel,
	);
	const { messages, model: _upstreamModel, ...optionalParams } = translated;
	// provider.transformRequest 会从 deployment 参数和请求参数里取连接信息与白名单字段；
	// 合并顺序对齐 Router._executeRequest：deployment 打底，请求里的 Chat 参数覆盖。
	const params = {
		...attempt.deployment.litellm_params,
		...optionalParams,
		api_key:
			(attempt.deployment.litellm_params.api_key as string | undefined) ??
			context.requestApiKey ??
			process.env["ANTHROPIC_API_KEY"] ??
			"",
		anthropic_version: context.requestAnthropicVersion ?? "2023-06-01",
	};
	const request = attempt.provider.transformRequest(attempt.deployment.litellm_params.model, messages as Message[], params);
	if (request.body && typeof request.body === "object" && !Array.isArray(request.body)) {
		const body = clampDeploymentOutputLimit(request.body as Record<string, unknown>, attempt.deployment);
		applyPrivacyMaskingToUpstream(body, privacyScopeTargetOf(attempt.deployment), "chat");
		return { ...request, body: body };
	}
	return request;
}

/**
 * 为 Chat 出口估算 /v1/messages/count_tokens 的输入 token 数。
 *
 * Chat Completions 没有标准的 token 计数接口。这里按翻译后真正要发给上游的 Chat 消息与工具做本地估算。结果只用于客户端
 * 的上下文预算提示，不等于上游分词器的精确计数。
 * @param attempt - 当前 Chat attempt
 * @param anthropicBody - 已按原生路径准备好的 Anthropic 请求体
 * @param requestedModel - 客户端请求模型名
 */
export function estimateAnthropicChatInputTokens(
	attempt: UpstreamAttempt,
	anthropicBody: Record<string, unknown>,
	requestedModel: string,
): number {
	const translated = translateRequest("messages", "chat", anthropicBody, {
		model: requestedModel,
		upstreamModel: attempt.upstreamModel,
		requestBody: anthropicBody,
	});
	const messages = Array.isArray(translated["messages"]) ? (translated["messages"] as unknown[]) : [];
	return countInputTokens(messages, translated["tools"]);
}

/**
 * 用 Chat 上游错误正文构造与原生路径一致的失败异常。
 * @param response - 上游响应，保留状态和重试提示
 * @param body - 已读取的错误响应正文
 * @param attempt - 当前 attempt（用于脱敏凭据）
 */
function chatUpstreamError(response: Response, body: unknown, attempt: UpstreamAttempt): ProviderUpstreamError {
	const status = response.status;
	const errorBody = describeUpstreamErrorBody(body);
	return new ProviderUpstreamError(
		status,
		`Provider 返回错误 (${status}): ${redactConfiguredSecrets(errorBody, { ...attempt.deployment.litellm_params, ...attempt.upstreamHeaders }).slice(0, 200)}`,
		response.headers,
	);
}

/**
 * 把 Chat 流翻译成 Anthropic Messages 的 SSE 字符串流。
 *
 * 使用 provider.streamResponse 输出的标准 Chat chunk（Gemini 等 Provider 已在这一层
 * 转成 Chat chunk），再交给协议层的 messages←chat 流转换器；事件名按 Anthropic 的
 * 约定同时写入 `event:` 与 payload 的 `type`。上游结束后必须 flush 一次，终止帧与
 * 用量只在 flush 时产出。
 * @param attempt - 当前 attempt
 * @param response - 已确认 2xx 的上游响应
 * @param context - 翻译上下文
 * @yields {string} Anthropic Messages 的 SSE 帧
 */
async function* translateAnthropicChatStream(
	attempt: UpstreamAttempt,
	response: Response,
	context: TranslationContext,
): AsyncGenerator<string> {
	if (typeof attempt.provider.streamResponse !== "function") {
		throw new Error("Provider 没有 Chat 流式解析能力");
	}
	const translator = createStreamTranslator("messages", "chat", context);
	const providerName = resolveDeploymentProvider(attempt.deployment);
	const timing = currentRequestTrace()?.messagesStream;
	for await (const chunk of guardReasoningStream(attempt.provider.streamResponse(response), response, attempt.deployment)) {
		timing?.source(chunk);
		const chunkRecord = typeof chunk === "object" && chunk !== null ? (chunk as unknown as Record<string, unknown>) : undefined;
		if (chunkRecord !== undefined) {
			// 在 messages←chat 翻译前读取供应商原始错误块：翻译器会把 code/type 压成
			// Anthropic 的 error.type，供应商特有的数值 429 与 code 会因此消失。
			const resolution = classifyProviderStreamEvent(providerName, chunkRecord);
			if (resolution !== undefined) {
				recordUpstreamStreamError(chunkRecord);
			}
			if (resolution?.status !== undefined) {
				const message = resolution.message ?? streamErrorPayloadMessage(chunkRecord["error"] ?? chunkRecord);
				throw attachProviderFailure(new ProviderUpstreamError(resolution.status, message), resolution, message, {
					upstreamStatus: 200,
					stage: "stream",
				});
			}
		}
		const event: ProtocolEvent = { data: chunk as unknown as Record<string, unknown> };
		for (const translated of translator.push(event)) {
			yield encodeSseEvent(translated, true);
		}
	}
	for (const translated of translator.flush()) {
		yield encodeSseEvent(translated, true);
	}
}

/**
 * 打开一个 Chat 翻译出口的流式上游，返回 Anthropic SSE 字符串生成器。
 *
 * 状态码、超时与上游日志上下文的处理与 `_openAnthropicStream` 对齐：
 * 非 2xx 已由执行器读出正文，这里包装成 ProviderUpstreamError 交给 fallback 链；
 * 成功时返回的生成器只会产出 Anthropic Messages 事件。
 * @param attempt - 当前 Chat attempt
 * @param anthropicBody - 已按原生路径准备好的 Anthropic 请求体
 * @param context - 请求身份
 * @param signal - 客户端取消信号
 * @param onUpstreamContext - 每次上游请求/响应变化时的日志上下文回调
 */
export async function openAnthropicChatStream(
	attempt: UpstreamAttempt,
	anthropicBody: Record<string, unknown>,
	context: AnthropicChatRequestContext,
	signal: AbortSignal,
	onUpstreamContext?: (context: UpstreamLogContext) => void,
): Promise<AsyncGenerator<string>> {
	const request = buildAnthropicChatProviderRequest(attempt, anthropicBody, context);
	const timeoutSec = attempt.deployment.litellm_params.stream_timeout ?? attempt.deployment.litellm_params.timeout;
	onUpstreamContext?.(createUpstreamLogContext(request, undefined, undefined, attempt.deployment));
	const execution = await executeProviderRequest(request, {
		readJson: false,
		signal: signal,
		timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
	});
	const response = execution.response;
	onUpstreamContext?.(createUpstreamLogContext(request, response, execution.body, attempt.deployment));
	if (!response.ok) {
		throw chatUpstreamError(response, execution.body, attempt);
	}
	return translateAnthropicChatStream(attempt, response, {
		model: context.requestedModel,
		upstreamModel: attempt.upstreamModel,
		requestBody: anthropicBody,
	});
}

/**
 * 完成一次 Chat 翻译出口的非流式上游调用，并把响应翻译回 Anthropic Messages。
 * @param attempt - 当前 Chat attempt
 * @param anthropicBody - 已按原生路径准备好的 Anthropic 请求体
 * @param context - 请求身份
 * @param signal - 客户端取消信号
 * @param onUpstreamContext - 上游请求/响应变化的日志上下文回调
 */
export async function completeAnthropicChatAttempt(
	attempt: UpstreamAttempt,
	anthropicBody: Record<string, unknown>,
	context: AnthropicChatRequestContext,
	signal: AbortSignal,
	onUpstreamContext?: (context: UpstreamLogContext) => void,
): Promise<Record<string, unknown>> {
	const request = buildAnthropicChatProviderRequest(attempt, anthropicBody, context);
	const timeoutSec = attempt.deployment.litellm_params.timeout;
	onUpstreamContext?.(createUpstreamLogContext(request, undefined, undefined, attempt.deployment));
	const execution = await executeProviderRequest(request, {
		readJson: false,
		signal: signal,
		timeoutMs: timeoutSec !== undefined ? timeoutSec * 1000 : undefined,
	});
	const response = execution.response;
	if (!response.ok) {
		onUpstreamContext?.(createUpstreamLogContext(request, response, execution.body, attempt.deployment));
		throw chatUpstreamError(response, execution.body, attempt);
	}
	const raw = (await response.json()) as unknown;
	onUpstreamContext?.(createUpstreamLogContext(request, response, raw, attempt.deployment));
	checkReasoningResponse(attempt.deployment, raw);
	const chatResponse = attempt.provider.transformResponse(attempt.deployment.litellm_params.model, raw);
	return translateResponse("messages", "chat", chatResponse as unknown as Record<string, unknown>, {
		model: context.requestedModel,
		upstreamModel: attempt.upstreamModel,
		requestBody: anthropicBody,
	});
}
