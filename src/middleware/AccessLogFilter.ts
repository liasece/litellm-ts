/**
 * 访问日志过滤器中间件
 *
 * 默认只记录非 2xx 的 HTTP 响应，减少 2xx 成功响应的日志噪音。
 * `LITELLM_ACCESS_LOG=1` 时 2xx 也记一行 info，用于统计每个路由的 p50/p95 与
 * 错误率：只有成功请求也在日志里，分位数才有分母。
 *
 * 每行都带 request id：优先用响应头里已有的值（错误响应由协议层写入，
 * 现在复用请求轨迹的 trace id），没有则回退请求上的轨迹。这样「用户报错的时间点」
 * 能用同一个 id 找到访问行、错误行和慢请求明细。
 */

import { redactLogUrl } from "../core/http/LogUrl";
import type { Request, Response, NextFunction } from "express";
import { createModuleLogger } from "../core/utils/logger";
import { currentRequestTrace } from "../observability/RequestTrace";

const logger = createModuleLogger("HTTP");

/** 2xx 状态码范围上限 */
const STATUS_2XX_MAX = 299;

/** 4xx 状态码范围下限 */
const STATUS_4XX_MIN = 400;

/** 是否记录 2xx；进程启动后不再变化，避免每请求读环境变量。 */
const LOG_SUCCESS = process.env["LITELLM_ACCESS_LOG"] === "1";

/**
 * 取本次请求的 id：响应头优先，其次请求轨迹。
 * @param req - 请求对象
 * @param res - 响应对象
 */
function requestIdOf(req: Request, res: Response): string | undefined {
	const header = res.getHeader("request-id");
	if (typeof header === "string" && header.length > 0) {
		return header;
	}
	return currentRequestTrace()?.id;
}

/**
 * 访问日志过滤器中间件
 * 在响应结束时根据状态码级别记录日志
 * @param req
 * @param res
 * @param next
 */
export function accessLogFilter(req: Request, res: Response, next: NextFunction): void {
	const startTime = Date.now();

	// 注册响应结束监听
	res.on("finish", () => {
		const duration = Date.now() - startTime;
		const statusCode = res.statusCode;
		const fields = {
			requestId: requestIdOf(req, res),
			method: req.method,
			url: redactLogUrl(req.originalUrl),
			status: statusCode,
			durationMs: duration,
		};

		// 2xx — 默认静默；显式打开时记一行 info
		if (statusCode <= STATUS_2XX_MAX) {
			if (LOG_SUCCESS) {
				logger.info("访问日志", fields);
			}
			return;
		}

		// 3xx — 重定向，记录简要信息
		if (statusCode < STATUS_4XX_MIN) {
			logger.info("访问日志", fields);
			return;
		}

		// 4xx — 客户端错误
		if (statusCode < 500) {
			logger.warn("访问日志", fields);
			return;
		}

		// 5xx — 服务端错误
		logger.error("访问日志", fields);
	});

	next();
}
