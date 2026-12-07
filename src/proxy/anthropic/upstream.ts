/**
 * Anthropic Messages 上游转发的公共构件：协议判定、辅助 API 的 deployment 选择、转发 URL 与
 * 批量模型改写，以及把客户端 body/headers 转换成上游需要的形态。
 *
 * /v1/messages、count_tokens、Files 与 Batches 多条路由都要用这些函数，它们本身不持有请求状态。
 * 从端点文件拆出来，是为了让路由注册与主流程保持在一处，转发细节可以单独审阅与复用。
 */

import type { Request } from "express";
import { ApiError } from "../../core/api/ApiError";
import { cleanSurrogates } from "../../core/utils/text";
import { stripRoutingMetadata } from "../../router/TagRouting";
import { projectDeepSeekClaudeCodePrefix } from "../../providers/DeepSeekAnthropicCache";
import { normalizeAnthropicThinking } from "../../providers/AnthropicThinkingCompatibility";
import { backfillAnthropicThinkingHistory } from "../../providers/deepseekAnthropicHistory";
import { applyReasoningEffortOverride } from "../../router/ReasoningEffortOverride";
import type { Router as LiteLLMRouter } from "../../router/Router";
import type { UpstreamAttempt } from "../AnthropicUpstreamDispatch";

/**
 * Files 路由只接管带 anthropic-version 头的请求，避免和 OpenAI 兼容的 /v1/files 混淆。
 * @param req
 */
export function isAnthropicVersionRequest(req: Request): boolean {
	return typeof req.headers["anthropic-version"] === "string";
}

/**
 * Files/Batches 没有客户端 model 字段，只能借用任意一个 Anthropic deployment 的地址与凭据。
 * @param litellmRouter
 * @throws {ApiError} 找不到 Anthropic deployment 时抛出，调用方据此返回不可用。
 */
export function getAnthropicAuxiliaryModel(litellmRouter: LiteLLMRouter): string {
	const deployment = litellmRouter
		.getDeployments()
		.find(
			(candidate) =>
				candidate.litellm_params.custom_llm_provider === "anthropic" || candidate.litellm_params.model.startsWith("anthropic/"),
		);
	if (!deployment) {
		throw ApiError.unavailable("没有可用于 Anthropic 辅助 API 的 deployment");
	}
	return deployment.model_name;
}

/**
 * 转发到上游时保留客户端查询串，否则 Files 的分页与 after_id 等参数会丢失。
 * @param upstreamUrl
 * @param req
 */
export function withForwardedQuery(upstreamUrl: string, req: Request): string {
	const source = new URL(req.originalUrl, "http://localhost");
	const target = new URL(upstreamUrl);
	target.search = source.search;
	return target.toString();
}

/**
 * 同一 Message Batch 只允许一个上游模型，先把请求里的 model 收敛出来供路由选择。
 * @param body
 * @throws {ApiError} 批量请求结构不合法或模型不唯一时抛出。
 */
export function getUniformBatchModel(body: Record<string, unknown>): string {
	const requests = body["requests"];
	if (!Array.isArray(requests) || requests.length === 0) {
		throw ApiError.badRequest("requests 字段必须是非空数组");
	}
	const models = new Set<string>();
	for (const item of requests) {
		const params =
			typeof item === "object" && item !== null && typeof item["params"] === "object" && item["params"] !== null
				? (item["params"] as Record<string, unknown>)
				: undefined;
		if (!params || typeof params["model"] !== "string" || params["model"].length === 0) {
			throw ApiError.badRequest("每个 batch request 的 params.model 都必须存在");
		}
		models.add(params["model"]);
	}
	if (models.size !== 1) {
		throw ApiError.badRequest("当前代理要求同一 Message Batch 内所有 params.model 相同");
	}
	return [...models][0]!;
}

/**
 * 选定 deployment 后把批量请求里每个 params.model 换成上游模型，并套用思考档位覆盖。
 * @param body
 * @param upstreamModel
 * @param deployment
 */
export function rewriteBatchModels(
	body: Record<string, unknown>,
	upstreamModel: string,
	deployment?: UpstreamAttempt["deployment"],
): Record<string, unknown> {
	return {
		...body,
		requests: (body["requests"] as Array<Record<string, unknown>>).map((item) => ({
			...item,
			params: deployment
				? applyReasoningEffortOverride(
						{ ...(item["params"] as Record<string, unknown>), model: upstreamModel },
						deployment,
						"anthropic",
					)
				: { ...(item["params"] as Record<string, unknown>), model: upstreamModel },
		})),
	};
}

/** 透传给订阅桥的客户端会话/调用方头，用于账号亲和和上游指纹。 */
export const ANTHROPIC_FORWARDED_CLIENT_HEADERS: readonly string[] = [
	"user-agent",
	"x-claude-code-session-id",
	"x-client-request-id",
	"x-session-id",
	"session-id",
];

/**
 * 在 deployment 凭据头之上合并客户端版本、beta 与会话头；这些头影响订阅桥的账号亲和与上游指纹。
 * @param baseHeaders
 * @param req
 * @param requiredBetas
 */
export function buildAnthropicUpstreamHeaders(
	baseHeaders: Record<string, string>,
	req: Request,
	requiredBetas: readonly string[] = [],
): Record<string, string> {
	const headers = { ...baseHeaders };
	const version = req.headers["anthropic-version"];
	if (typeof version === "string" && version.length > 0) {
		headers["anthropic-version"] = version;
	}
	const betas = new Set<string>();
	for (const source of [headers["anthropic-beta"], req.headers["anthropic-beta"], ...requiredBetas]) {
		if (typeof source !== "string") {
			continue;
		}
		for (const beta of source.split(",").map((value) => value.trim())) {
			if (beta) {
				betas.add(beta);
			}
		}
	}
	if (betas.size > 0) {
		headers["anthropic-beta"] = [...betas].join(",");
	}
	for (const name of ANTHROPIC_FORWARDED_CLIENT_HEADERS) {
		const value = req.headers[name];
		if (typeof value === "string" && value.length > 0 && headers[name] === undefined) {
			headers[name] = value;
		}
	}
	return headers;
}

/**
 * 构造真正发往上游的 body：剥离网关内部字段，再依次应用路由标签、思考兼容与历史回填。
 * @param body
 * @param upstreamModel
 * @param deployment
 * @param provider
 */
export function buildAnthropicUpstreamBody(
	body: Record<string, unknown>,
	upstreamModel: string,
	deployment?: UpstreamAttempt["deployment"],
	provider?: UpstreamAttempt["provider"],
): Record<string, unknown> {
	const result: Record<string, unknown> = { ...body, model: upstreamModel };
	for (const internalKey of [
		"api_key",
		"api_base",
		"auth_token",
		"extra_headers",
		"litellm_credential_name",
		"anthropic_version",
		"anthropic_beta",
		"custom_llm_provider",
		"keepalive_seconds",
		"allow_client_keepalive_override",
		"supported_endpoints",
	]) {
		delete result[internalKey];
	}
	const normalized = normalizeAnthropicThinking(
		projectDeepSeekClaudeCodePrefix(
			stripRoutingMetadata(deployment ? applyReasoningEffortOverride(result, deployment, "anthropic") : result),
			upstreamModel,
		),
		upstreamModel,
	);
	// 能力标记挂在 Provider 上：只有要求思考回显的出口才改写，其余出口逐字返回 normalized。
	return provider?.requiresThinkingHistoryEcho?.(upstreamModel) === true ? backfillAnthropicThinkingHistory(normalized) : normalized;
}

/**
 * 本次尝试的 Provider 名，只用于日志与降级指标。
 * @param deployment - 本次尝试的 deployment
 */
export function resolveAttemptProviderName(deployment: UpstreamAttempt["deployment"]): string {
	const custom = deployment.litellm_params.custom_llm_provider;
	if (typeof custom === "string" && custom.length > 0) {
		return custom;
	}
	const model = deployment.litellm_params.model;
	if (typeof model === "string") {
		const slash = model.indexOf("/");
		if (slash > 0) {
			return model.slice(0, slash);
		}
	}
	return "unknown";
}

// ========== Patch 1: UTF-16 代理对清理 ==========

/**
 * 上游对孤立 UTF-16 代理对敏感，入口先递归清理，避免序列化后出现非法字符。
 * @param body
 */
export function sanitizeRequestBody(body: unknown): unknown {
	if (body === null || body === undefined) {
		return body;
	}
	if (typeof body === "string") {
		return cleanSurrogates(body);
	}
	if (Array.isArray(body)) {
		return body.map(sanitizeRequestBody);
	}
	if (typeof body === "object") {
		const obj = body as Record<string, unknown>;
		const result: Record<string, unknown> = {};
		for (const key of Object.keys(obj)) {
			result[key] = sanitizeRequestBody(obj[key]);
		}
		return result;
	}
	return body;
}

// ========== Patch 3: user_id 标准化 ==========

/**
 * Claude Code 会带 user| 前缀，上游按裸 id 计费与限流，转发前统一去掉。
 * @param userId
 */
export function normalizeUserId(userId: string): string {
	if (userId.startsWith("user|")) {
		return userId.slice(5);
	}
	return userId;
}
