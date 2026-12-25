import { afterEach, expect, it, vi } from "vitest";
import { createMemberEditorStore } from "./MemberEditorStore";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function fixture() {
	vi.useFakeTimers();
	const requests: { url: URL; signal: AbortSignal | undefined | null; finish: (id: string) => void }[] = [];
	vi.stubGlobal(
		"fetch",
		(url: string, init: RequestInit) =>
			new Promise<Response>((resolve) => {
				requests.push({
					url: new URL(url, "https://example.invalid"),
					signal: init.signal,
					finish: (id) =>
						resolve(
							Response.json({
								users: [{ user_id: id, user_email: id + "@example.test" }],
								total: 1,
								page: 1,
								page_size: 20,
							}),
						),
				});
			}),
	);
	return { store: createMemberEditorStore(), requests };
}

it.each(["clear", "reset", "dispose"])(
	"settles loading immediately on %s even if a previous member search ignores cancellation",
	async (action) => {
		const { store, requests } = fixture();
		store.search("a", "user_email");
		await vi.advanceTimersByTimeAsync(300);
		expect(store.state.loading).toBe(true);
		if (action === "clear") store.search("", "user_email");
		else if (action === "reset") store.reset(undefined, "internal_user");
		else store.dispose();
		expect(requests[0].signal?.aborted).toBe(true);
		expect(store.state.loading).toBe(false);
		requests[0].finish("late");
		await vi.runAllTimersAsync();
		expect(store.state.options).toEqual([]);
		if (action === "reset") expect(store.state.draft).toEqual({ role: "internal_user" });
		store.dispose();
	},
);

it("uses the user-list ID filter and keeps a newer selection when an email search finishes last", async () => {
	const { store, requests } = fixture();
	store.search("old", "user_email");
	await vi.advanceTimersByTimeAsync(300);
	store.search(" new ", "user_id");
	await vi.advanceTimersByTimeAsync(300);
	expect(requests[1].url.searchParams.get("user_ids")).toBe("new");
	requests[1].finish("new");
	await vi.runAllTimersAsync();
	store.select("new");
	requests[0].finish("old");
	await vi.runAllTimersAsync();
	expect(store.state.draft).toMatchObject({ user_id: "new", user_email: "new@example.test" });
	expect(store.state.options.some((row) => row.user_id === "old")).toBe(false);
	store.select(null);
	expect(store.state.draft.user_id).toBeFalsy();
	expect(store.state.draft.user_email).toBeFalsy();
	store.dispose();
});
