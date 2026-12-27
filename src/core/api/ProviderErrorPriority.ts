/**
 * 上游错误状态的统一读取与优先级。
 *
 * 历史异常类把 HTTP 等价状态分别放在 LitellmError.status_code、ApiError.statusCode、
 * ProviderUpstreamError.status 和 ForwardedAnthropicStreamError.statusCode 上；只读其中
 * 一个字段就会把真实的 429 变成 500。这里把读取规则集中一次，供响应映射、路由 fallback
 * 与 Anthropic/OpenAI 流式错误分类共用。
 */

import { ApiError } from "./ApiError";

/** 本地暂时跳过的账号没有返回上游错误，不能覆盖更早的真实失败。 */
export class RecoveryPendingError extends ApiError {
	constructor(source: string, reason = "订阅账号正在等待恢复探测") {
		super(429, source + " " + reason);
	}
}

/**
 * 读取异常的 HTTP 等价状态（4xx/5xx）；未知字段或非法值返回 undefined。
 * @param error - 需要读取状态的异常
 */
export function providerErrorStatus(error: Error | undefined): number | undefined {
	if (error === undefined) {
		return undefined;
	}
	const record = error as unknown as Record<string, unknown>;
	for (const key of ["status_code", "statusCode", "status", "http_status"]) {
		const value = record[key];
		if (typeof value === "number" && Number.isInteger(value) && value >= 400 && value <= 599) {
			return value;
		}
	}
	const response = record["response"];
	if (typeof response === "object" && response !== null) {
		const nested = (response as Record<string, unknown>)["status_code"];
		if (typeof nested === "number" && nested >= 400 && nested <= 599) {
			return nested;
		}
	}
	return undefined;
}

/**
 * 选择最有信息量的最终错误。
 *
 * 进入 fallback 前的 429 是已经确认的上游状态；如果 fallback 自己只给出一个
 * 没有状态语义的 `response.failed`（例如 CommandCode 的 code=null），不能用它覆盖
 * 先前确定的 429，否则客户端看到 null/server_error。fallback 给出新的明确状态时
 * 以新错误为准。
 * @param previous - 触发 fallback 的先前错误
 * @param current - 最近一次失败
 */
export function chooseInformativeProviderError(previous: Error | undefined, current: Error): Error {
	if (previous === undefined || previous instanceof RecoveryPendingError) {
		return current;
	}
	if (current instanceof RecoveryPendingError) {
		return previous;
	}
	if (providerErrorStatus(current) !== undefined) {
		return current;
	}
	return providerErrorStatus(previous) === undefined ? current : previous;
}
