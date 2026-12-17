import { describe, expect, it } from "vitest";
import { canEditSubscriptionApiKey, subscriptionAccountUpdatePayload } from "./AccountEditLogic";

const CURRENT = {
	display_name: null,
	email: "owner@example.com",
	weight: 1,
	priority: 0,
	disabled: false,
};

describe("subscription account edit", () => {
	it("only allows API key rotation for API-key subscription sources", () => {
		expect(canEditSubscriptionApiKey("commandcode")).toBe(true);
		expect(canEditSubscriptionApiKey("opencode-go")).toBe(true);
		expect(canEditSubscriptionApiKey("openkodo")).toBe(true);
		expect(canEditSubscriptionApiKey("codex")).toBe(false);
		expect(canEditSubscriptionApiKey("Claude ")).toBe(false);
	});

	it("clears blank display fields and sends changed scheduling fields", () => {
		expect(
			subscriptionAccountUpdatePayload(
				{
					displayName: "  Personal  ",
					email: " ",
					apiKey: " ",
					weight: null,
					priority: 3,
					enabled: false,
				},
				CURRENT,
			),
		).toEqual({
			display_name: "Personal",
			email: null,
			weight: null,
			priority: 3,
			disabled: true,
		});
	});

	it("omits unchanged fields so a name edit does not re-enable the account and clear its failures", () => {
		expect(
			subscriptionAccountUpdatePayload(
				{
					displayName: "Personal",
					email: "owner@example.com",
					apiKey: "",
					weight: 1,
					priority: 0,
					enabled: true,
				},
				CURRENT,
			),
		).toEqual({ display_name: "Personal" });
		expect(
			subscriptionAccountUpdatePayload(
				{ displayName: "", email: "owner@example.com", apiKey: "", weight: 1, priority: 0, enabled: true },
				CURRENT,
			),
		).toEqual({});
	});

	it("sends a trimmed new API key when one was entered", () => {
		expect(
			subscriptionAccountUpdatePayload(
				{
					displayName: "",
					email: "owner@example.com",
					apiKey: "  sk-new-key  ",
					weight: 1,
					priority: 0,
					enabled: true,
				},
				CURRENT,
			),
		).toEqual({ api_key: "sk-new-key" });
	});
});
