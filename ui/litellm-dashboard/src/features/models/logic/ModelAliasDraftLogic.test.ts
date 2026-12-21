import { describe, expect, it } from "vitest";
import { aliasDraft, aliasDraftError, aliasEditorRouterSettings, aliasValueFromDraft, conversionAliasDraft } from "./ModelAliasDraftLogic";
import { DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION, getModelGroupAliasAllocation, validateModelGroupAliases } from "./ModelGroupAliasLogic";

const DRAFT_BASE = {
	name: "free-model",
	names: [],
	targets: ["upstream-a", "upstream-b"],
	recurse: true,
	allocation: DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
	timezone: "Asia/Shanghai",
	schedule: [],
	fallbackTargets: [],
	fallbackRecurse: true,
};

describe("alias draft allocation round-trip", () => {
	it("reads and writes the allocation rule without losing the declared targets", () => {
		const draft = aliasDraft("free-model", { targets: ["upstream-a", "upstream-b"], allocation: "balanced" });
		expect(draft.allocation).toBe("balanced");
		expect(aliasValueFromDraft(draft)).toEqual({ targets: ["upstream-a", "upstream-b"], allocation: "balanced" });
	});

	it("keeps the compact string form when allocation stays ordered", () => {
		const draft = aliasDraft("solo", "upstream-a");
		expect(draft.allocation).toBe("ordered");
		expect(aliasValueFromDraft(draft)).toBe("upstream-a");
	});

	it("drops the field when an alias goes back to ordered", () => {
		const original = { targets: ["upstream-a", "upstream-b"], allocation: "least-recently-used" as const };
		const value = aliasValueFromDraft({ ...DRAFT_BASE, allocation: "ordered" }, original);
		expect(value).toEqual({ targets: ["upstream-a", "upstream-b"] });
		expect(getModelGroupAliasAllocation(value)).toBe("ordered");
	});

	it("preserves fields the editor does not understand", () => {
		const value = aliasValueFromDraft(
			{ ...DRAFT_BASE, allocation: "balanced" },
			{ targets: ["upstream-a", "upstream-b"], hidden: true },
		);
		expect(value).toEqual({ targets: ["upstream-a", "upstream-b"], hidden: true, allocation: "balanced" });
	});

	it("starts converted overrides on the historical default", () => {
		const draft = conversionAliasDraft({
			model_name: "public-name",
			model_info: { override_model_name: "upstream-a" },
		} as never);
		expect(draft.allocation).toBe(DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION);
		expect(draft.names).toEqual([]);
		expect(draft.maxParallelRequests).toBeNull();
	});

	it("round-trips the alias concurrency limit and omits it when unlimited", () => {
		const draft = aliasDraft("free-model", { targets: ["upstream-a"], max_parallel_requests: 2 });
		expect(draft.maxParallelRequests).toBe(2);
		expect(aliasValueFromDraft(draft)).toEqual({ targets: ["upstream-a"], max_parallel_requests: 2 });
		expect(aliasValueFromDraft({ ...draft, maxParallelRequests: null }, { targets: ["upstream-a"], max_parallel_requests: 2 })).toBe(
			"upstream-a",
		);
	});

	it("round-trips additional names and drops the field when they are removed", () => {
		const draft = aliasDraft("claude-fast", { targets: ["claude-sonnet"], names: ["claude-quick", "claude-turbo"] });
		expect(draft.names).toEqual(["claude-quick", "claude-turbo"]);
		expect(aliasValueFromDraft(draft)).toEqual({ targets: ["claude-sonnet"], names: ["claude-quick", "claude-turbo"] });
		expect(aliasValueFromDraft({ ...draft, names: [] })).toBe("claude-sonnet");
	});

	it("reads the alias fallback chain from router_settings", () => {
		const router = { fallbacks: [{ "free-model": ["upstream-c"] }] };
		const draft = aliasDraft("free-model", { targets: ["upstream-a"] }, router);
		expect(draft.fallbackTargets).toEqual(["upstream-c"]);
		expect(draft.fallbackRecurse).toBe(true);
	});

	it("defaults the fallback chain to empty when router_settings is absent", () => {
		const draft = aliasDraft("free-model", { targets: ["upstream-a"] });
		expect(draft.fallbackTargets).toEqual([]);
	});

	it("writes the alias table and its fallback chain together", () => {
		const router = { fallbacks: [{ "free-model": ["old-target"] }, { other: ["other-target"] }] };
		const draft = aliasDraft("free-model", { targets: ["upstream-a"] }, router);
		const body = aliasEditorRouterSettings(router, { "free-model": { targets: ["upstream-a"] } }, draft, "free-model");
		expect(body.model_group_alias).toEqual({ "free-model": { targets: ["upstream-a"] } });
		expect(body.fallbacks).toEqual([{ "free-model": ["old-target"] }, { other: ["other-target"] }]);
	});

	it("migrates the chain to the new key when the alias is renamed", () => {
		const router = { fallbacks: [{ "old-name": ["target-a"] }, { keep: ["target-b"] }] };
		const draft = { ...DRAFT_BASE, name: "new-name", fallbackTargets: ["target-c"] };
		const body = aliasEditorRouterSettings(router, { "new-name": { targets: ["upstream-a"] } }, draft, "old-name");
		expect(body.fallbacks).toEqual([{ "new-name": ["target-c"] }, { keep: ["target-b"] }]);
	});

	it("rejects duplicate, self-referential and globally conflicting names", () => {
		expect(() =>
			validateModelGroupAliases({
				group: { targets: ["upstream-b"], names: ["taken"] },
				other: { targets: ["upstream-c"], names: ["taken"] },
			}),
		).toThrow(/declared by both/);
		expect(aliasDraftError({ ...DRAFT_BASE, names: ["taken"] }, { group: { targets: ["upstream-b"], names: ["taken"] } })).toMatch(
			/already exists/,
		);
		expect(() => validateModelGroupAliases({ "free-model": { targets: ["upstream-a"], names: ["free-model"] } })).toThrow(/map key/);
		expect(() => validateModelGroupAliases({ "free-model": { targets: ["upstream-a"], names: ["dup", "dup"] } })).toThrow(/duplicates/);
	});
});

describe("alias allocation validation", () => {
	it("accepts every declared strategy", () => {
		for (const allocation of ["ordered", "balanced", "least-recently-used"] as const) {
			expect(() => validateModelGroupAliases({ alias: { targets: ["a", "b"], allocation } })).not.toThrow();
		}
	});

	it("rejects values the backend would refuse", () => {
		expect(() => validateModelGroupAliases({ alias: { targets: ["a", "b"], allocation: "round-robin" } })).toThrow(/allocation/);
		expect(() => validateModelGroupAliases({ alias: { targets: ["a"], max_parallel_requests: 0 } })).toThrow(/max_parallel_requests/);
		expect(() => validateModelGroupAliases({ alias: { targets: ["a"], max_parallel_requests: 1.5 } })).toThrow(/max_parallel_requests/);
	});
});
