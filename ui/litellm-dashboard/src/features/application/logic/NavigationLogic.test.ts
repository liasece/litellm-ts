import { afterEach, expect, it } from "vitest";
import { setLocale } from "../../platform/i18n/Locale";
import { organizeNavigation, filterNavigation, visibleNavigation, dashboardHref } from "./NavigationLogic";

afterEach(() => setLocale("en-US"));

it("searches accessible pages in both languages while preserving legacy permissions and paths", () => {
	const groups = visibleNavigation({ role: "Internal User", isOrganizationAdmin: false, enabledInternalPages: ["new_usage"] });
	setLocale("zh-CN");
	const results = (search: string) =>
		filterNavigation(groups, search).flatMap((group) => group.items.map((item) => dashboardHref(item.page)));
	expect(results("模型用量")).toEqual(["/ui/usage/models"]);
	setLocale("en-US");
	expect(results("模型用量")).toEqual(["/ui/usage/models"]);
	expect(results(" model ACTIVITY ")).toEqual(results("模型用量"));
	expect(results("上游账号")).toEqual([]);
	expect(results("logs")).toEqual([]);
	expect(results("")).toContain("/ui/usage/cost");
});

it("moves allowed favorites once, restores their original groups for search and drops revoked pages", () => {
	const groups = visibleNavigation({ role: "Internal User", isOrganizationAdmin: false, enabledInternalPages: ["logs", "models"] });
	const favorites = ["models", "users", "logs", "logs", "old-page"];
	const menu = organizeNavigation(groups, favorites, "");
	expect(menu[0].items.map((item) => item.page)).toEqual(["models", "logs"]);
	expect(menu.flatMap((group) => group.items).filter((item) => item.page === "models")).toHaveLength(1);
	expect(organizeNavigation(groups, favorites, "模型管理")).toEqual(filterNavigation(groups, "模型管理"));
	expect(organizeNavigation(groups, favorites, "users")).toEqual([]);
	expect(organizeNavigation(groups, [], "")).toEqual(groups);
});
