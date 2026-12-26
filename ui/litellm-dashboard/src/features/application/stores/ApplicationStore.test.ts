import { expect, it, vi } from "vitest";
import { applicationApi } from "../data/ApplicationData";
import { createApplicationStore } from "./ApplicationStore";

it("publishes navigation and documentation settings without waiting for directories and discards old session reads", async () => {
	let finish!: (teams: { team_id: string; members_with_roles: [] }[]) => void;
	const teams = vi.fn(
		() =>
			new Promise<{ team_id: string; members_with_roles: [] }[]>((resolve) => {
				finish = resolve;
			}),
	);
	let resolveOrganizations!: (value: []) => void;
	const store = createApplicationStore({
		...applicationApi,
		settings: async () => ({ enabled_ui_pages_internal_users: ["logs"] }),
		proxySettings: async () => ({ PROXY_BASE_URL: "https://example.org" }),
		organizations: () =>
			new Promise<[]>((resolve) => {
				resolveOrganizations = resolve;
			}),
		teams,
	});
	const initialization = store.initialize();
	await Promise.resolve();
	expect(store.state.settings.enabled_ui_pages_internal_users).toEqual(["logs"]);
	expect(store.state.proxySettings.PROXY_BASE_URL).toBe("https://example.org");
	expect(teams).not.toHaveBeenCalled();
	const reading = store.ensureTeams();
	void store.ensureTeams();
	expect(teams).toHaveBeenCalledTimes(1);
	store.clear();
	finish([{ team_id: "former", members_with_roles: [] }]);
	resolveOrganizations([]);
	await Promise.all([initialization, reading]);
	expect(store.state.teams).toEqual([]);
	const next = store.ensureTeams();
	finish([{ team_id: "current", members_with_roles: [] }]);
	await next;
	expect(store.state.teams.map((t) => t.team_id)).toEqual(["current"]);
});
