import { afterEach, expect, it } from "vitest";
import { setLocale } from "../../platform/i18n/Locale";
import { filterNavigation, visibleNavigation, dashboardHref, dashboardPageFromUrl } from "./NavigationLogic";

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

it("会话页兼容日志准入、独立配置和带前缀的书签", () => {
	const allowed = (enabledInternalPages: string[]) =>
		visibleNavigation({ role: "Internal Viewer", isOrganizationAdmin: false, enabledInternalPages }).flatMap((group) =>
			group.items.map((item) => item.page),
		);
	expect(allowed(["logs"])).toContain("sessions");
	expect(allowed(["sessions"])).toEqual(["sessions"]);
	expect(allowed(["models"])).not.toContain("sessions");
	const path = dashboardHref("sessions", "/gateway/ui/");
	expect(path).toBe("/gateway/ui/sessions");
	expect(dashboardPageFromUrl(new URL(path + "?tab=usage", "https://example.com"), "/gateway/ui")).toBe("sessions");
	expect(dashboardPageFromUrl(new URL("https://example.com/ui/?page=sessions"))).toBe("sessions");
});
