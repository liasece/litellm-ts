import { randomUUID } from "node:crypto";
import type { Request, Response } from "express";
import { currentRequestTrace } from "../../observability/RequestTrace";
import type { ApiError } from "./ApiError";

function isAnthropicProtocolRequest(req: Request): boolean {
	if (req.path === "/v1/messages" || req.path.startsWith("/v1/messages/")) {
		return true;
	}
	return req.path.startsWith("/v1/files") && typeof req.headers["anthropic-version"] === "string";
}

/**
 * 取或写入本次响应的 request id。
 *
 * 优先复用请求轨迹的 trace id：访问日志、慢请求明细和错误行都按它关联，
 * 错误响应另生成一个 id 会让「用户截图里的 id」在日志里查不到。
 * 没有轨迹时（例如未开启观测）才退回随机 id。
 * @param res - 响应对象，id 写入它的 request-id 头
 */
function ensureAnthropicRequestId(res: Response): string {
	const existing = res.getHeader("request-id");
	if (typeof existing === "string" && existing.length > 0) {
		return existing;
	}
	const traceId = currentRequestTrace()?.id;
	const requestId = traceId === undefined ? `req_${randomUUID().replaceAll("-", "")}` : `req_${traceId.replaceAll("-", "")}`;
	res.setHeader("request-id", requestId);
	return requestId;
}

/**
 * Add protocol-mandated response headers before a route begins writing its body.
 * @param req - Request whose route and headers select the wire protocol.
 * @param res - Response receiving the protocol headers.
 */
export function prepareProtocolResponse(req: Request, res: Response): void {
	if (isAnthropicProtocolRequest(req)) {
		ensureAnthropicRequestId(res);
	}
}

function anthropicErrorType(statusCode: number): string {
	switch (statusCode) {
		case 401:
			return "authentication_error";
		case 402:
			return "billing_error";
		case 403:
			return "permission_error";
		case 404:
			return "not_found_error";
		case 409:
			return "conflict_error";
		case 413:
			return "request_too_large";
		case 429:
			return "rate_limit_error";
		case 504:
			return "timeout_error";
		case 529:
			return "overloaded_error";
		default:
			return statusCode >= 500 ? "api_error" : "invalid_request_error";
	}
}

/**
 * Serialize an API error using the wire protocol selected by the request route/headers.
 * @param req - Request whose route and headers select the error envelope.
 * @param res - Response receiving the error status, headers and body.
 * @param error - API error carrying the HTTP status and public message.
 */
export function sendProtocolError(req: Request, res: Response, error: ApiError): void {
	// 429 的等待秒数既要给人看（错误文案），也要给客户端 SDK 的自动重试读。
	if (error.retryAfterSeconds !== undefined) {
		res.setHeader("Retry-After", String(error.retryAfterSeconds));
	}
	res.status(error.statusCode).json(protocolErrorBody(req, res, error));
}

/**
 * 与请求结算共用协议错误体，避免日志拿通用错误结构代替客户端实际使用的信封。
 * @param req - 当前请求
 * @param res - 已由 prepareProtocolResponse 初始化的响应
 * @param error - 公开的错误
 */
export function protocolErrorBody(req: Request, res: Response, error: ApiError): Record<string, unknown> {
	if (!isAnthropicProtocolRequest(req)) {
		return error.toErrorBody();
	}
	return {
		type: "error",
		error: {
			type: anthropicErrorType(error.statusCode),
			message: error.message,
		},
		request_id: ensureAnthropicRequestId(res),
	};
}
