import { describe, expect, it } from "vitest";
import { aliasDraft, aliasValueFromDraft, conversionAliasDraft } from "./ModelAliasDraftLogic";
import { DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION, getModelGroupAliasAllocation, validateModelGroupAliases } from "./ModelGroupAliasLogic";

const DRAFT_BASE = {
	name: "free-model",
	targets: ["upstream-a", "upstream-b"],
	recurse: true,
	allocation: DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
	timezone: "Asia/Shanghai",
	schedule: [],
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
	});
});
