import { setTimeout as delay } from "node:timers/promises";
import { chooseInformativeProviderError, providerErrorStatus, RecoveryPendingError } from "../core/api/ProviderErrorPriority";
import { isClientAbortError } from "../core/http/ClientAbort";
import { isPrivacyRejection } from "../privacy/PrivacyDispatch";
import { beginFallbackTiming } from "../observability/FallbackTiming";
import type { Deployment } from "../types/router";
import { noteResolutionAppliedFeatures } from "./AppliedFeatures";
import type { RequestFallbackPlan } from "./FallbackPlanCursor";
import {
	appendModelResolutionTrace,
	appendRoutingTrace,
	type ModelGroupResolution,
	type ModelResolutionTraceCollector,
	type RoutingTraceEntry,
} from "./ModelResolutionTrace";
import { runWithRecoveryAlternative, type RecoveryRoute } from "./RecoveryRoute";
import { getDeploymentKey } from "./RouterModelGroupCache";
import { trackIteratorLifetime } from "./TrackedStream";
import { publishModelResolutionTrace } from "./UpstreamExchange";

interface Candidate {
	deployment: Deployment;
	canDispatch?: () => boolean;
	hasRecoveryAlternative?: (scope?: "same_group") => boolean;
}

interface Slots {
	acquireActiveRequestSlot?(deployment: Deployment): Promise<() => void>;
	trackActiveRequest?(key: string, delta: number): void;
}

/** 同组重选和同部署重试共享这一跳的轨迹。 */
interface FallbackStep {
	model: string;
	resolvedModel: string;
	depth: number;
	models: string[];
	previousError?: Error;
}

/** 本地拒绝没有产生上游响应，不能覆盖已有的真实失败。 */
export interface LocalSkip {
	/** 轨迹中说明本地拒绝的错误。 */
	skip: Error;
	/** 供路由轨迹按类型聚合。 */
	reason: RoutingTraceEntry["reason"];
	/** 已选定、在预检阶段未通过的部署。 */
	deployment?: Deployment;
	/** 无后备时对客户端保留原协议的错误格式。 */
	terminal?: Error;
}

interface Failure {
	error: Error;
	reason?: RoutingTraceEntry["reason"];
	deployment?: Deployment;
	terminal?: Error;
}

interface Exhaustion extends FallbackStep {
	lastError?: Error;
	/** 即使全链均为本地跳过，也有最终解释。 */
	failure: Failure;
}

/**
 * 延迟读取流时，将名额和后续换路权交给迭代器，仍然使用原请求的计划和计时。
 * @template T - 协议入口的返回类型
 */
export interface AttemptControl<T> {
	/** 当前模型组快照。 */
	step: FallbackStep;
	/** 同部署重试序号，从零开始。 */
	retry: number;
	/** 完成排队的时间，包含后续退避。 */
	startedAt: number;
	/** 只读检查是否还能换组，不提前消耗预算。 */
	hasNext: () => boolean;
	/** 流内错误需要在端点结算前登记，重复调用无副作用。 */
	failure: (error: Error, aborted?: boolean) => void;
	/** 延迟消费的流接管名额，返回幂等释放函数。 */
	holdSlot: () => () => void;
	/** 答案尚未提交时，将惰性流的失败交回调度器。 */
	resume: (error: Error) => Promise<T> | undefined;
}

interface Execution<C extends Candidate, T> {
	initial: ModelGroupResolution;
	plan: RequestFallbackPlan;
	trace?: ModelResolutionTraceCollector;
	slots: Slots;
	signal?: AbortSignal;
	initialError?: Error;
	tryGroupPeers?: boolean;
	onStep?: (step: FallbackStep) => void;
	prefer?: (model: string, error: Error) => RoutingTraceEntry["routing_type"];
	select: (step: FallbackStep, route: RecoveryRoute) => C | LocalSkip | Promise<C | LocalSkip>;
	execute: (candidate: C, control: AttemptControl<T>) => Promise<T>;
	canReplay?: () => boolean;
	normalize?: (candidate: C, error: unknown) => Error;
	retryMs?: (candidate: C, control: AttemptControl<T>, error: Error) => number | undefined;
	onPending?: (candidate: C) => void;
	onFailure: (candidate: C, error: Error) => void;
	exhausted: (state: Exhaustion) => Promise<never> | never;
}

async function acquire(slots: Slots, deployment: Deployment, signal?: AbortSignal): Promise<() => void> {
	const key = getDeploymentKey(deployment);
	const release = await slots.acquireActiveRequestSlot?.(deployment);
	if (!release) {
		slots.trackActiveRequest?.(key, 1);
	}
	let active = true;
	const finish = () => {
		if (!active) {
			return;
		}
		active = false;
		signal?.removeEventListener("abort", finish);
		if (release) {
			release();
		} else {
			slots.trackActiveRequest?.(key, -1);
		}
	};
	signal?.addEventListener("abort", finish, { once: true });
	return finish;
}

/**
 * 每条请求只有这里能消费候选。协议层负责一次传输、识别答案是否已提交和最终编码。
 * @template C - 已选部署和协议需要的上下文
 * @template T - 请求结果，可能包含惰性流
 * @param options - 本次路由策略和协议操作
 */
export function executeFallback<C extends Candidate, T>(options: Execution<C, T>): Promise<T> {
	const { plan, trace, signal } = options;
	const timing = beginFallbackTiming();
	const route: RecoveryRoute = { remaining: () => plan.remaining(), attempted: plan.excludedDeployments };
	let lastError: Error | undefined;
	let informative: Error | undefined;
	let step: FallbackStep;

	function enter(resolution: ModelGroupResolution, models: string[]) {
		const { inputModel: model, resolvedModel } = resolution;
		const depth = models.length - 1;
		step = { model: model, resolvedModel: resolvedModel, depth: depth, models: models, previousError: informative };
		plan.visit(resolvedModel);
		appendModelResolutionTrace(trace, depth, resolution);
		noteResolutionAppliedFeatures(resolution);
		if (trace) {
			publishModelResolutionTrace(trace);
		}
		options.onStep?.(step);
	}

	function advance({ error, reason, deployment }: Failure): boolean {
		const routingType = options.prefer?.(step.model, error) ?? "general_fallback";
		const next = plan.next();
		if (!next) {
			return false;
		}
		appendRoutingTrace(trace, {
			fromModel: step.model,
			toResolution: next,
			routingType: routingType,
			error: error,
			reason: reason,
			attemptedDeployment: deployment?.model_name,
		});
		enter(next, [...step.models, next.resolvedModel]);
		return true;
	}

	function remember(error: Error) {
		if (!(error instanceof RecoveryPendingError) || !lastError) {
			lastError = error;
		}
		informative = chooseInformativeProviderError(informative, error);
	}

	async function dispatch(candidate: C): Promise<{ result: T } | { failure: Failure; reselect: boolean }> {
		const { deployment } = candidate;
		const key = getDeploymentKey(deployment);
		const release = await acquire(options.slots, deployment, signal);
		const startedAt = Date.now();
		let held = false;
		try {
			for (let retry = 0; ; retry++) {
				signal?.throwIfAborted();
				if (candidate.canDispatch?.() === false) {
					// 排队和退避均可能跨过其他请求的失败，旧选择不能当作执行许可。
					plan.excludedDeployments.add(key);
					if (retry === 0) {
						options.onPending?.(candidate);
					}
					timing.skip(deployment.model_name, "recovery_pending");
					return {
						failure: {
							error: new RecoveryPendingError(deployment.model_name, "部署已进入冷却或等待恢复探测"),
							reason: "no_available_deployment",
						},
						reselect: true,
					};
				}
				let failed = false;
				const control: AttemptControl<T> = {
					step: step,
					retry: retry,
					startedAt: startedAt,
					hasNext: () => plan.remaining().length > 0,
					holdSlot: () => {
						held = true;
						return release;
					},
					failure: function (error, aborted = false) {
						if (failed) {
							return;
						}
						failed = true;
						const pending = error instanceof RecoveryPendingError;
						timing.failure(providerErrorStatus(error), aborted, pending ? "recovery_pending" : undefined);
						if (aborted) {
							return;
						}
						remember(error);
						if (pending) {
							options.onPending?.(candidate);
						} else {
							options.onFailure(candidate, error);
						}
					},
					resume: function (error) {
						release();
						signal?.throwIfAborted();
						control.failure(error);
						if (!advance({ error: error, deployment: deployment })) {
							return undefined;
						}
						return run();
					},
				};
				try {
					const result = await timing.run(deployment.model_name, () =>
						runWithRecoveryAlternative(candidate.hasRecoveryAlternative, () => options.execute(candidate, control)),
					);
					if (held) {
						return { result: result };
					}
					const tracked = trackIteratorLifetime(result, release);
					held = true;
					return { result: tracked };
				} catch (raw) {
					const aborted = signal?.aborted || isClientAbortError(raw);
					if (aborted || isPrivacyRejection(raw)) {
						timing.failure(undefined, aborted);
						throw signal?.reason ?? raw;
					}
					const error = options.normalize?.(candidate, raw) ?? (raw instanceof Error ? raw : new Error(String(raw)));
					if (options.canReplay?.() === false) {
						control.failure(error);
						throw error;
					}
					const pending = error instanceof RecoveryPendingError;
					const wait = pending ? undefined : options.retryMs?.(candidate, control, error);
					if (wait !== undefined) {
						timing.failure(providerErrorStatus(error));
						remember(error);
						try {
							await timing.backoff(deployment.model_name, () => delay(wait, undefined, { signal: signal }));
						} catch (error) {
							// timers/promises 会把调用方的断开原因再包一层 AbortError。
							signal?.throwIfAborted();
							throw error;
						}
						continue;
					}
					control.failure(error);
					if (options.tryGroupPeers || pending) {
						plan.excludedDeployments.add(key);
					}
					const reselect =
						options.tryGroupPeers === true || (pending && candidate.hasRecoveryAlternative?.("same_group") === true);
					return {
						failure: pending ? { error: error, reason: "no_available_deployment" } : { error: error, deployment: deployment },
						reselect: reselect,
					};
				}
			}
		} finally {
			if (!held) {
				release();
			}
		}
	}

	async function run(): Promise<T> {
		let groupFailure: Failure | undefined;
		for (;;) {
			signal?.throwIfAborted();
			const selection = await options.select(step, route);
			let failure: Failure;
			if ("skip" in selection) {
				if (!groupFailure) {
					timing.skip(
						selection.deployment?.model_name ?? step.resolvedModel,
						selection.reason === "no_available_deployment" ? "no_available_deployment" : "local_failure",
					);
				}
				failure = groupFailure ?? { error: selection.skip, ...selection };
			} else if (plan.excludedDeployments.has(getDeploymentKey(selection.deployment))) {
				// 旧选路接口没有排除参数，不能因同组重复返回同一个部署而无限重发。
				failure = groupFailure ?? { error: lastError ?? new RecoveryPendingError(step.model), reason: "no_available_deployment" };
			} else {
				const outcome = await dispatch(selection);
				if ("result" in outcome) {
					return outcome.result;
				}
				failure = outcome.failure;
				if (outcome.reselect) {
					groupFailure = failure;
					continue;
				}
			}
			if (!advance(failure)) {
				return options.exhausted({ ...step, previousError: informative, lastError: lastError, failure: failure });
			}
			groupFailure = undefined;
		}
	}

	enter(options.initial, [options.initial.inputModel]);
	if (options.initialError) {
		remember(options.initialError);
		if (!advance({ error: options.initialError })) {
			return Promise.reject(options.initialError);
		}
	}
	return run();
}
