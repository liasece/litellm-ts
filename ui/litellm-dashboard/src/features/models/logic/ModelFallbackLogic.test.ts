import { describe, expect, it } from "vitest";
import { modelFallbackEntry, renameModelFallbacks, updateModelFallbacks } from "./ModelFallbackLogic";

describe("modelFallbackEntry reads both wire forms", () => {
	it("reads a compact array chain with recursion allowed by default", () => {
		const router = { fallbacks: [{ "gpt-4o": ["gpt-4o-mini", "claude-sonnet"] }] };
		expect(modelFallbackEntry(router, "gpt-4o")).toEqual({ targets: ["gpt-4o-mini", "claude-sonnet"], recurse: true });
	});

	it("reads an object chain and keeps recurse: false", () => {
		const router = { fallbacks: [{ "gpt-4o": { targets: ["gpt-4o-mini"], recurse: false } }] };
		expect(modelFallbackEntry(router, "gpt-4o")).toEqual({ targets: ["gpt-4o-mini"], recurse: false });
	});

	it("returns undefined when the model has no entry", () => {
		expect(modelFallbackEntry({ fallbacks: [{ other: ["x"] }] }, "gpt-4o")).toBeUndefined();
		expect(modelFallbackEntry({}, "gpt-4o")).toBeUndefined();
	});
});

describe("updateModelFallbacks replaces only one chain", () => {
	it("rewrites the named entry and leaves peers untouched", () => {
		const router = { fallbacks: [{ "gpt-4o": ["gpt-4o-mini"] }, { claude: ["claude-haiku"] }] };
		const next = updateModelFallbacks(router, "gpt-4o", ["gpt-4.1"]);
		expect(next.fallbacks).toEqual([{ "gpt-4o": ["gpt-4.1"] }, { claude: ["claude-haiku"] }]);
	});

	it("drops the entry when the chain is emptied", () => {
		const router = { fallbacks: [{ "gpt-4o": ["gpt-4o-mini"] }, { claude: ["claude-haiku"] }] };
		const next = updateModelFallbacks(router, "gpt-4o", []);
		expect(next.fallbacks).toEqual([{ claude: ["claude-haiku"] }]);
	});

	it("writes recurse: false as an object so the target is a leaf", () => {
		const next = updateModelFallbacks({ fallbacks: [] }, "gpt-4o", ["gpt-4o-mini"], false);
		expect(next.fallbacks).toEqual([{ "gpt-4o": { targets: ["gpt-4o-mini"], recurse: false } }]);
	});

	it("appends a new entry when the model had none", () => {
		const next = updateModelFallbacks({ fallbacks: [{ claude: ["claude-haiku"] }] }, "gpt-4o", ["gpt-4o-mini"]);
		expect(next.fallbacks).toEqual([{ claude: ["claude-haiku"] }, { "gpt-4o": ["gpt-4o-mini"] }]);
	});
});

describe("renameModelFallbacks migrates a chain to a new key", () => {
	it("re-keys the entry and rewrites array targets", () => {
		const router = { fallbacks: [{ "qwen3.8-27b": ["minimax-latest-anthropic"] }, { claude: ["claude-haiku"] }] };
		const next = renameModelFallbacks(router, "qwen3.8-27b", "qwen4-35b-a3b");
		expect(next.fallbacks).toEqual([{ "qwen4-35b-a3b": ["minimax-latest-anthropic"] }, { claude: ["claude-haiku"] }]);
	});

	it("rewrites a target that pointed at the old name without changing the key", () => {
		const router = { fallbacks: [{ other: ["qwen3.8-27b", "claude-haiku"] }] };
		const next = renameModelFallbacks(router, "qwen3.8-27b", "qwen4-35b-a3b");
		expect(next.fallbacks).toEqual([{ other: ["qwen4-35b-a3b", "claude-haiku"] }]);
	});

	it("preserves the object form and its recurse field while renaming", () => {
		const router = { fallbacks: [{ "qwen3.8-27b": { targets: ["minimax"], recurse: false } }] };
		const next = renameModelFallbacks(router, "qwen3.8-27b", "qwen4-35b-a3b");
		expect(next.fallbacks).toEqual([{ "qwen4-35b-a3b": { targets: ["minimax"], recurse: false } }]);
	});

	it("returns the input unchanged when nothing matches", () => {
		const router = { fallbacks: [{ claude: ["claude-haiku"] }] };
		expect(renameModelFallbacks(router, "missing", "renamed")).toEqual(router);
	});
});
