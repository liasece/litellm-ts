import { endDataSession } from "../../gateway/data/SessionScope";
import { queryTeams } from "../../access-control/data/AccessData";
import { createModelCatalogData } from "./ModelCatalogData";
import { afterEach, expect, it, vi } from "vitest";
import { createModelsStore } from "../stores/ModelsStore";
import { modelsApi } from "./ModelsData";
import { fetchChoicePage } from "../../selectors/data/PaginatedChoiceData";
import { teamModels, loadKeyCatalog } from "../../virtual-keys/data/KeyCatalogData";
import { routerSettingsData } from "../../router-settings/data/RouterSettingsData";
import { createPlaygroundCatalogData } from "../../playground/data/PlaygroundOptionsData";
import { applicationApi } from "../../application/data/ApplicationData";
import { upstreamQuotaApi } from "../../usage/data/UpstreamQuotaData";
import { subscriptionData } from "../../cliproxy/data/CliProxyData";

afterEach(() => {
	vi.unstubAllGlobals();
});
function fixture() {
	const calls: { url: URL; signal?: AbortSignal | null; finish: (payload: unknown) => void }[] = [];
	vi.stubGlobal(
		"fetch",
		(input: string, init: RequestInit) =>
			new Promise<Response>((resolve) => {
				calls.push({
					url: new URL(input, "https://example.invalid"),
					signal: init.signal,
					finish: (body) => resolve(Response.json(body)),
				});
			}),
	);
	return calls;
}

it("shares the model page without letting the selector cancel the deployment table", async () => {
	const calls = fixture();
	const controller = new AbortController();
	const choice = fetchChoicePage("model", 2, 10, " synth ", controller.signal);
	const table = modelsApi.listModels({ page: 2, size: 10, search: "synth" });
	expect(calls).toHaveLength(1);
	controller.abort();
	await expect(choice).rejects.toMatchObject({ name: "AbortError" });
	expect(calls[0].signal?.aborted).toBe(false);
	calls[0].finish({ data: [{ model_name: "synth", model_info: { id: "id" } }], current_page: 2, total_pages: 3 });
	expect((await table).data[0].model_name).toBe("synth");
});

it("keeps assignable wildcards, expanded models and only-groups queries independent for the same team", async () => {
	const calls = fixture();
	const tasks = [teamModels("ops + dev"), modelsApi.fetchAvailableModels("ops + dev"), modelsApi.fetchAvailableModels("ops + dev", true)];
	expect(calls).toHaveLength(3);
	for (const { url, finish } of calls) {
		const p = url.searchParams;
		expect(p.get("team_id")).toBe("ops + dev");
		const scope = p.get("scope") ?? (p.get("only_model_access_groups") === "True" ? "groups" : "assignable");
		finish({ data: [{ id: scope }] });
	}
	expect(await Promise.all(tasks)).toEqual([["assignable"], ["expand"], ["groups"]]);
});

it("projects shared candidates and proxy settings per consumer even if the playground closes early", async () => {
	const calls = fixture();
	const playground = createPlaygroundCatalogData();
	const first = playground.load();
	const table = modelsApi.fetchRoutableModels(),
		router = routerSettingsData.candidates(),
		settings = applicationApi.proxySettings();
	expect(calls).toHaveLength(2);
	playground.dispose();
	const model = { model_name: "synth", type: "model", mode: "chat" };
	for (const { url, finish } of calls) finish(url.pathname.endsWith("/options") ? { data: [model] } : { available: true });
	await first;
	expect(playground.state.models).toEqual([]);
	expect(await table).toEqual([model]);
	expect(await router).toEqual([model]);
	expect(await settings).toEqual({ available: true });
});

it("keeps trashed accounts out of usage while sharing the same encoded account quota request", async () => {
	const calls = fixture();
	const controller = new AbortController();
	const management = subscriptionData(controller.signal);
	const usage = upstreamQuotaApi.accounts();
	const accounts = management.accounts();
	expect(calls).toHaveLength(2);
	expect(calls[0].url.searchParams.has("include_trashed")).toBe(false);
	expect(calls[1].url.searchParams.get("include_trashed")).toBe("true");
	calls[0].finish({ data: [] });
	calls[1].finish({ data: [] });
	await Promise.all([usage, accounts]);
	const read = management.quota("ops/a");
	const same = upstreamQuotaApi.quota("ops/a");
	expect(calls).toHaveLength(3);
	expect(calls[2].url.pathname.endsWith("/accounts/ops%2Fa/quota")).toBe(true);
	calls[2].finish({
		provider: "synthetic",
		plan: null,
		subscription_expires_at: null,
		windows: [],
		balances: [],
		fetched_at: "2026-01-01",
	});
	expect(await read).toEqual(await same);
});

it("drops completed parts of a mixed catalog if the session changes while the rest is loading", async () => {
	const calls = fixture();
	const keys = loadKeyCatalog();
	const catalog = createModelCatalogData();
	const models = catalog.load("models");
	const firstTeamResult = queryTeams();
	const matches = calls.filter((item) => item.url.pathname.endsWith("/team/list"));
	expect(matches).toHaveLength(1);
	matches[0].finish([{ team_id: "prior-session" }]);
	await firstTeamResult;
	endDataSession();
	for (const call of calls) call.finish({});
	expect((await keys).teams).toEqual([]);
	await models;
	expect(catalog.catalog.teams).toEqual([]);
	catalog.dispose();
});

it("loads only the visible model section and reuses the credentials when opening an editor", async () => {
	const calls = fixture();
	const resource = createModelCatalogData();
	await resource.load("prices");
	expect(calls).toHaveLength(0);
	const first = resource.load("credentials");
	expect(calls).toHaveLength(2);
	for (const call of calls)
		call.finish(call.url.pathname.endsWith("/credentials") ? { credentials: [{ credential_name: "synth" }] } : []);
	await first;
	const editor = resource.load("editor");
	expect(calls.filter(({ url }) => url.pathname.endsWith("/credentials"))).toHaveLength(1);
	for (const call of calls.slice(2)) call.finish({ data: [] });
	await editor;
	expect(resource.catalog.credentials[0].credential_name).toBe("synth");
	resource.dispose();
});

it("shows deployment providers and pricing without the global price map and only refreshes changed rows", async () => {
	const calls = fixture();
	const store = createModelsStore();
	const rows = store.displayed();
	const catalog = createModelCatalogData();
	const visible = catalog.load("models");
	expect(calls.some((call) => call.url.pathname.endsWith("litellm_model_cost_map"))).toBe(false);
	for (const call of calls) call.finish([]);
	await visible;
	const sample = {
		model_name: "public",
		litellm_params: { model: "bare" },
		model_info: { id: "one", litellm_provider: "vendor", input_cost_per_token: 0.000002 },
	};
	const initial = store.load();
	calls.at(-1)?.finish({ data: [sample] });
	await initial;
	const first = rows.value;
	expect(first[0]).toMatchObject({ provider: "vendor", input_cost: 2 });
	const same = store.load({ background: true });
	calls.at(-1)?.finish({ data: [sample] });
	await same;
	expect(rows.value).toBe(first);
	const changed = store.load({ background: true });
	calls.at(-1)?.finish({ data: [{ ...sample, litellm_params: { model: "bare", custom_llm_provider: "override" } }] });
	await changed;
	expect(rows.value[0].provider).toBe("override");
	store.dispose();
	catalog.dispose();
});
