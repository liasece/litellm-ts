import { describe, expect, it } from "vitest";
import { SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES } from "../../subscriptions/logic/SubscriptionProviderLogic";
import { subscriptionAccountAddKind, subscriptionOAuthLoginProviders } from "./AccountAddLogic";

describe("subscription account add flow", () => {
	it("offers both Codex login methods and recommends device login", () => {
		const options = subscriptionOAuthLoginProviders("codex");
		expect(options.map((option) => option.provider)).toEqual(["codex-device", "codex"]);
		expect(options.filter((option) => option.primary).map((option) => option.provider)).toEqual(["codex-device"]);
	});

	it("selects an add flow for every first-party subscription source", () => {
		const sources = [...new Set(Object.values(SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES))];
		expect(new Set(sources.map(subscriptionAccountAddKind))).toEqual(new Set(["oauth", "commandcode", "keys"]));
		for (const source of sources) {
			if (subscriptionAccountAddKind(source) === "oauth") {
				expect(subscriptionOAuthLoginProviders(source).length, source).toBeGreaterThan(0);
			}
		}
		expect(subscriptionAccountAddKind("commandcode")).toBe("commandcode");
		expect(subscriptionAccountAddKind("opencode-go")).toBe("keys");
		expect(subscriptionAccountAddKind("openkodo")).toBe("keys");
	});
});
