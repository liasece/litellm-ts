import { describe, expect, it } from "vitest";
import { SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES, subscriptionProviderSlugForSource } from "./SubscriptionProviderLogic";

describe("subscription provider source lookup", () => {
	it("maps every account source back to its public provider slug", () => {
		for (const [slug, source] of Object.entries(SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES)) {
			expect(subscriptionProviderSlugForSource(source)).toBe(slug);
		}
		expect(subscriptionProviderSlugForSource(" CODEX ")).toBe("codex-subscription");
		expect(subscriptionProviderSlugForSource("unknown-provider")).toBe("");
	});
});
