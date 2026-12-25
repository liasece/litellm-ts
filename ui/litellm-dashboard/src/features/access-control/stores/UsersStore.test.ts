import { createOrganizationDetailStore } from "./OrganizationDetailStore";
import { afterEach, expect, it, vi } from "vitest";
import { createUsersStore } from "./UsersStore";
import { createUserDetailStore } from "./UserDetailStore";
import { createTeamSelectionStore } from "./TeamSelectionStore";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function fixture() {
	const requests: { params: URLSearchParams; signal?: AbortSignal | null; respond: (body: unknown) => void }[] = [];
	vi.stubGlobal(
		"fetch",
		(url: string, init: RequestInit) =>
			new Promise<Response>((resolve) =>
				requests.push({
					params: new URL(url, "https://example.invalid").searchParams,
					signal: init.signal,
					respond: (body) => resolve(Response.json(body)),
				}),
			),
	);
	return requests;
}

it("clears the email and date range in one request while retaining the organization scope", async () => {
	const requests = fixture();
	const empty = { users: [], total: 0 };
	const store = createUsersStore(["org-a"]);
	const range = store.setTimeRange({ key: "updated_at", after: "2026-01-01", before: "2026-02-01" });
	requests[0].respond(empty);
	await range;
	const filter = store.filter({ email: "demo@example.com" });
	expect(Object.fromEntries(requests[1].params)).toMatchObject({ user_email: "demo@example.com", updated_after: "2026-01-01" });
	requests[1].respond(empty);
	await filter;
	store.state.page = 3;
	const reset = store.reset();
	expect(requests).toHaveLength(3);
	expect(Object.fromEntries(requests[2].params)).toMatchObject({ organization_ids: "org-a", page: "1" });
	for (const key of ["user_email", "updated_after", "updated_before"]) expect(requests[2].params.has(key)).toBe(false);
	requests[2].respond(empty);
	await reset;
	store.dispose();
});

it("waits for the organization scope and drops user results after a scope change", async () => {
	const requests = fixture();
	const store = createUsersStore(null);
	await store.refresh();
	expect(requests).toHaveLength(0);
	const first = store.setScope(["a"]);
	const next = store.setScope(["b"]);
	expect(requests[0].signal?.aborted).toBe(true);
	requests[1].respond({ users: [{ user_id: "b" }], total: 1 });
	await next;
	requests[0].respond({ users: [{ user_id: "a" }], total: 1 });
	await first;
	expect(store.rows.value.map((user) => user.user_id)).toEqual(["b"]);
	await store.setScope(null);
	expect(store.state.loading).toBe(false);
	expect(store.rows.value).toEqual([]);
	expect(requests).toHaveLength(2);
	store.dispose();
});

it("does not start team reads for a user whose drawer closed", async () => {
	const requests = fixture();
	const store = createUserDetailStore("a", vi.fn(), vi.fn());
	const read = store.refresh();
	store.dispose();
	requests[0].respond({ user_info: { user_id: "a", teams: ["t"] } });
	await read;
	expect(requests).toHaveLength(1);
	expect(store.state.loading).toBe(false);
	expect(store.data.value).toBe(null);
});

it("expires a team selector's rows and queued search when authorization is lost", async () => {
	vi.useFakeTimers();
	const requests = fixture();
	const scope = { authorized: true, userId: "u", role: "Internal User", pageSize: 10 };
	const store = createTeamSelectionStore(() => scope);
	const first = store.refresh();
	expect(requests[0].params.get("user_id")).toBe("u");
	requests[0].respond({ teams: [{ team_id: "a" }], total: 1 });
	await first;
	expect(store.options.value).toHaveLength(1);
	store.queue("b");
	scope.authorized = false;
	await store.refresh();
	await vi.runAllTimersAsync();
	expect(requests).toHaveLength(1);
	expect(store.teams.value).toEqual([]);
	expect(store.loading.value).toBe(false);
	store.dispose();
});

it("re-fetches the persisted profile after a write even with an earlier read in flight", async () => {
	vi.useFakeTimers();
	const requests = fixture();
	const notify = vi.fn();
	const store = createUserDetailStore("u", vi.fn(), notify);
	const read = store.refresh();
	const save = store.save({ user_id: "u", user_role: "draft" });
	requests[1].respond({});
	await vi.runAllTimersAsync();
	expect(requests[0].signal?.aborted).toBe(true);
	requests[2].respond({ user_info: { user_id: "u", user_role: "persisted" } });
	await save;
	requests[0].respond({ user_info: { user_id: "u", user_role: "old" } });
	await read;
	expect(store.data.value?.user_role).toBe("persisted");
	expect(store.state.pending).toBe(false);
	expect(notify).toHaveBeenCalledTimes(1);
	store.dispose();
});

it("loads organization details with a missing budget projection and an unassigned member role", async () => {
	const requests = fixture();
	const store = createOrganizationDetailStore("org", vi.fn());
	const initial = store.refresh();
	requests[0].respond({
		organization_id: "org",
		organization_alias: "Ops",
		budget_id: "budget-id",
		litellm_budget_table: null,
		members: [{ user_id: "u", user_role: null }],
	});
	await initial;
	expect(store.data.value?.organization_id).toBe("org");
	expect(store.data.value?.litellm_budget_table).toBeNull();
	expect(store.data.value?.members[0].role).toBe("");
	store.dispose();
});
