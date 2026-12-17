import { describe, expect, it } from "vitest";
import { canEditSubscriptionApiKey, subscriptionAccountUpdatePayload } from "./AccountEditLogic";

describe("subscription account edit", () => {
	it("only allows API key rotation for API-key subscription sources", () => {
		expect(canEditSubscriptionApiKey("commandcode")).toBe(true);
		expect(canEditSubscriptionApiKey("opencode-go")).toBe(true);
		expect(canEditSubscriptionApiKey("openkodo")).toBe(true);
		expect(canEditSubscriptionApiKey("codex")).toBe(false);
		expect(canEditSubscriptionApiKey("Claude ")).toBe(false);
	});

	it("clears blank display fields and keeps the current key when the key field is blank", () => {
		expect(
			subscriptionAccountUpdatePayload({
				displayName: "  Personal  ",
				email: " ",
				apiKey: " ",
				weight: null,
				priority: 3,
				enabled: false,
			}),
		).toEqual({
			display_name: "Personal",
			email: null,
			weight: null,
			priority: 3,
			disabled: true,
		});
	});

	it("sends a trimmed new API key when one was entered", () => {
		expect(
			subscriptionAccountUpdatePayload({
				displayName: "",
				email: "owner@example.com",
				apiKey: "  sk-new-key  ",
				weight: 2,
				priority: 0,
				enabled: true,
			}),
		).toEqual({
			display_name: null,
			email: "owner@example.com",
			weight: 2,
			priority: 0,
			disabled: false,
			api_key: "sk-new-key",
		});
	});
});
