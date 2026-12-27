import { ContextWindowExceededError, ContentPolicyViolationError } from "../core/api/RouterErrors";
import type { RouterExecContext } from "./RouterExecutionTypes";
import type { RequestFallbackPlan } from "./FallbackPlanCursor";
import type { RoutingTraceEntry } from "../types/routingTrace";

/**
 * 专用规则只在相关错误发生后生效，不能提前算作普通冷却的后备。
 * @param ctx - 本次请求的路由配置
 * @param plan - 请求尚未进入的目标
 * @param model - 当前入口名
 * @param error - 上游或本地预检错误
 */
export function preferDedicatedFallback(
	ctx: RouterExecContext,
	plan: RequestFallbackPlan,
	model: string,
	error: Error,
): RoutingTraceEntry["routing_type"] {
	const handler = ctx.fallbackHandler;
	const context = error instanceof ContextWindowExceededError;
	const dedicated = context
		? handler.getContextWindowFallbackChain(model)
		: error instanceof ContentPolicyViolationError
			? handler.getContentPolicyFallbackChain(model)
			: [];
	const special = dedicated
		.map((model) => handler.resolveModelGroupWithTrace(model))
		.filter((entry) => !plan.attempted.has(entry.resolvedModel));
	if (special.length) {
		// 原来只取 [0]，首项冷却就会丢掉后续专用候选。每个目标自身的回退仍按原配置展开。
		plan.prefer(special.flatMap((entry) => [entry, ...handler.getFallbackPlan(entry.inputModel, ctx.maxFallbacks)]));
	}
	return special.length === 0 ? "general_fallback" : context ? "context_window_fallback" : "content_policy_fallback";
}
