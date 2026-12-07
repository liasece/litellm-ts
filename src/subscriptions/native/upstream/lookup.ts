/**
 * 部署 → 上游模型信息的定位。
 *
 * 订阅部署把「公开 Provider」放在 `litellm_params.custom_llm_provider`（或模型前缀），
 * 把真正的上游模型 ID 放在 `litellm_params.model`。上游元信息按（来源, 上游模型 ID）
 * 缓存，因此这里负责把部署翻译成这两个键；非订阅部署返回 undefined。
 */

import type { Deployment } from "../../../types/router";
import { upstreamRefForDeployment as resolveUpstreamRef, type UpstreamModelRef } from "../../../types/upstreamModelInfo";

// 形状与「部署 → 上游键」的规则在叶子入口里；这里保留导出名，调用方不用改。
export type { UpstreamModelRef };

/**
 * 解析部署对应的上游元信息键。
 * @param deployment - 路由部署
 */
export function upstreamRefForDeployment(deployment: Deployment): UpstreamModelRef | undefined {
	return resolveUpstreamRef(deployment);
}
