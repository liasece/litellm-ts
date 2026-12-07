/**
 * 上游错误体的判断与错误类型归一化。
 *
 * 各协议的错误体形状不同：Anthropic 是 `{type:"error", error:{type, message}}`，
 * chat 是 `{error:{message, type}}` 或字符串 `error`，Gemini 是 Google RPC 的
 * `{error:{code, status, message}}`。转换器只需要两件事：判断一个响应体是不是错误，
 * 以及把各家的错误类型收敛到同一组名字。
 *
 * 收敛后的名字沿用 Anthropic 的 `error.type` 词表，因为它区分得最细；其它协议回程时
 * 按目标协议的能力降级。不认识的类型保持原样，避免把上游的新错误类型抹成 api_error。
 */

import { asRecord, stringAt } from "./access";

/**
 * 判断响应体是不是错误体。
 *
 * 三种信号都见过：顶层 `type` 为 `error`（Anthropic 与 Responses）、`error` 是对象
 * （chat 与 Gemini）、`error` 是字符串（部分兼容层）。空 `error` 与 `null` 不算。
 * @param body - 上游响应体
 */
export function isErrorBody(body: Record<string, unknown>): boolean {
	if (stringAt(body, "type") === "error") {
		return true;
	}
	const error = body["error"];
	if (error === undefined || error === null) {
		return false;
	}
	return typeof error === "string" || asRecord(error) !== undefined;
}

/**
 * 把 Google RPC 风格的状态名归一化成 `error.type` 词表。
 *
 * 输入既可能是 `RESOURCE_EXHAUSTED` 这样的 RPC 状态，也可能是 Anthropic 已经归一化过的
 * 小写类型，所以只对认识的大写名做映射，其余原样返回。
 * @param type - 上游给出的错误类型
 */
export function normalizeErrorType(type: string): string {
	switch (type.toUpperCase()) {
		case "RESOURCE_EXHAUSTED":
			return "rate_limit_error";
		case "UNAUTHENTICATED":
			return "authentication_error";
		case "PERMISSION_DENIED":
			return "permission_error";
		case "INVALID_ARGUMENT":
			return "invalid_request_error";
		case "NOT_FOUND":
			return "not_found_error";
		case "UNAVAILABLE":
			return "overloaded_error";
		case "INTERNAL":
		case "UNKNOWN":
			return "api_error";
		default:
			return type;
	}
}
