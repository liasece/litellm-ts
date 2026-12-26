import { afterEach, expect, it, vi } from "vitest";
import { endDataSession } from "../../gateway/data/SessionScope";
import { accessCatalogData } from "./AccessCatalogData";

afterEach(() => {
	endDataSession();
	vi.unstubAllGlobals();
});

it.each(["teams", "organizations", "users"] as const)("loads only the directories needed by %s and its forms", async (page) => {
	const transport = vi.fn(async (url: string) => {
		if (url.includes("/team/list")) return Response.json([{ team_id: "team" }]);
		if (url.includes("/organization/list"))
			return Response.json([{ organization_id: "org", organization_alias: "example", litellm_budget_table: null }]);
		if (url.includes("/user/available_roles")) return Response.json({ admin: { ui_label: "Administrator" } });
		if (url.includes("/models?")) return Response.json({ data: [{ id: "example" }] });
		return Response.json({}, { status: 403 });
	});
	vi.stubGlobal("fetch", transport);
	const directory = accessCatalogData(page);
	await directory.load();
	const catalog = directory.catalog.value;
	expect(catalog.models).toEqual([{ value: "example", label: "example" }]);
	if (page === "teams") expect(catalog.organizations[0]?.organization_id).toBe("org");
	else expect(catalog.teams[0]?.team_id).toBe("team");
	if (page === "users") expect(catalog.roles.admin.ui_label).toBe("Administrator");
	expect(transport).toHaveBeenCalledTimes(page === "users" ? 3 : 2);
	directory.dispose();
});
