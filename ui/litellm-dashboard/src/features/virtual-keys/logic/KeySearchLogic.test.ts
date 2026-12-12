import { describe, expect, it } from "vitest";
import { keySearchDraft, safeKeySearch, keySearchFilters } from "./KeySearchLogic";
import type { KeyFilters } from "../support/VirtualKeyModels";

const base: KeyFilters = { team: "team-a", organization: "", alias: "", user: "", hash: "" };

describe("virtual key quick search", () => {
	it("only exposes the digest of a pasted key to the list query and active filter", async () => {
		const input = "sk-" + "test-input";
		const term = await safeKeySearch(input);
		expect(term).toMatch(/^[a-f0-9]{64}$/);
		const filters = keySearchFilters(base, term);
		expect(filters.hash).toBe(term);
		expect(keySearchDraft(filters)).toBe(term);
		expect(await safeKeySearch(term)).toBe(term);
		expect(await safeKeySearch("  checkout  ")).toBe("checkout");
	});

	it("keeps team, organization and user filters while replacing the key condition", () => {
		const next = keySearchFilters({ ...base, alias: "old-alias", hash: "old-hash" }, "billing");
		expect(next).toEqual({ team: "team-a", organization: "", alias: "billing", user: "", hash: "" });
	});

	it("clears both key fields when the search box is emptied", () => {
		expect(keySearchFilters({ ...base, alias: "old-alias" }, "")).toEqual(base);
	});

	it("shows the active key condition in the search box", () => {
		expect(keySearchDraft({ ...base, alias: "billing" })).toBe("billing");
		expect(keySearchDraft({ ...base, hash: "abc123" })).toBe("abc123");
	});
});
