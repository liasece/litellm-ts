import { describe, expect, it } from "vitest";
import {
	SUBSCRIPTION_PROVIDER_ACCOUNT_SOURCES,
	SUBSCRIPTION_PROVIDER_SLUGS,
	subscriptionProviderConsoleUrl,
	subscriptionProviderPricingUrl,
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

describe("subscription provider pricing links", () => {
	it("links every paid subscription provider to its own plans page on HTTPS", () => {
		for (const slug of SUBSCRIPTION_PROVIDER_SLUGS) {
			const url = subscriptionProviderPricingUrl(slug);
			// DevEco Code 的内置模型是免费通道，套餐与积分属于华为云码道的另一套账号体系。
			if (slug === "deveco") {
				expect(url).toBe("");
				continue;
			}
			expect(url, slug).toMatch(/^https:\/\/[^/]+\//);
		}
		expect(subscriptionProviderPricingUrl(" KIMI-SUBSCRIPTION ")).toBe("https://www.kimi.com/membership/pricing");
	});

	it("does not reuse the console page as a stand-in for missing pricing", () => {
		for (const slug of SUBSCRIPTION_PROVIDER_SLUGS) {
			const pricing = subscriptionProviderPricingUrl(slug);
			if (pricing) expect(pricing, slug).not.toBe(subscriptionProviderConsoleUrl(slug));
		}
		expect(subscriptionProviderPricingUrl("openai")).toBe("");
	});
});
