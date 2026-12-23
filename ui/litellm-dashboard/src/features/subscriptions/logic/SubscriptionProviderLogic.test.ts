import { describe, expect, it } from "vitest";
import {
	SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES,
	SUBSCRIPTION_PROVIDER_SLUGS,
	subscriptionProviderConsoleUrl,
	subscriptionProviderSlugForSource,
} from "./SubscriptionProviderLogic";

describe("subscription provider source lookup", () => {
	it("maps every account source back to its public provider slug", () => {
		for (const [slug, source] of Object.entries(SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES)) {
			expect(subscriptionProviderSlugForSource(source)).toBe(slug);
		}
		expect(subscriptionProviderSlugForSource(" CODEX ")).toBe("codex-subscription");
		expect(subscriptionProviderSlugForSource("unknown-provider")).toBe("");
	});
});

describe("subscription provider console links", () => {
	it("gives every subscription provider an HTTPS upstream console", () => {
		for (const slug of SUBSCRIPTION_PROVIDER_SLUGS) {
			const url = subscriptionProviderConsoleUrl(slug);
			expect(url, slug).toMatch(/^https:\/\/[^/]+\//);
		}
		expect(subscriptionProviderConsoleUrl(" CODEX-SUBSCRIPTION ")).toBe("https://chatgpt.com/settings/usage");
	});

	it("returns an empty URL for providers without a registered console", () => {
		expect(subscriptionProviderConsoleUrl("openai")).toBe("");
	});
});
