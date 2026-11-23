import { describe, expect, it } from "vitest";
import { summarizeTextPreview, summarizeToolArguments } from "./SessionTimelineContentLogic";

describe("summarizeToolArguments", () => {
	it("shows the familiar query/url fields before incidental arguments", () => {
		expect(summarizeToolArguments({ url: "https://example.com/a", instructions: "read the title", depth: 2 })).toBe(
			"url: https://example.com/a · instructions: read the title",
		);
	});

	it("joins parallel queries instead of dumping the raw array", () => {
		expect(summarizeToolArguments({ queries: ["GTA 6 Xbox build", "Leonida project"] })).toBe(
			'queries: "GTA 6 Xbox build" · "Leonida project"',
		);
	});

	it("falls back to the first scalar and truncates at the requested limit", () => {
		expect(summarizeToolArguments({ note: "short" })).toBe("note: short");
		expect(summarizeToolArguments({ note: "x".repeat(40) }, 20)).toBe(`note: ${"x".repeat(14)}…`);
	});
});

describe("summarizeTextPreview", () => {
	it("keeps short multi-line output intact for the collapsed card", () => {
		expect(summarizeTextPreview("first line\nsecond line")).toEqual({
			text: "first line\nsecond line",
			truncated: false,
		});
	});

	it("normalizes excess blank lines and marks long output as truncated", () => {
		expect(summarizeTextPreview("a\n\n\n\nb").text).toBe("a\n\nb");
		const preview = summarizeTextPreview("x".repeat(40), 20);
		expect(preview.truncated).toBe(true);
		expect(preview.text).toBe(`${"x".repeat(20)}…`);
	});

	it("clamps short text that has too many lines", () => {
		const preview = summarizeTextPreview(Array.from({ length: 10 }, (_, index) => String(index)).join("\n"));
		expect(preview.truncated).toBe(true);
	});

	it("returns an empty preview for blank output", () => {
		expect(summarizeTextPreview("  \n\t ")).toEqual({ text: "", truncated: false });
	});
});
