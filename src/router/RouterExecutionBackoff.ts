import { MAX_RETRY_WAIT_SECONDS, parseRetryAfterSeconds } from "../core/http/RetryAfter";
import { calculateBackoff, shouldRetryStatusCode } from "./RouterRetryPolicy";

/**
 * 重试循环始终使用同一个部署。其他组的存在不代表本次重试会换账号或换部署，
 * 因此不能按全局部署数跳过退避。等待过长或已有可用的后备模型时交回外层选路。
 * @param args - 当前失败和剩余候选
 * @param args.statusCode - 上游等价状态
 * @param args.numRetries - 已重试次数
 * @param args.retryAfterHeader - 本次失败的 Retry-After
 * @param args.minTimeoutMs - 路由配置的退避下限
 * @param args.policyOverride - 是否已配置当前错误的重试策略
 * @param args.hasReachableFallback - 后续模型中是否还有本次请求可用的部署
 * @returns 同一部署重试前的秒数，undefined 表示不再重试
 */
export function computeSleepBeforeRetry(args: {
	statusCode: number;
	numRetries: number;
	retryAfterHeader?: string;
	minTimeoutMs: number;
	policyOverride: boolean;
	hasReachableFallback?: () => boolean;
}): number | undefined {
	const { statusCode, numRetries, retryAfterHeader, minTimeoutMs, policyOverride, hasReachableFallback } = args;
	if (!policyOverride && !shouldRetryStatusCode(statusCode)) {
		return undefined;
	}
	const seconds = retryAfterHeader ? parseRetryAfterSeconds(retryAfterHeader, Number.POSITIVE_INFINITY) : null;
	if (seconds !== null && seconds > MAX_RETRY_WAIT_SECONDS) {
		return undefined;
	}
	if ((statusCode === 429 || seconds !== null) && hasReachableFallback?.()) {
		return undefined;
	}
	return calculateBackoff(numRetries, minTimeoutMs, retryAfterHeader);
}
