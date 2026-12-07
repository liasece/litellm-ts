import { describe, expect, it } from "vitest";
import { aliasDraft, aliasValueFromDraft, conversionAliasDraft } from "./ModelAliasDraftLogic";
import {
	DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
	getModelGroupAliasAllocation,
	validateModelGroupAliases,
	type ModelGroupAliasValue,
} from "./ModelGroupAliasLogic";

const DRAFT_BASE = {
	name: "free-model",
	targets: ["upstream-a", "upstream-b"],
	recurse: true,
	allocation: DEFAULT_MODEL_GROUP_ALIAS_ALLOCATION,
	hidden: false,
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
		// 配置来自服务端 JSON，可能出现前端还没建模的字段；保存时不能顺手丢掉。
		const original = { targets: ["upstream-a", "upstream-b"], owner: "team-a" } as unknown as ModelGroupAliasValue;
		const value = aliasValueFromDraft({ ...DRAFT_BASE, allocation: "balanced" }, original);
		expect(value).toEqual({ targets: ["upstream-a", "upstream-b"], owner: "team-a", allocation: "balanced" });
	});

	it("writes the hidden switch into the object form that can express it", () => {
		const draft = aliasDraft("quiet", "upstream-a");
		expect(draft.hidden).toBe(false);
		// 字符串形态表达不了 hidden，打开开关后必须换成对象
		expect(aliasValueFromDraft({ ...draft, hidden: true })).toEqual({ targets: ["upstream-a"], hidden: true });
	});

	it("clears the hidden switch when it is turned back off", () => {
		const value = aliasValueFromDraft({ ...DRAFT_BASE, hidden: false }, { targets: ["upstream-a", "upstream-b"], hidden: true });
		expect(value).toEqual({ targets: ["upstream-a", "upstream-b"] });
		expect(aliasDraft("quiet", value as never).hidden).toBe(false);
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
