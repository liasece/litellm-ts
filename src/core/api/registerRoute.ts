/**
 * 轻量级路由注册工厂
 *
 * 将 method + path + handler 映射为 Express 路由处理器，自动处理：
 * 1. handler return 数据 → res.json(result)
 * 2. handler throw → mapToApiError 映射后序列化为 Python 风格 { error: { message, type, param, code } }
 * 3. 未知异常 → 500 + 日志记录
 * 4. handler 已手动调用 res.json() → 通过 headersSent 检测跳过
 */

import type { Router, Request, Response, NextFunction } from "express";
import { ApiError } from "./ApiError";
import { mapToApiError } from "./ErrorResponseMapper";
import { prepareProtocolResponse, sendProtocolError } from "./ProtocolErrorResponse";
import { stripInternalFields } from "./stripInternalFields";
import { isClientAbortError } from "../../router/ProviderRequestExecutor";
import { createModuleLogger, toErrorMessage } from "../utils/logger";

const logger = createModuleLogger("API:Route");

/** HTTP 方法字面量类型 */
export type HttpMethodLiteral = "get" | "post" | "put" | "delete" | "patch";

/** 端点定义 */
export interface EndpointDef {
	/** HTTP 方法 */
	readonly method: HttpMethodLiteral;
	/** 路由路径（如 "/api/keys/:id"） */
	readonly path: string;
	/** 可选的协议/内容协商条件；不匹配时继续寻找后续同路径路由。 */
	readonly matches?: (req: Request) => boolean;
}

/** 路由处理器函数签名 */
export type RouteHandler = (req: Request, res: Response) => unknown | Promise<unknown>;

/**
 * 注册路由到 Express Router
 *
 * handler 的返回值自动 res.json()，无需手动调用。
 * handler 可 throw ApiError 触发统一错误响应。
 * 若 handler 已手动调用 res.json() 并返回 undefined，工厂跳过自动序列化。
 * @param router - Express Router 实例
 * @param endpoint - 端点定义（method + path）
 * @param handler - 路由处理器
 */
export function registerRoute(router: Router, endpoint: EndpointDef, handler: RouteHandler): void {
	router[endpoint.method](endpoint.path, async (req: Request, res: Response, _next: NextFunction) => {
		if (endpoint.matches && !endpoint.matches(req)) {
			_next();
			return;
		}
		prepareProtocolResponse(req, res);
		try {
			const result = await handler(req, res);
			// handler 已手动发送响应时跳过；序列化出口统一剥离顶层 `_` 前缀内部字段
			if (result !== undefined && !res.headersSent) {
				res.json(stripInternalFields(result));
			}
		} catch (error) {
			if (res.headersSent) {
				if (!res.writableEnded && String(res.getHeader("Content-Type")).includes("text/event-stream")) {
					const body = mapToApiError(error).toErrorBody();
					res.write(
						req.path === "/v1/messages"
							? `event: error\ndata: ${JSON.stringify({ type: "error", ...body })}\n\n`
							: `data: ${JSON.stringify(body)}\n\n`,
					);
					res.end();
				}
				return;
			}
			if (!(error instanceof ApiError)) {
				const route = `${endpoint.method.toUpperCase()} ${endpoint.path}`;
				if (isClientAbortError(error)) {
					// 客户端断开不是服务端故障：关页面、取消请求都会走到这里，而且这类请求已经
					// 按 aborted 落账。记 error 加堆栈会让每次取消都留下一条待排查记录，也把
					// 真正的 5xx 挤下去，所以只留一行不带堆栈的 warn。
					logger.warn(`客户端在请求完成前断开连接: ${route}`, { error: toErrorMessage(error) });
				} else {
					logger.error(`路由处理异常: ${route}`, { error: error });
				}
			}
			const apiError = mapToApiError(error);
			sendProtocolError(req, res, apiError);
		}
	});
}
