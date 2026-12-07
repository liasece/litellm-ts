export interface WorkerInfo {
	worker_id: string;
	name: string;
	url: string;
}

export interface UiConfig {
	server_root_path: string;
	proxy_base_url: string | null;
	admin_ui_disabled: boolean;
	is_control_plane?: boolean;
	workers?: WorkerInfo[];
}

export interface WebUiSessionInfo {
	authenticated: true;
	user_id: string;
	user_email: string | null;
	user_role: string;
	login_method: string;
	premium_user: boolean;
	disabled_non_admin_personal_key_creation: boolean;
	server_root_path: string;
	/** 能否创建虚拟密钥；服务端 `AuthorizationGuard` 的谓词算好后下发，界面不再按角色名推断。 */
	can_create_key: boolean;
	/** 能否修改虚拟密钥；具体某个 key 仍由对象级授权再判断。 */
	can_modify_keys: boolean;
}

export interface LoginResult {
	redirect_url: string;
	code?: string;
	expires_in?: number;
}

export interface LoginOptions {
	workerId?: string | null;
}
