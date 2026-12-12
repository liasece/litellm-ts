import { t, messageMatches } from "../../platform/i18n/Locale";
import { navigationGroups, pageAccessAlias, pagePaths, pathPages } from "../data/NavigationData";
import type { NavigationAccess, NavigationGroup } from "../support/NavigationModels";

/**
 * Legacy `?page=` ids whose Vue page was retired; keep old bookmarks landing on a live page.
 */
const retiredPageRedirects: Readonly<Record<string, string>> = {
	cliproxy: "subscription-runtime",
	usage: "new_usage",
	"old-usage": "new_usage",
	// 2026-11-19 下线的页面：留一条落点，旧链接不会停在空白页。
	"models-health": "models",
	"usage-mcp": "new_usage",
	"logging-and-alerts": "admin-panel",
	"cost-tracking": "admin-panel",
};

export function dashboardPageFromUrl(url: URL, uiBase = "/ui"): string {
	const base = "/" + uiBase.replace(/^\/+|\/+$/g, "");
	const relative =
		url.pathname === base
			? ""
			: url.pathname.startsWith(base + "/")
				? url.pathname.slice(base.length + 1).replace(/\/+$/, "")
				: url.pathname.replace(/^\/+|\/+$/g, "");
	const page = pathPages[relative] ?? url.searchParams.get("page") ?? "api-keys";
	return retiredPageRedirects[page] ?? page;
}

export function dashboardHref(page: string, uiBase = "/ui"): string {
	const base = uiBase.replace(/\/$/, "");
	const path = pagePaths[page];
	if (path) return base + "/" + path;
	return base + "/?" + new URLSearchParams({ page }).toString();
}

export function visibleNavigation(access: NavigationAccess): NavigationGroup[] {
	const adminRoles = ["Admin", "Admin Viewer", "proxy_admin", "proxy_admin_viewer", "org_admin"];
	const admin = adminRoles.includes(access.role);
	return navigationGroups
		.filter((group) => !group.roles || group.roles.includes(access.role))
		.map((group) => ({
			...group,
			items: group.items.filter((item) => {
				const organizationAccess = ["users", "organizations"].includes(item.page) && access.isOrganizationAdmin;
				if (item.roles && !item.roles.includes(access.role) && !organizationAccess) return false;
				// 拆分出来的页面沿用原页面 id 判断内部用户可见性，老配置不必改。
				const alias = pageAccessAlias(item.page);
				const configuredPages = access.enabledInternalPages;
				if (
					!admin &&
					configuredPages !== null &&
					!configuredPages.includes(item.page) &&
					!(alias && configuredPages.includes(alias))
				)
					return false;
				return true;
			}),
		}))
		.filter((group) => group.items.length > 0);
}

/** Apply search only after access checks. URLs and permission aliases always use the original page id. */
export function filterNavigation(groups: NavigationGroup[], search: string): NavigationGroup[] {
	const query = search.trim().toLowerCase();
	if (!query) return groups;
	return groups
		.map((group) => ({
			...group,
			items: group.items.filter(
				(item) => item.page.includes(query) || messageMatches(item.label, query) || messageMatches(group.label, query),
			),
		}))
		.filter((group) => group.items.length);
}

export function pageTitle(page: string): string {
	const item = navigationGroups.flatMap((group) => group.items).find((item) => item.page === page);
	if (item) return t(item.label);
	if (page === "login") return t("Sign in");
	if (page === "chat") return t("Playground");
	return t("Dashboard");
}

/** Start from the authorized list so a saved shortcut never grants access to a page. */
export function organizeNavigation(groups: NavigationGroup[], favorites: readonly string[], query: string): NavigationGroup[] {
	// Searching the original groups keeps group keywords useful even after a page moves to Favorites.
	if (query.trim()) return filterNavigation(groups, query);
	const available = new Map(groups.flatMap((group) => group.items.map((item) => [item.page, item] as const)));
	const pinned = [...new Set(favorites)].flatMap((page) => available.get(page) ?? []);
	if (!pinned.length) return groups;
	return [
		{ label: "FAVORITES", items: pinned },
		...groups
			.map((group) => ({ ...group, items: group.items.filter((item) => !favorites.includes(item.page)) }))
			.filter((group) => group.items.length),
	];
}
