import { classifyProviderStreamEvent } from "../core/api/providerErrorPolicy";
import { AsyncLocalStorage } from "node:async_hooks";
import { withoutRequestTrace } from "../observability/RequestTrace";
import { runWithAppliedFeatures } from "./AppliedFeatures";
import { runWithUpstreamExchangeScope } from "./UpstreamExchange";
import { runWithRequestRoutingContext } from "./RequestRoutingContext";
import type { FallbackPlanEntry } from "./FallbackHandler";

/** 当前尝试还能访问的候选。不可重新展开当前组，否则会丢掉入口别名的兄弟目标。 */
export interface RecoveryRoute {
	/** 尚未消费且未超过跳数上限的候选。 */
	remaining: () => readonly FallbackPlanEntry[];
	/** 同组重选也需要排除本次请求已失败的部署。 */
	attempted?: ReadonlySet<string>;
}

const alternatives = new AsyncLocalStorage<() => boolean>();
const probeScope = () => false;

/** 部署级短探测可以使用订阅桥，但不能递归触发更多账号探测。 */
export function isRecoveryProbe(): boolean {
	return alternatives.getStore() === probeScope;
}

/**
 * 订阅选号时才需要知道外层还有没有备用部署。按这次尝试的剩余计划惰性检查，
 * 避免提前选路或把网关内部标记混入上游请求体。
 * @template T - 调用结果
 * @param check - 仅当前尝试可达的其他候选
 * @param callback - 当前部署的执行
 */
export function runWithRecoveryAlternative<T>(check: (() => boolean) | undefined, callback: () => T): T {
	return alternatives.run(check ?? (() => false), callback);
}

/** 当前尝试之外，是否存在可直接承接真实流量的部署。 */
export function hasRecoveryAlternative(): boolean {
	return alternatives.getStore()?.() ?? false;
}

/**
 * 探针只能改变自己的恢复状态，不继承调用方会话，不回写用户的计时、账号或上游错误。
 * @template T - 探测结果
 * @param callback - 发送一次后台短请求
 */
export function runRecoveryProbe<T>(callback: () => T): T {
	return withoutRequestTrace(() =>
		runWithRequestRoutingContext(undefined, () =>
			runWithRecoveryAlternative(probeScope, () => runWithUpstreamExchangeScope(() => runWithAppliedFeatures(callback))),
		),
	);
}

/**
 * 上游可在 HTTP 200 正文里返回错误。即使暂时无法确定等价状态，也不能把错误信封当作通过。
 * @param provider - 解析业务码的提供方
 * @param body - 短探测返回的非流式正文
 */
export function probeFailureStatus(provider: string, body: unknown): number | undefined {
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return undefined;
	}
	const failure = classifyProviderStreamEvent(provider, body as Record<string, unknown>);
	return failure === undefined ? undefined : (failure.status ?? 502);
}
