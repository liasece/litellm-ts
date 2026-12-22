/**
 * 流式 fallback 的结构化决策记录。
 *
 * 只记录真正发生切换的 routing_trace 会让「没有切换」变成沉默：无法区分答案已提交、
 * 计划为空、达到上限还是客户端断开。这里定义稳定的决定形状，由 Router 挂到结果或错误上，
 * 并进入 SpendLogs 的 `metadata.stream_fallback`，同时累加低基数指标用于告警。
 */

import { streamFallbackDecisions } from "../../observability/MetricCatalog";
import type { StreamLockEvidence } from "./StreamSemantics";

/** 流式 fallback 的最终结果分类。 */
export type StreamFallbackOutcome = "fallback_succeeded" | "exhausted" | "skipped" | "aborted";

/** 未切换候选或未能完成的原因。 */
export type StreamFallbackReason =
	| "failure_before_answer"
	| "answer_committed"
	| "no_fallback_plan"
	| "all_candidates_attempted"
	| "max_fallbacks"
	| "client_aborted";

/** 读到上游失败后，网关对「是否切换候选」作出的最终决定。 */
export interface StreamFallbackDecision {
	/** 最终结果分类。 */
	readonly outcome: StreamFallbackOutcome;
	/** 决定该结果的稳定原因码。 */
	readonly reason: StreamFallbackReason;
	/** 已经尝试过的候选（按路由集合，不含逻辑别名重复项）。 */
	readonly attempted_models: readonly string[];
	/** 只在本候选已经写出不可重放答案时出现。 */
	readonly locked_by?: StreamLockEvidence;
}

/**
 * 生成并记录一个决策。
 * @param decision - 结构化决策
 * @param protocol - 下游流协议，作为低基数指标标签
 */
export function recordStreamFallbackDecision(
	decision: StreamFallbackDecision,
	protocol: "responses" | "chat_completions" | "anthropic_messages",
): StreamFallbackDecision {
	const copy: StreamFallbackDecision = {
		outcome: decision.outcome,
		reason: decision.reason,
		attempted_models: [...decision.attempted_models],
		...(decision.locked_by === undefined ? {} : { locked_by: { ...decision.locked_by } }),
	};
	streamFallbackDecisions.inc({ outcome: copy.outcome, reason: copy.reason, protocol: protocol });
	return copy;
}

/**
 * 把决策作为不可枚举属性附到错误上，随 Router 既有轨迹元数据进入失败日志。
 * @param error - 将抛给端点的错误
 * @param decision - fallback 决策
 */
export function attachStreamFallbackDecision(error: unknown, decision: StreamFallbackDecision): void {
	if ((typeof error !== "object" && typeof error !== "function") || error === null) {
		return;
	}
	Object.defineProperty(error, "_fallbackDecision", {
		value: decision,
		enumerable: false,
		configurable: true,
		writable: true,
	});
}

/**
 * 防御性复制外部传入的决策，避免把任意对象写进 metadata。
 * @param value - 结果或错误上的 `_fallbackDecision`
 */
export function normalizeStreamFallbackDecision(value: unknown): StreamFallbackDecision | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return undefined;
	}
	const record = value as Record<string, unknown>;
	const outcomes: readonly string[] = ["fallback_succeeded", "exhausted", "skipped", "aborted"];
	const reasons: readonly string[] = [
		"failure_before_answer",
		"answer_committed",
		"no_fallback_plan",
		"all_candidates_attempted",
		"max_fallbacks",
		"client_aborted",
	];
	if (
		typeof record["outcome"] !== "string" ||
		!outcomes.includes(record["outcome"]) ||
		typeof record["reason"] !== "string" ||
		!reasons.includes(record["reason"])
	) {
		return undefined;
	}
	const attempted = Array.isArray(record["attempted_models"])
		? record["attempted_models"].filter((item): item is string => typeof item === "string")
		: [];
	const rawLock = record["locked_by"];
	let locked_by: StreamLockEvidence | undefined;
	if (typeof rawLock === "object" && rawLock !== null && !Array.isArray(rawLock)) {
		const lock = rawLock as Record<string, unknown>;
		if (typeof lock["eventType"] === "string" || lock["eventType"] === null) {
			locked_by = {
				eventType: typeof lock["eventType"] === "string" ? lock["eventType"] : null,
				kind: typeof lock["kind"] === "string" ? (lock["kind"] as StreamLockEvidence["kind"]) : "answer",
				...(typeof lock["sequenceNumber"] === "number" ? { sequenceNumber: lock["sequenceNumber"] } : {}),
			};
		}
	}
	return {
		outcome: record["outcome"] as StreamFallbackOutcome,
		reason: record["reason"] as StreamFallbackReason,
		attempted_models: attempted,
		...(locked_by === undefined ? {} : { locked_by: locked_by }),
	};
}
