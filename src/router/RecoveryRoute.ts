import { classifyProviderStreamEvent } from "../core/api/providerErrorPolicy";
import { AsyncLocalStorage } from "node:async_hooks";
import { ApiError } from "../core/api/ApiError";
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

/** 账号正在后台验证。这个本地退回不应再次触发部署冷却或重试。 */
export class RecoveryPendingError extends ApiError {
	constructor(source: string) {
		super(429, source + " 订阅账号正在等待恢复探测");
	}
}

const alternatives = new AsyncLocalStorage<() => boolean>();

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
			runWithRecoveryAlternative(undefined, () => runWithUpstreamExchangeScope(() => runWithAppliedFeatures(callback))),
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
