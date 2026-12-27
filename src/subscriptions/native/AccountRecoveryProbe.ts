/**
 * 订阅账号恢复探针的请求体构造与并发闸门。
 *
 * 冷却到期只说明「时间到了」，不说明上游已经能干活。此前账号一到点就回到轮转，让下一个
 * 真实请求去试错：真实请求带着几十 KB 上下文，失败一次就要换号、重传，代价以秒计。
 * 这里把「到期」拆成两步：先进入待验证、由后台发一个几十字节的真实上游请求，同时真实
 * 请求继续走其他账号或备用部署。
 *
 * 只取原模型名，按入口协议构造极小的消息，再交给原适配器。即使协议新增上下文字段，
 * 也不会把工具、会话、系统指令或附件发送给正在验证的账号。
 */

import { RECOVERY_PROBE_MAX_OUTPUT_TOKENS, RECOVERY_PROBE_PROMPT } from "../../shared/RecoveryProbe";
import type { SubscriptionInboundProtocol, SubscriptionWireProtocol } from "./types";

/** 全局同时进行的探针上限；超出的直接跳过，让下一轮真实请求再触发。 */
export const RECOVERY_PROBE_MAX_CONCURRENT = 4;

/**
 * 按入口协议构造一次独立的最小请求。
 * @param base - 本次真实请求的入口请求体
 * @param inbound - 客户端入口协议
 */
export function buildAccountRecoveryProbeBody(
	base: Record<string, unknown>,
	inbound: SubscriptionInboundProtocol,
): Record<string, unknown> {
	const probe = { model: base["model"], stream: false };
	const message = { role: "user", content: RECOVERY_PROBE_PROMPT };
	switch (inbound) {
		case "responses":
			return { ...probe, input: [message], max_output_tokens: RECOVERY_PROBE_MAX_OUTPUT_TOKENS };
		case "gemini":
			return {
				...probe,
				contents: [{ role: "user", parts: [{ text: RECOVERY_PROBE_PROMPT }] }],
				generationConfig: { maxOutputTokens: RECOVERY_PROBE_MAX_OUTPUT_TOKENS },
			};
		default:
			return { ...probe, messages: [message], max_tokens: RECOVERY_PROBE_MAX_OUTPUT_TOKENS };
	}
}

/**
 * 为「思考参数不合规」的 400 补一次显式思考声明。
 *
 * 有些模型不接受「不写思考字段」，要求显式 `adaptive` 或明确的最小推理；这种 400 说明
 * 探针请求形状不合规，允许改形状重试一次。两次都被拒时仍需后续验证。
 * @param base - 首次探针请求体
 * @param protocol - 上游实际协议；字段形状由它决定
 * @returns 补齐思考字段的请求体；该协议无法表达时返回 undefined，表示不重试
 */
export function withExplicitRecoveryProbeThinking(
	base: Record<string, unknown>,
	protocol: SubscriptionWireProtocol,
): Record<string, unknown> | undefined {
	switch (protocol) {
		case "messages":
			return { ...base, thinking: { type: "adaptive" } };
		case "responses":
			return { ...base, reasoning: { effort: "minimal" } };
		case "chat":
			return { ...base, reasoning_effort: "minimal" };
		default:
			// Gemini 的思考开关在 generationConfig.thinkingConfig 里，形状与上面两家都不同。
			// 这里不猜：猜错会把「探针写错」变成一条假的账号失败，留待下次验证。
			return undefined;
	}
}

/**
 * 恢复探针的并发闸门。
 *
 * 两个约束：同一个账号同时最多一个探针在飞（否则一次请求里多个模型带出同一账号会重复
 * 消耗上游额度，结论也不会更快）；全局最多若干个。这里不做排队：排队的探针会在选号
 * 之后很久才发出，结论比下一轮真实请求带出来的还旧，不如直接跳过。
 */
export class AccountRecoveryProbeGate {
	private readonly _maxConcurrent: number;
	private readonly _inFlightAccounts = new Set<string>();
	private _inFlight = 0;

	/**
	 * @param maxConcurrent - 全局在飞上限；缺省取 RECOVERY_PROBE_MAX_CONCURRENT
	 */
	constructor(maxConcurrent: number = RECOVERY_PROBE_MAX_CONCURRENT) {
		this._maxConcurrent = maxConcurrent;
	}

	/**
	 * 尝试占用一个探针名额。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 * @returns 占位成功返回 true；该账号已有探针或全局名额已满时返回 false
	 */
	tryAcquire(source: string, accountId: string): boolean {
		const key = this._key(source, accountId);
		if (this._inFlightAccounts.has(key) || this._inFlight >= this._maxConcurrent) {
			return false;
		}
		this._inFlightAccounts.add(key);
		this._inFlight += 1;
		return true;
	}

	/**
	 * 释放一个探针名额；未占位时静默忽略，重复释放不会把计数减成负数。
	 * @param source - 账号来源
	 * @param accountId - 账号 ID
	 */
	release(source: string, accountId: string): void {
		if (!this._inFlightAccounts.delete(this._key(source, accountId))) {
			return;
		}
		this._inFlight -= 1;
	}

	/** 当前在飞探针数，供诊断与测试观察闸门是否真的在限流。 */
	get inFlight(): number {
		return this._inFlight;
	}

	private _key(source: string, accountId: string): string {
		return `${source}\0${accountId}`;
	}
}
