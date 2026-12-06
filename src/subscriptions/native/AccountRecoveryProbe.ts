/**
 * 订阅账号恢复探针的请求体构造与并发闸门。
 *
 * 冷却到期只说明「时间到了」，不说明上游已经能干活。此前账号一到点就回到轮转，让下一个
 * 真实请求去试错：真实请求带着几十 KB 上下文，失败一次就要换号、重传，代价以秒计。
 * 这里把「到期」拆成两步：先进入待验证、由后台发一个几十字节的真实上游请求，同时真实
 * 请求继续走其他账号。
 *
 * 探针的请求体从真实请求派生，而不是另写一套协议转换：只有入口协议认识的字段才是合法
 * 请求，自己拼一份极简 body 很容易在某一家的适配器里漏掉必填项，于是把「探针写错了」
 * 误判成「账号不健康」。
 */

import { RECOVERY_PROBE_MAX_OUTPUT_TOKENS, RECOVERY_PROBE_PROMPT, stripReasoningControls } from "../../shared/RecoveryProbe";
import type { SubscriptionInboundProtocol, SubscriptionWireProtocol } from "./types";

/** 全局同时进行的探针上限；超出的直接跳过，让下一轮真实请求再触发。 */
export const RECOVERY_PROBE_MAX_CONCURRENT = 4;

/**
 * 探针请求体里必须摘掉的字段。
 *
 * 工具与会话延续字段会显著放大请求：`tools` 是几十 KB 的 schema，`previous_response_id`
 * 与 `conversation` 会把探针重新接回真实会话，既慢又可能触发上游的会话校验。输出上限
 * 在这里先删掉，随后按入口协议补一个极小值。
 */
const PROBE_DROP_KEYS = [
	"tools",
	"tool_choice",
	"parallel_tool_calls",
	"previous_response_id",
	"conversation",
	"attachments",
	"images",
	"stream",
	"stream_options",
	"max_tokens",
	"max_completion_tokens",
	"max_output_tokens",
] as const;

/**
 * 把未知值收窄成普通对象。
 * @param value - 待判定值
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
	return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/**
 * 从本次真实请求体派生探针请求体。
 *
 * 保留协议必需的模型、系统提示等结构，只把对话内容换成一个单条用户消息，并摘掉工具、
 * 会话延续、附件、流式与思考控制。返回新对象，调用方的请求体不被修改。
 * @param base - 本次真实请求的入口请求体（已按上游上限限缩）
 * @param inbound - 客户端入口协议；决定「单条消息」写在哪个字段里
 */
export function buildAccountRecoveryProbeBody(
	base: Record<string, unknown>,
	inbound: SubscriptionInboundProtocol,
): Record<string, unknown> {
	// 思考控制先摘：探针只验证连通性，不应该因为「关掉思考」被上游 400。
	const probe = stripReasoningControls<Record<string, unknown>>({ ...base });
	for (const key of PROBE_DROP_KEYS) {
		delete probe[key];
	}
	// 入口流式字段与上下文里的 stream 都要关：部分适配器按请求体决定是否走 SSE。
	probe["stream"] = false;
	const message = { role: "user", content: RECOVERY_PROBE_PROMPT };
	switch (inbound) {
		case "responses": {
			// Responses 的输入字段叫 input，消息形态与 chat 的 messages 不同；直接拼 messages
			// 会被同协议直通路径原样送到上游，所以这里换成等价的 input 形态。
			delete probe["messages"];
			probe["input"] = [message];
			probe["max_output_tokens"] = RECOVERY_PROBE_MAX_OUTPUT_TOKENS;
			break;
		}
		case "gemini": {
			delete probe["messages"];
			probe["contents"] = [{ role: "user", parts: [{ text: RECOVERY_PROBE_PROMPT }] }];
			const generationConfig = { ...(asRecord(probe["generationConfig"]) ?? {}) };
			// thinkingConfig 与 Anthropic 的 thinking 同类，探针不需要也不该声明它。
			delete generationConfig["thinkingConfig"];
			generationConfig["maxOutputTokens"] = RECOVERY_PROBE_MAX_OUTPUT_TOKENS;
			probe["generationConfig"] = generationConfig;
			break;
		}
		case "messages": {
			probe["messages"] = [message];
			// Anthropic Messages 要求 max_tokens 必填；删掉后不能靠上游默认值，必须显式给极小值。
			probe["max_tokens"] = RECOVERY_PROBE_MAX_OUTPUT_TOKENS;
			break;
		}
		default: {
			probe["messages"] = [message];
			probe["max_tokens"] = RECOVERY_PROBE_MAX_OUTPUT_TOKENS;
			break;
		}
	}
	return probe;
}

/**
 * 为「思考参数不合规」的 400 补一次显式思考声明。
 *
 * 有些模型不接受「不写思考字段」，要求显式 `adaptive` 或明确的最小推理；这种 400 说明
 * 探针请求形状不合规，不是账号不健康，允许改形状重试一次。同一份探针请求体在别的账号
 * 上可能合法，所以重试仍然超值时按「未验证」放行，而不是记一次账号失败。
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
			// 这里不猜：猜错会把「探针写错」变成一条假的账号失败，交给 fail-open 更安全。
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
