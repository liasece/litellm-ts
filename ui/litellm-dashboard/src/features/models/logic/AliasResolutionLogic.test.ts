import { describe, expect, it } from "vitest";
import { resolveAliasPath } from "./AliasResolutionLogic";

describe("alias resolution with additional names", () => {
	it("resolves an additional name through the same target chain as its primary", () => {
		const aliases = {
			"claude-fast": { targets: ["claude-sonnet"], names: ["claude-quick"] },
			"claude-sonnet": "real-sonnet",
		};
		const resolution = resolveAliasPath("claude-quick", aliases, new Set(["real-sonnet"]));
		expect(resolution.path).toEqual(["claude-quick", "claude-sonnet", "real-sonnet"]);
		expect(resolution.resolvedModel).toBe("real-sonnet");
		expect(resolution.reachable).toBe(true);
	});

	it("applies the shared daily schedule to every public name", () => {
		const aliases = {
			"claude-fast": {
				targets: ["day-model"],
				names: ["claude-quick"],
				timezone: "UTC",
				schedule: [{ start: "00:00", end: "23:59", model: "night-model" }],
			},
		};
		const at = new Date("2026-12-07T12:00:00Z");
		expect(resolveAliasPath("claude-quick", aliases, new Set(["night-model"]), at)).toMatchObject({
			path: ["claude-quick", "night-model"],
			resolvedModel: "night-model",
			reachable: true,
		});
	});

	it("reports an unreachable additional name with the name the user called", () => {
		const resolution = resolveAliasPath(
			"claude-quick",
			{ "claude-fast": { targets: ["gone-model"], names: ["claude-quick"] } },
			new Set(["real-sonnet"]),
		);
		expect(resolution).toMatchObject({ resolvedModel: "gone-model", reachable: false });
		expect(resolution.error).toContain("gone-model");
	});
});
