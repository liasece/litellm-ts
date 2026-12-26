import { afterEach, expect, it, vi } from "vitest";
import { loadKeyCatalog } from "../data/KeyCatalogData";
import { createVirtualKeysStore } from "./VirtualKeysStore";

afterEach(() => vi.unstubAllGlobals());

it("opens the key list with ownership filters and requests create options only on demand", async () => {
	const calls: string[] = [];
	vi.stubGlobal("fetch", async (input: string) => {
		const path = new URL(input, "https://example.invalid").pathname;
		calls.push(path);
		if (path === "/team/list") return Response.json([{ team_id: "demo" }]);
		if (path === "/organization/list") return Response.json([{ organization_id: "org" }]);
		if (path === "/get/ui_settings") return Response.json({ values: { disable_custom_api_keys: true } });
		if (path === "/user/available_roles") return Response.json({ user: {} });
		return Response.json({ data: [{ id: "sample-model" }] });
	});
	const store = createVirtualKeysStore();
	try {
		const directory = await store.catalog();
		expect(calls.sort()).toEqual(["/organization/list", "/team/list"]);
		const create = await loadKeyCatalog(undefined, undefined, directory);
		expect(create).toMatchObject({
			teams: [{ team_id: "demo" }],
			organizations: [{ organization_id: "org" }],
			models: ["sample-model"],
			uiSettings: { disable_custom_api_keys: true },
			userRoles: { user: {} },
		});
		expect(calls.filter((path) => path === "/team/list")).toHaveLength(1);
	} finally {
		store.dispose();
	}
});
