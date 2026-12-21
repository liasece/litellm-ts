import { afterEach, expect, it } from "vitest";
import { setLocale } from "../../platform/i18n/Locale";
import { filterNavigation, visibleNavigation, dashboardHref } from "./NavigationLogic";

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
