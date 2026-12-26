import { describe, expect, it } from "vitest";
import {
	type AliasMergeOptions,
	aliasRecordFor,
	aliasSignature,
	aliasValuesEquivalent,
	mergeAliasName,
	mergeCandidates,
	mergeableAliasNames,
	promoteAliasName,
	splitAliasName,
	transferAliasName,
	transferCandidates,
} from "./ModelAliasGroupingLogic";
import type { ModelGroupAliases } from "./ModelGroupAliasLogic";

describe("alias equivalence", () => {
	it("treats string, array, targets and legacy model as the same single target", () => {
		const signature = aliasSignature("upstream-a");
		expect(aliasSignature(["upstream-a"])).toBe(signature);
		expect(aliasSignature({ targets: ["upstream-a"] })).toBe(signature);
		expect(aliasSignature({ model: "upstream-a" })).toBe(signature);
	});

	it("ignores names but keeps routing fields", () => {
		const plain = { targets: ["a", "b"], allocation: "balanced" as const };
		expect(aliasValuesEquivalent({ ...plain, names: ["x", "y"] }, plain)).toBe(true);
		expect(aliasValuesEquivalent({ ...plain, hidden: true }, plain)).toBe(false);
		expect(aliasValuesEquivalent({ ...plain, recurse: false }, plain)).toBe(false);
		expect(aliasValuesEquivalent({ ...plain, allocation: "ordered" }, plain)).toBe(false);
	});

	it("normalizes recurring schedule order and ignores timezone without a schedule", () => {
		const morning = { start: "06:00", end: "12:00", model: "a" };
		const evening = { start: "18:00", end: "23:00", model: "b" };
		const left = { targets: ["a"], timezone: "Asia/Shanghai", schedule: [morning, evening] };
		const right = { targets: ["a"], timezone: "Asia/Shanghai", schedule: [evening, morning] };
		expect(aliasValuesEquivalent(left, right)).toBe(true);
		expect(aliasValuesEquivalent({ targets: ["a"], timezone: "UTC" }, { targets: ["a"] })).toBe(true);
	});

	it("keeps unknown fields in the comparison", () => {
		expect(aliasValuesEquivalent({ targets: ["a"], future_flag: true } as never, { targets: ["a"], future_flag: false } as never)).toBe(
			false,
		);
	});
});

describe("alias split and merge", () => {
	const grouped: ModelGroupAliases = {
		"claude-fast": { targets: ["claude-sonnet"], names: ["claude-quick", "claude-turbo"] },
		"claude-sonnet": { targets: ["claude-sonnet"] },
	};

	it("finds the owning record for primary and additional names", () => {
		expect(aliasRecordFor(grouped, "claude-fast")?.key).toBe("claude-fast");
		expect(aliasRecordFor(grouped, "claude-quick")?.key).toBe("claude-fast");
		expect(aliasRecordFor(grouped, "missing")).toBeUndefined();
	});

	it("lists only equivalent records as merge candidates without router settings", () => {
		expect(mergeCandidates(grouped, "claude-fast").map((candidate) => candidate.key)).toEqual(["claude-sonnet"]);
		expect(mergeCandidates(grouped, "claude-sonnet").map((candidate) => candidate.key)).toEqual(["claude-fast"]);
	});

	it("splits an additional name into a record placed after the source", () => {
		const next = splitAliasName(grouped, "claude-quick");
		expect(next["claude-fast"]).toEqual({ targets: ["claude-sonnet"], names: ["claude-turbo"] });
		expect(next["claude-quick"]).toEqual({ targets: ["claude-sonnet"] });
		expect(Object.keys(next)).toEqual(["claude-fast", "claude-quick", "claude-sonnet"]);
	});

	it("drops names when the last additional name is split out", () => {
		const next = splitAliasName({ only: { targets: ["a"], names: ["extra"] } }, "extra");
		expect(next["only"]).toEqual({ targets: ["a"] });
		expect(next["extra"]).toEqual({ targets: ["a"] });
	});

	it("refuses to split a primary name", () => {
		expect(() => splitAliasName(grouped, "claude-fast")).toThrow(/additional name/);
	});

	it("merges an additional name and keeps the rest of the source record", () => {
		const next = mergeAliasName(grouped, "claude-quick", "claude-sonnet");
		expect(next["claude-fast"]).toEqual({ targets: ["claude-sonnet"], names: ["claude-turbo"] });
		expect(next["claude-sonnet"]).toEqual({ targets: ["claude-sonnet"], names: ["claude-quick"] });
	});

	it("re-keys the source when the primary name is merged and other names remain", () => {
		const next = mergeAliasName(grouped, "claude-fast", "claude-sonnet");
		expect(next["claude-fast"]).toBeUndefined();
		expect(next["claude-quick"]).toEqual({ targets: ["claude-sonnet"], names: ["claude-turbo"] });
		expect(next["claude-sonnet"]).toEqual({ targets: ["claude-sonnet"], names: ["claude-fast"] });
	});

	it("deletes a single-name source when it is merged", () => {
		const next = mergeAliasName({ solo: "a", target: ["a"] }, "solo", "target");
		expect(next["solo"]).toBeUndefined();
		expect(next["target"]).toEqual({ targets: ["a"], names: ["solo"] });
	});

	it("preserves a legacy model target and existing names on the target", () => {
		const next = mergeAliasName(
			{ source: { model: "a", hidden: true }, target: { model: "a", hidden: true, names: ["existing"] } },
			"source",
			"target",
		);
		expect(next["target"]).toEqual({ model: "a", hidden: true, names: ["existing", "source"] });
	});

	it("refuses to merge into a different configuration or itself", () => {
		expect(() => mergeAliasName({ source: "a", target: "b" }, "source", "target")).toThrow(/identical/);
		expect(() => mergeAliasName(grouped, "claude-fast", "claude-fast")).toThrow(/itself/);
	});

	it("moves all source names when carryAllNames is set", () => {
		const next = mergeAliasName(grouped, "claude-quick", "claude-sonnet", { carryAllNames: true });
		expect(next["claude-fast"]).toBeUndefined();
		expect(next["claude-sonnet"]).toEqual({
			targets: ["claude-sonnet"],
			names: ["claude-fast", "claude-quick", "claude-turbo"],
		});
	});
});

describe("alias primary promotion", () => {
	const grouped: ModelGroupAliases = {
		main: { targets: ["final"], hidden: true, recurse: false, names: ["second", "third"] },
		other: "upstream",
	};

	it("re-keys the record and rotates the old primary into the name list", () => {
		const next = promoteAliasName(grouped, "second");
		expect(Object.keys(next)).toEqual(["second", "other"]);
		expect(next["main"]).toBeUndefined();
		expect(next["second"]).toEqual({
			targets: ["final"],
			hidden: true,
			recurse: false,
			names: ["main", "third"],
		});
		expect(next["other"]).toBe("upstream");
	});

	it("keeps the route and the remaining names when promoting the last additional name", () => {
		const next = promoteAliasName({ main: { model: "final", names: ["second"] } }, "second");
		expect(next).toEqual({ second: { model: "final", names: ["main"] } });
	});

	it("refuses a missing name or the current primary name", () => {
		expect(() => promoteAliasName(grouped, "missing")).toThrow(/does not exist/);
		expect(() => promoteAliasName(grouped, "main")).toThrow(/additional name/);
	});
});

describe("alias transfer", () => {
	const grouped: ModelGroupAliases = {
		"claude-fast": { targets: ["claude-sonnet"], names: ["claude-quick", "claude-turbo"] },
		"claude-sonnet": { targets: ["claude-sonnet"] },
		"other-route": { targets: ["other-upstream"], names: ["other-name"] },
	};

	it("lists every other alias as a transfer target", () => {
		expect(transferCandidates(grouped, "claude-quick").map((candidate) => candidate.key)).toEqual(["claude-sonnet", "other-route"]);
		expect(transferCandidates(grouped, "claude-fast").map((candidate) => candidate.key)).toEqual(["claude-sonnet", "other-route"]);
		expect(transferCandidates(grouped, "missing")).toEqual([]);
	});

	it("transfers an additional name without changing the source route", () => {
		const next = transferAliasName(grouped, "claude-quick", "other-route");
		expect(next["claude-fast"]).toEqual({ targets: ["claude-sonnet"], names: ["claude-turbo"] });
		expect(next["other-route"]).toEqual({ targets: ["other-upstream"], names: ["other-name", "claude-quick"] });
	});

	it("re-keys the source when its primary name is transferred", () => {
		const next = transferAliasName(grouped, "claude-fast", "other-route");
		expect(next["claude-fast"]).toBeUndefined();
		expect(next["claude-quick"]).toEqual({ targets: ["claude-sonnet"], names: ["claude-turbo"] });
		expect(next["other-route"]).toEqual({ targets: ["other-upstream"], names: ["other-name", "claude-fast"] });
	});

	it("moves every source name when requested", () => {
		const next = transferAliasName(grouped, "claude-quick", "other-route", { carryAllNames: true });
		expect(next["claude-fast"]).toBeUndefined();
		expect(next["other-route"]).toEqual({
			targets: ["other-upstream"],
			names: ["other-name", "claude-fast", "claude-quick", "claude-turbo"],
		});
	});

	it("deletes a single-name source and folds a string target into an object", () => {
		const next = transferAliasName({ solo: "a", target: "b" }, "solo", "target");
		expect(next).toEqual({ target: { targets: ["b"], names: ["solo"] } });
	});

	it("refuses a missing target or transferring into itself", () => {
		expect(() => transferAliasName(grouped, "claude-quick", "missing")).toThrow(/Target alias/);
		expect(() => transferAliasName(grouped, "claude-quick", "claude-fast")).toThrow(/itself/);
	});
});
describe("direct merge in both directions", () => {
	const routerSettings = { fallbacks: [] };
	const mergeOptions = { routerSettings, modelOverrides: {} };
	const chain: ModelGroupAliases = {
		opus: "claude-opus",
		"claude-opus": "gpt-6-astra",
		"gpt-6-astra": "gpt-6.2-astra",
	};

	it("offers direct links in both directions", () => {
		expect(mergeCandidates(chain, "opus", mergeOptions)).toMatchObject([{ key: "claude-opus", redirect: true }]);
		expect(mergeCandidates(chain, "claude-opus", mergeOptions)).toMatchObject([
			{ key: "gpt-6-astra", redirect: true, reverse: false },
			{ key: "opus", redirect: false, reverse: true },
		]);
		expect(mergeCandidates(chain, "gpt-6-astra", mergeOptions)).toMatchObject([{ key: "claude-opus", redirect: false, reverse: true }]);
		expect(mergeCandidates(chain, "gpt-6.2-astra", mergeOptions)).toEqual([]);
		expect(mergeCandidates(chain, "opus")).toEqual([]);
		expect(mergeCandidates(chain, "opus", { routerSettings })).toEqual([]);
	});

	it("moves the name to the direct target and removes the extra hop", () => {
		const next = mergeAliasName(chain, "opus", "claude-opus", mergeOptions);
		expect(next).toEqual({
			"claude-opus": { targets: ["gpt-6-astra"], names: ["opus"] },
			"gpt-6-astra": "gpt-6.2-astra",
		});
	});

	it("allows a single-target wrapper to merge into a static multi-target alias", () => {
		const aliases: ModelGroupAliases = {
			source: { targets: ["target"] },
			target: { targets: ["final", "other"], recurse: false },
		};
		expect(mergeCandidates(aliases, "source", mergeOptions)).toMatchObject([{ key: "target", redirect: true }]);
		expect(mergeAliasName(aliases, "source", "target", mergeOptions)).toEqual({
			target: { targets: ["final", "other"], recurse: false, names: ["source"] },
		});
		expect(mergeCandidates({ source: "target", target: ["final", "other"] }, "source", mergeOptions)).toMatchObject([
			{ key: "target", redirect: true },
		]);
		expect(mergeAliasName({ source: "target", target: ["final", "other"] }, "source", "target", mergeOptions)).toEqual({
			target: { targets: ["final", "other"], names: ["source"] },
		});
	});

	it("folds a real multi-name wrapper into a static multi-target alias in both directions", () => {
		const aliases: ModelGroupAliases = {
			"deepseek-flash": { names: ["deepseek-coder-anthropic"], targets: ["deepseek-v4-flash"] },
			"deepseek-v4-flash": {
				recurse: false,
				targets: ["commandcode/deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash", "deepseek/deepseek-v4-flash"],
			},
		};
		expect(mergeCandidates(aliases, "deepseek-flash", mergeOptions)).toMatchObject([{ key: "deepseek-v4-flash", redirect: true }]);
		expect(mergeAliasName(aliases, "deepseek-flash", "deepseek-v4-flash", { ...mergeOptions, carryAllNames: true })).toEqual({
			"deepseek-v4-flash": {
				recurse: false,
				targets: ["commandcode/deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash", "deepseek/deepseek-v4-flash"],
				names: ["deepseek-flash", "deepseek-coder-anthropic"],
			},
		});
		expect(mergeCandidates(aliases, "deepseek-v4-flash", mergeOptions)).toMatchObject([{ key: "deepseek-flash", reverse: true }]);
		expect(mergeAliasName(aliases, "deepseek-v4-flash", "deepseek-flash", { ...mergeOptions, carryAllNames: true })).toEqual({
			"deepseek-flash": {
				recurse: false,
				targets: ["commandcode/deepseek-v4.1-flash", "opencode-go/deepseek-v4.1-flash", "deepseek/deepseek-v4-flash"],
				names: ["deepseek-coder-anthropic", "deepseek-v4-flash"],
			},
		});
	});

	it("reverse-merges into the upstream alias and replaces its route", () => {
		const next = mergeAliasName(chain, "claude-opus", "opus", mergeOptions);
		expect(next).toEqual({
			opus: { targets: ["gpt-6-astra"], names: ["claude-opus"] },
			"gpt-6-astra": "gpt-6.2-astra",
		});
		expect(() => mergeAliasName(chain, "claude-opus", "opus")).toThrow(/safe direct/);
	});

	it("preserves the target's existing names in a reverse merge", () => {
		const aliases: ModelGroupAliases = {
			a: { targets: ["b"], names: ["a-extra"] },
			b: { targets: ["final"], names: ["b-extra"] },
		};
		const next = mergeAliasName(aliases, "b", "a", mergeOptions);
		expect(next).toEqual({
			a: { targets: ["final"], names: ["a-extra", "b"] },
			"b-extra": { targets: ["final"] },
		});
	});

	it("carries all reverse names and removes the source record", () => {
		const aliases: ModelGroupAliases = {
			a: { targets: ["b"], names: ["a-extra"] },
			b: { targets: ["final"], names: ["b-extra"] },
		};
		const next = mergeAliasName(aliases, "b", "a", { ...mergeOptions, carryAllNames: true });
		expect(next).toEqual({
			a: { targets: ["final"], names: ["a-extra", "b", "b-extra"] },
		});
	});

	it("does not offer reverse when flattening would change hidden, fallback or override behavior", () => {
		const aliases: ModelGroupAliases = { a: "b", b: "final" };
		expect(mergeCandidates({ a: { targets: ["b"], hidden: true }, b: "final" }, "b", mergeOptions)).toEqual([]);
		expect(mergeCandidates(aliases, "b", { ...mergeOptions, routerSettings: { fallbacks: [{ b: ["backup"] }] } })).toEqual([]);
		expect(mergeCandidates(aliases, "b", { ...mergeOptions, modelOverrides: { a: "forced-group" } })).toEqual([]);
		expect(() => mergeAliasName(aliases, "b", "a", { ...mergeOptions, routerSettings: { fallbacks: [{ b: ["backup"] }] } })).toThrow(
			/safe direct/,
		);
	});

	it("re-keys the source when its primary name moves", () => {
		const next = mergeAliasName({ main: { targets: ["target"], names: ["other"] }, target: "final" }, "main", "target", mergeOptions);
		expect(next).toEqual({
			other: { targets: ["target"] },
			target: { targets: ["final"], names: ["main"] },
		});
	});

	it("does not offer a target that has its own fallback", () => {
		const aliases: ModelGroupAliases = { source: "target", target: "final" };
		expect(mergeCandidates(aliases, "source", { ...mergeOptions, routerSettings: { fallbacks: [{ target: ["backup"] }] } })).toEqual(
			[],
		);
		expect(
			mergeCandidates(aliases, "source", { ...mergeOptions, routerSettings: { fallbacks: [{ target: { targets: ["backup"] } }] } }),
		).toEqual([]);
		expect(mergeCandidates(aliases, "source", { ...mergeOptions, routerSettings: { fallbacks: [{ target: [] }] } })).toMatchObject([
			{ key: "target", redirect: true },
		]);
	});

	it("rejects hidden, multi-target, scheduled and recurse-unsafe sources", () => {
		expect(mergeCandidates({ source: { targets: ["target"], hidden: true }, target: "final" }, "source", mergeOptions)).toEqual([]);
		expect(mergeCandidates({ source: ["target", "other"], target: "final" }, "source", mergeOptions)).toEqual([]);
		expect(
			mergeCandidates(
				{
					source: "target",
					target: {
						targets: ["final", "other"],
						timezone: "UTC",
						schedule: [{ start: "00:00", end: "12:00", model: "other" }],
					},
				},
				"source",
				mergeOptions,
			),
		).toEqual([]);
		expect(
			mergeCandidates(
				{
					source: {
						targets: ["target"],
						timezone: "UTC",
						schedule: [{ start: "00:00", end: "12:00", model: "target" }],
					},
					target: "final",
				},
				"source",
				mergeOptions,
			),
		).toEqual([]);
		expect(
			mergeCandidates(
				{ source: { targets: ["target"], recurse: false }, target: { targets: ["final"], recurse: true } },
				"source",
				mergeOptions,
			),
		).toEqual([]);
		expect(
			mergeCandidates(
				{ source: { targets: ["target"], recurse: false }, target: { targets: ["final"], recurse: false } },
				"source",
				mergeOptions,
			),
		).toMatchObject([{ key: "target", redirect: true }]);
	});

	it("checks a provider-stripped fallback key on the target", () => {
		const aliases: ModelGroupAliases = { source: "openai/target", "openai/target": "final" };
		expect(mergeCandidates(aliases, "source", { ...mergeOptions, routerSettings: { fallbacks: [{ target: ["backup"] }] } })).toEqual(
			[],
		);
	});

	it("does not offer a target that has a model-level override", () => {
		const aliases: ModelGroupAliases = { source: "target", target: "final" };
		const options = { ...mergeOptions, modelOverrides: { target: "forced-group" } };
		expect(mergeCandidates(aliases, "source", options)).toEqual([]);
		expect(() => mergeAliasName(aliases, "source", "target", options)).toThrow(/safe direct/);
	});

	it("does not offer a direct merge when the source name is itself overridden", () => {
		const aliases: ModelGroupAliases = { source: "target", target: "final" };
		const options = { ...mergeOptions, modelOverrides: { source: "forced-group" } };
		expect(mergeCandidates(aliases, "source", options)).toEqual([]);
	});

	it("rejects unknown fields instead of silently dropping them", () => {
		expect(
			mergeCandidates({ source: { targets: ["target"], future_flag: true } as never, target: "final" }, "source", mergeOptions),
		).toEqual([]);
		expect(
			mergeCandidates({ source: "target", target: { targets: ["final"], future_flag: true } as never }, "source", mergeOptions),
		).toEqual([]);
	});
});

it("offers merge only for names with a valid dialog candidate, including overrides on individual public names", () => {
	const aliases: ModelGroupAliases = {
		facade: { targets: ["secondary"], names: ["alternate"] },
		target: { targets: ["a", "b"], names: ["secondary"] },
		twin: "upstream",
		equivalent: ["upstream"],
		single: "standalone",
	};
	const names = [...Object.keys(aliases), "alternate", "secondary"];
	const cases: AliasMergeOptions[] = [
		{},
		{ routerSettings: {}, modelOverrides: {} },
		{ routerSettings: {}, modelOverrides: { facade: "other" } },
		{ routerSettings: {}, modelOverrides: { alternate: "other" } },
		{ routerSettings: { fallbacks: [{ secondary: ["other"] }] }, modelOverrides: {} },
	];
	for (const options of cases) {
		const available = mergeableAliasNames(aliases, options);
		expect(available).toEqual(new Set(names.filter((name) => mergeCandidates(aliases, name, options).length > 0)));
	}
});
