import { ContextWindowExceededError, ContentPolicyViolationError } from "../core/api/RouterErrors";
import { chooseInformativeProviderError } from "../core/api/ProviderErrorPriority";
import type { Deployment } from "../types/router";
import type { ExecutionRequest, RouterExecContext } from "./RouterExecutionTypes";
import { appendRoutingTrace } from "./ModelResolutionTrace";
import type { RoutingTraceEntry } from "../types/routingTrace";

type Failure = {
	error: Error;
	deployment?: Deployment;
	reason?: RoutingTraceEntry["reason"];
	local?: boolean;
};

/**
 * 一次换组同时推进候选、日志和已知错误。无可达候选时，三者都不前进。
 * 专用规则只在相关错误发生后生效，不能提前算作普通冷却的后备。
 * @param ctx - 本次请求的路由配置
 * @param req - 当前尝试
 * @param failure - 触发换组的失败
 */
export function nextFallbackRequest(ctx: RouterExecContext, req: ExecutionRequest, failure: Failure): ExecutionRequest | null {
	const { error, deployment, local } = failure;
	const plan = req.plan;
	if (!plan) {
		return null;
	}
	const handler = ctx.fallbackHandler;
	const context = error instanceof ContextWindowExceededError;
	const dedicated = context
		? handler.getContextWindowFallbackChain(req.model)
		: error instanceof ContentPolicyViolationError
			? handler.getContentPolicyFallbackChain(req.model)
			: [];
	const special = dedicated
		.map((model) => handler.resolveModelGroupWithTrace(model))
		.filter((entry) => !plan.attempted.has(entry.resolvedModel));
	if (special.length) {
		// 原来只取 [0]，首项冷却就会丢掉后续专用候选。每个目标自身的回退仍按原配置展开。
		plan.prefer(special.flatMap((entry) => [entry, ...handler.getFallbackPlan(entry.inputModel, ctx.maxFallbacks)]));
	}
	const next = plan.next();
	if (!next) {
		return null;
	}
	const routingType = special.length === 0 ? "general_fallback" : context ? "context_window_fallback" : "content_policy_fallback";
	appendRoutingTrace(req.modelResolutionTrace, {
		fromModel: req.model,
		toResolution: next,
		routingType: routingType,
		error: error,
		reason: failure.reason,
		attemptedDeployment: deployment?.model_name,
	});
	const models = req.fallbackModels.length ? req.fallbackModels : [req.model];
	return {
		...req,
		model: next.inputModel,
		fallbackDepth: req.fallbackDepth + 1,
		fallbackModels: [...models, next.resolvedModel],
		previousError: local ? req.previousError : chooseInformativeProviderError(req.previousError, error),
	};
}
