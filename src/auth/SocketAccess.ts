import type { RequestHandler } from "express";
import type { AuthorizationGuard } from "./AuthorizationGuard";
import type { DrizzleDb } from "../core/db/Database";

/** WebSocket 握手与重鉴权只接收认证、授权能力，传输层不反向依赖服务容器。 */
export interface SocketAccess {
	/**
	 *
	 */
	readonly authMiddleware: RequestHandler;
	/**
	 *
	 */
	readonly authorizationGuard: Pick<AuthorizationGuard, "middleware">;
}

/** 需要按会话权限读取或结算日志的长连接。 */
export interface DatabaseSocketAccess extends SocketAccess {
	/**
	 *
	 */
	readonly db: { readonly db: DrizzleDb };
}
