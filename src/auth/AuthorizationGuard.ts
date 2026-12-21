import type { NextFunction, Request, RequestHandler, Response } from "express";
import { ApiError } from "../core/api/ApiError";
import type { UserAPIKeyAuth } from "../types/auth";
import { PROXY_ADMIN_ROLE } from "../types/webUiSession";
import type { AuthRepository } from "./AuthRepository";

const PROXY_ADMIN_VIEWER_ROLE = "proxy_admin_viewer";

const ROUTE_GROUPS: Readonly<Record<string, readonly string[]>> = {
	llm_api_routes: [
		"/chat/completions",
		"/v1/chat/completions",
		"/cursor/chat/completions",
		"/openai/v1/responses/input_tokens",
		"/completions",
		"/v1/completions",
		"/embeddings",
		"/v1/embeddings",
		"/messages",
		"/v1/messages",
		"/v1/messages/count_tokens",
		"/v1/messages/batches",
		"/v1/messages/batches/*",
		"/v1/messages/batches/*/cancel",
		"/v1/messages/batches/*/results",
		"/v1/files",
		"/v1/files/*",
		"/v1/files/*/content",
		"/moderations",
		"/v1/moderations",
		"/audio/*",
		"/v1/audio/*",
		"/images/*",
		"/v1/images/*",
		"/v1/videos",
		"/v1/videos/*",
		"/openai/v1/videos",
		"/openai/v1/videos/*",
		"/responses",
		"/responses/*",
		"/v1/responses",
		"/v1/responses/*",
		"/backend-api/codex/responses",
		"/backend-api/codex/responses/*",
		"/backend-api/codex/alpha/search",
		"/codex-api/v1/models",
		"/codex-api/v1/responses",
		"/codex-api/v1/responses/*",
		"/v1/alpha/search",
		"/v1/live",
		"/v1/live/*",
		"/v1/realtime",
		"/v1/realtime/*",
		"/v1/realtime/calls/*",
		"/v1beta/models",
		"/v1beta/models/*",
		"/v1beta/interactions",
		"/engines/*/chat/completions",
		"/openai/deployments/*/chat/completions",
		"/models",
		"/v1/models",
	],
	// 按鉴权密钥限定的账单与会话正文，管理端日志不在此组。
	spend_read_routes: [
		"/spend/cost/request",
		"/spend/cost/summary",
		"/spend/cost/sessions",
		"/spend/cost/session",
		"/spend/logs/self/session",
	],
	info_routes: [
		"/utils/model_info",
		"/codex-api/v1/models",
		"/key/info",
		"/v2/key/info",
		"/key/list",
		"/team/info",
		"/team/list",
		"/user/info",
		"/models",
		"/v1/models",
	],
	key_management_routes: ["/key/*", "/v2/key/info"],
	management_routes: [
		"/v2/organization/*",
		"/key/*",
		"/v2/key/info",
		"/team/*",
		"/organization/*",
		"/user/*",
		"/customer/*",
		"/model/*",
		"/codex-api/config",
	],
};

/**
 *
 */
export type AuthorizationCapability = "inference" | "management" | "spend" | "authenticated";
/**
 *
 */
export type KeyAccessAction = "read" | "write";

/**
 *
 */
export interface KeyAuthorizationRow {
	/**
	 *
	 */
	readonly token: string;
	/**
	 *
	 */
	readonly userId?: string | null;
	/**
	 *
	 */
	readonly teamId?: string | null;
	/**
	 *
	 */
	readonly organizationId?: string | null;
	/**
	 *
	 */
	readonly projectId?: string | null;
}

function isReadMethod(method: string): boolean {
	return method === "GET" || method === "HEAD" || method === "OPTIONS";
}

function matchesRoutePattern(path: string, pattern: string): boolean {
	if (path === pattern) {
		return true;
	}
	const pathSegments = path.split("/").filter(Boolean);
	const patternSegments = pattern.split("/").filter(Boolean);
	if (pathSegments.length !== patternSegments.length) {
		return false;
	}
	return patternSegments.every((segment, index) => segment === "*" || segment === pathSegments[index]);
}

function isRouteAllowed(path: string, allowedRoutes: readonly string[] | undefined): boolean {
	if (!allowedRoutes || allowedRoutes.length === 0) {
		return true;
	}
	return allowedRoutes.some((allowedRoute) => {
		const patterns = ROUTE_GROUPS[allowedRoute] ?? [allowedRoute];
		return patterns.some((pattern) => matchesRoutePattern(path, pattern));
	});
}

function isProxyAdmin(auth: UserAPIKeyAuth): boolean {
	return auth.user_role === PROXY_ADMIN_ROLE;
}

function isProxyAdminViewer(auth: UserAPIKeyAuth): boolean {
	return auth.user_role === PROXY_ADMIN_VIEWER_ROLE;
}

function teamRole(team: Awaited<ReturnType<AuthRepository["findTeamById"]>>, userId: string): "admin" | "member" | null {
	if (!team) {
		return null;
	}
	if (team.admins.includes(userId)) {
		return "admin";
	}
	const roles = (team.membersWithRoles as Record<string, { role?: string }> | null) ?? null;
	if (roles?.[userId]?.role === "admin") {
		return "admin";
	}
	if (team.members.includes(userId) || roles?.[userId]?.role === "member") {
		return "member";
	}
	return null;
}

/**
 * Dashboard 能做的事情，由同一组谓词算出来。
 *
 * 界面过去自己按角色字符串推一遍「能不能建 key」，与服务端各算各的，于是出现
 * 「按钮能点、提交 403」。这里把判断收在授权守卫里，`/auth/session` 只是把结果
 * 交给界面；界面不再认识角色名。
 */
export interface AuthorizationCapabilities {
	/** 能否创建虚拟密钥（至少能为他管理的某个团队创建）。 */
	readonly can_create_key: boolean;
	/** 能否修改虚拟密钥（对象级判断仍需按具体 key 的团队再算）。 */
	readonly can_modify_keys: boolean;
}

/** 集中执行路由 allowlist、管理角色和密钥对象级授权。 */
export class AuthorizationGuard {
	constructor(private readonly _repository: AuthRepository) {}

	/**
	 * @param capability
	 */
	middleware(capability: AuthorizationCapability): RequestHandler {
		return (req: Request, _res: Response, next: NextFunction): void => {
			try {
				const auth = this._requireAuth(req.auth);
				if (!isRouteAllowed(req.path, auth.allowed_routes)) {
					throw ApiError.forbidden("API key is not allowed to access this route");
				}
				if (capability === "management" && !req.path.startsWith("/key/") && req.path !== "/v2/key/info") {
					if (!isProxyAdmin(auth) && !(isProxyAdminViewer(auth) && isReadMethod(req.method))) {
						throw ApiError.forbidden("Management endpoint requires proxy admin access");
					}
				}
				next();
			} catch (error) {
				next(error);
			}
		};
	}

	/**
	 * @param authValue
	 * @param updates
	 */
	async assertKeyFieldUpdates(authValue: UserAPIKeyAuth | undefined, updates: Record<string, unknown>): Promise<void> {
		const auth = this._requireAuth(authValue);
		if (updates["permissions"] !== undefined && !isProxyAdmin(auth)) {
			throw ApiError.forbidden("Only proxy admins can change key permissions");
		}
	}

	/**
	 * 创建 key 的判定：代理管理员，或目标团队的团队管理员。
	 * 与 `assertCanCreateKey` 共用同一段判断，路由守卫和界面能力不会各算一套。
	 * @param authValue
	 * @param targetTeamId
	 */
	async canCreateKey(authValue: UserAPIKeyAuth | undefined, targetTeamId?: string | null): Promise<boolean> {
		const auth = this._requireAuth(authValue);
		if (isProxyAdmin(auth)) {
			return true;
		}
		if (!targetTeamId || !auth.user_id) {
			return false;
		}
		const team = await this._repository.findTeamById(targetTeamId);
		return teamRole(team, auth.user_id) === "admin";
	}

	/**
	 * @param authValue
	 * @param targetTeamId
	 */
	async assertCanCreateKey(authValue: UserAPIKeyAuth | undefined, targetTeamId?: string | null): Promise<void> {
		if (!(await this.canCreateKey(authValue, targetTeamId))) {
			throw ApiError.forbidden("Key creation requires proxy admin or team admin access");
		}
	}

	/**
	 * 读取某个认证上下文的能力集合，供 `/auth/session` 下发给界面。
	 *
	 * 只回答「总体上能不能」，不替代对象级判断：某个具体 key 能否修改仍由
	 * `assertKeyAccess` 按它的团队、组织与归属再算一次。
	 * @param authValue
	 */
	async capabilities(authValue: UserAPIKeyAuth | undefined): Promise<AuthorizationCapabilities> {
		const auth = this._requireAuth(authValue);
		if (isProxyAdmin(auth)) {
			return { can_create_key: true, can_modify_keys: true };
		}
		if (isProxyAdminViewer(auth)) {
			return { can_create_key: false, can_modify_keys: false };
		}
		const canCreateKey = Boolean(auth.user_id) && (await this._isTeamAdminAnywhere(auth.user_id as string));
		// 非管理员仍可以改自己的 key：对象级判断在 assertKeyAccess 里按归属再做一次。
		return { can_create_key: canCreateKey, can_modify_keys: Boolean(auth.user_id) };
	}

	/**
	 * 该用户是否在某个团队里是管理员；建 key 必须指定团队，所以这是「能建」的实际条件。
	 * @param userId - 用户 ID
	 */
	private async _isTeamAdminAnywhere(userId: string): Promise<boolean> {
		const memberships = await this._repository.listUserTeamMemberships(userId);
		for (const membership of memberships) {
			if (teamRole(await this._repository.findTeamById(membership.teamId), userId) === "admin") {
				return true;
			}
		}
		return false;
	}

	/**
	 * @param authValue
	 * @param rows
	 * @param action
	 */
	async assertKeyAccess(
		authValue: UserAPIKeyAuth | undefined,
		rows: readonly KeyAuthorizationRow[],
		action: KeyAccessAction,
	): Promise<void> {
		const auth = this._requireAuth(authValue);
		if (isProxyAdmin(auth)) {
			return;
		}
		if (isProxyAdminViewer(auth) && action === "write") {
			throw ApiError.forbidden("Viewer role is read-only");
		}
		for (const row of rows) {
			if (!(await this._canAccessKey(auth, row, action))) {
				throw ApiError.forbidden("Not authorized to access one or more keys");
			}
		}
	}

	/**
	 * @param authValue
	 * @param rows
	 */
	async filterVisibleKeys<T extends KeyAuthorizationRow>(authValue: UserAPIKeyAuth | undefined, rows: readonly T[]): Promise<T[]> {
		const auth = this._requireAuth(authValue);
		if (isProxyAdmin(auth) || isProxyAdminViewer(auth)) {
			return [...rows];
		}
		const visible: T[] = [];
		for (const row of rows) {
			if (await this._canAccessKey(auth, row, "read")) {
				visible.push(row);
			}
		}
		return visible;
	}

	private async _canAccessKey(auth: UserAPIKeyAuth, row: KeyAuthorizationRow, action: KeyAccessAction): Promise<boolean> {
		if ((auth.token && row.token === auth.token) || (auth.user_id && row.userId === auth.user_id)) {
			return true;
		}
		if (row.teamId && auth.user_id) {
			const role = teamRole(await this._repository.findTeamById(row.teamId), auth.user_id);
			if (role === "admin" || (role === "member" && action === "read")) {
				return true;
			}
		}
		if (action === "read" && row.organizationId && row.organizationId === auth.organization_id) {
			return true;
		}
		if (action === "read" && row.projectId && row.projectId === auth.project_id) {
			return true;
		}
		return false;
	}

	private _requireAuth(auth: UserAPIKeyAuth | undefined): UserAPIKeyAuth {
		if (!auth) {
			throw ApiError.unauthorized("Missing authentication context");
		}
		return auth;
	}
}
