/**
 * vLLM 自建推理服务（OpenAI 兼容协议）。
 *
 * 与托管 OpenAI 的差别是目标能力而不是协议方言：Chat/Completions 的形状完全一致，
 * 原生 Responses 与 Messages 出口由 deployment 的 `supported_endpoints` 声明。
 * 目前唯一需要网关补偿的是 Responses 的加密推理块：vLLM 没有实现 OpenAI 的加密
 * 思考内容，input 里只要出现 `encrypted_content` 就 400（证据与回放见
 * docs/upstream-compatibility.md）。`/v1/messages` 与 Chat 出口会忽略外来签名，
 * 不需要改写。
 */

import type { ProviderRequest } from "../types/provider";
import type { UpstreamRequestCompatibility } from "../types/upstreamCompatibility";
import { OpenAICompatProvider } from "./OpenAICompatProvider";
import { applyResponsesCompatibility } from "./compatibility/ResponsesCompatibility";

/** vLLM 出口已知的上游请求兼容能力。 */
const VLLM_REQUEST_COMPATIBILITY: UpstreamRequestCompatibility = {
	responses: { stripEncryptedReasoning: true },
};

/**
 * vLLM 提供商。
 *
 * 复用 OpenAI 兼容实现，只声明自建推理服务的目标能力差异；新增 vLLM 部署时不需要
 * 在 model_info 里重复声明这些补偿。
 */
export class VllmProvider extends OpenAICompatProvider {
	constructor(apiKey = "", apiBase = "http://localhost:8000/v1") {
		super(apiKey, apiBase);
	}

	/** 声明 vLLM 各出口已知的上游请求兼容能力。 */
	upstreamRequestCompatibility(): UpstreamRequestCompatibility {
		return VLLM_REQUEST_COMPATIBILITY;
	}

	/**
	 * 原生 Responses 出口：先按 OpenAI 兼容规则构造请求，再执行 vLLM 的兼容改写。
	 * 未声明 `/v1/responses` 的部署继续返回 undefined，由 Router 在同一候选链内退回 Chat。
	 * @param model
	 * @param body
	 * @param optionalParams
	 */
	override transformResponsesRequest(
		model: string,
		body: Record<string, unknown>,
		optionalParams: Record<string, unknown>,
	): ProviderRequest | undefined {
		const request = super.transformResponsesRequest(model, body, optionalParams);
		if (request === undefined || typeof request.body !== "object" || request.body === null || Array.isArray(request.body)) {
			return request;
		}
		return {
			...request,
			body: applyResponsesCompatibility(request.body as Record<string, unknown>, VLLM_REQUEST_COMPATIBILITY.responses),
		};
	}
}
