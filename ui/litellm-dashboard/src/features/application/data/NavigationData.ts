import type { NavigationGroup } from "../support/NavigationModels";

const admins = ["Admin", "Admin Viewer", "proxy_admin", "proxy_admin_viewer", "org_admin"];
const internal = ["Internal User", "Internal Viewer"];
const writers = ["Internal User", "Admin", "proxy_admin"];
const modelAdmins = ["Admin", "proxy_admin", "proxy_admin_viewer", "org_admin"];
// 与后端 isUsageAdmin 对齐，避免 org_admin 看到入口却被 403。
const usageAccountAdmins = ["Admin", "Admin Viewer", "proxy_admin", "proxy_admin_viewer"];

/**
 * 侧边栏分区。模型管理与用量统计各自成组：组内每一项都是一个独立页面，
 * 不再是页面内的标签页，所以新增一项等于新增一条路由，见 WebUiPaths 的 pagePaths。
 */
export const navigationGroups: readonly NavigationGroup[] = [
	{
		label: "AI GATEWAY",
		items: [
			{ page: "api-keys", label: "Virtual Keys", icon: "KeyRound" },
			{ page: "llm-playground", label: "Playground", icon: "Play", roles: writers },
			{ page: "search-tools", label: "Search Tools", icon: "Search" },
		],
	},
	{
		label: "MODEL MANAGEMENT",
		items: [
			{ page: "models", label: "All Models", icon: "Layers", roles: writers },
			{ page: "models-credentials", label: "LLM Credentials", icon: "Lock", roles: modelAdmins },
			{ page: "models-retries", label: "Model Retry Settings", icon: "RotateCcw", roles: modelAdmins },
			{ page: "models-aliases", label: "Model Group Alias", icon: "GitBranch", roles: modelAdmins },
			{ page: "models-codex-api", label: "Codex API", icon: "Bot", roles: modelAdmins },
			{ page: "models-prices", label: "Price Data Reload", icon: "CircleDollarSign", roles: modelAdmins },
		],
	},
	{
		label: "USAGE",
		items: [
			{ page: "new_usage", label: "Cost", icon: "BarChart3", roles: [...admins, ...internal] },
			{ page: "usage-models", label: "Model Activity", icon: "BrainCircuit", roles: [...admins, ...internal] },
			{ page: "usage-keys", label: "Key Activity", icon: "Key", roles: [...admins, ...internal] },
			{ page: "usage-endpoints", label: "Endpoint Activity", icon: "Link2", roles: [...admins, ...internal] },
			{ page: "usage-accounts", label: "Upstream Account Activity", icon: "Server", roles: usageAccountAdmins },
			{ page: "usage-quota", label: "Upstream Account Quota", icon: "Scale", roles: admins },
		],
	},
	{
		label: "OBSERVABILITY",
		items: [
			{ page: "logs", label: "Logs", icon: "ScrollText" },
			{ page: "sessions", label: "Sessions", icon: "MessageSquare" },
			{ page: "speed", label: "Speed", icon: "Zap", roles: [...admins, ...internal] },
			{ page: "privacy", label: "Privacy", icon: "Shield", roles: admins },
		],
	},
	{
		label: "ACCESS CONTROL",
		collapsible: true,
		items: [
			{ page: "teams", label: "Teams", icon: "Users" },
			{ page: "users", label: "Internal Users", icon: "UserRound", roles: admins },
			{ page: "organizations", label: "Organizations", icon: "Layers", roles: admins },
		],
	},
	{
		label: "SETTINGS",
		roles: admins,
		items: [
			{ page: "subscriptions", label: "Subscriptions", icon: "PlugZap", roles: admins },
			{ page: "builtin-capabilities", label: "Built-in Capabilities", icon: "Wrench", roles: admins },
			{ page: "router-settings", label: "Router Settings", icon: "Cog", roles: admins },
			{ page: "admin-panel", label: "Admin Settings", icon: "Settings", roles: admins },
		],
	},
];

/**
 * 拆分标签页时沿用旧的页面 id 作为准入别名。
 * `enabled_ui_pages_internal_users` 里存的是拆分前的 id（`models`、`new_usage`），
 * 不认别名会让老配置把新页面全部隐藏。
 */
const pageAccessAliases: Readonly<Record<string, string>> = {
	sessions: "logs",
	"models-credentials": "models",
	"models-retries": "models",
	"models-aliases": "models",
	"models-codex-api": "models",
	"models-prices": "models",
	"usage-models": "new_usage",
	"usage-keys": "new_usage",
	"usage-endpoints": "new_usage",
};

export function pageAccessAlias(page: string): string | undefined {
	return pageAccessAliases[page];
}

export { pathPages, pagePaths } from "../../../../../../src/shared/WebUiPaths";
