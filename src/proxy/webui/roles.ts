/**
 * WebUI 角色与管理员校验
 *
 * 角色字符串必须与 Python LiteLLM 的 internal user role 一致，因为 dashboard 直接拿它
 * 做菜单与权限判断；管理员校验则被多个端点复用。这两项与具体端点无关，端点越多越容易
 * 各自复制一份，所以单独放这里，供支撑端点与其子模块共用。
 */

import { ApiError } from "../../core/api/ApiError";
import type { UserAPIKeyAuth } from "../../types/auth";
import { PROXY_ADMIN_ROLE } from "../../types/webUiSession";

export const HTTP_FORBIDDEN = 403;

/**
 * 仅 proxy_admin 可访问（对齐 Python user_role != PROXY_ADMIN → 403 语义）。
 * @param req - 请求（需已经过 authMiddleware）
 * @throws ApiError 401（无 auth）或 403（非 proxy_admin）
 */
export function assertProxyAdmin(req: { readonly auth?: UserAPIKeyAuth }): void {
	const auth = req.auth;
	if (!auth) {
		throw ApiError.unauthorized("Missing admin auth");
	}
	if (auth.user_role !== PROXY_ADMIN_ROLE) {
		throw new ApiError(HTTP_FORBIDDEN, "Proxy admin role required");
	}
}

/** WebUI 支持的用户角色（对齐 Python LiteLLM internal user role 字符串）。 */
export enum WebUiUserRole {
	PROXY_ADMIN = PROXY_ADMIN_ROLE,
	PROXY_ADMIN_VIEWER = "proxy_admin_viewer",
	INTERNAL_USER = "internal_user",
	INTERNAL_USER_VIEWER = "internal_user_viewer",
}
/** dashboard 角色选择器的取值来源，键是内部角色字符串。 */
export const WEB_UI_AVAILABLE_ROLES: Record<WebUiUserRole, AvailableRoleInfo> = {
	[WebUiUserRole.PROXY_ADMIN]: {
		description: "admin over litellm proxy, has all permissions",
		ui_label: "Admin (All Permissions)",
	},
	[WebUiUserRole.PROXY_ADMIN_VIEWER]: {
		description: "view all keys, view all spend",
		ui_label: "Admin (View Only)",
	},
	[WebUiUserRole.INTERNAL_USER]: {
		description: "view/create/delete their own keys, view their own spend",
		ui_label: "Internal User (Create/Delete/View)",
	},
	[WebUiUserRole.INTERNAL_USER_VIEWER]: {
		description: "view their own keys, view their own spend",
		ui_label: "Internal User (View Only)",
	},
};
/** 角色在 WebUI 角色选择器里的说明与展示名。 */
export interface AvailableRoleInfo {
	/** 这个角色的权限说明。 */
	readonly description: string;
	/** 界面上显示的名字。 */
	readonly ui_label: string;
}
