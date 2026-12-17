import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getProviderBrand } from "./ProviderBrands";
import { getProviderLogoAndName } from "./ProviderIdentityLogic";

describe("DevEco provider brand", () => {
	it("uses the shipped logo for subscription accounts and provider identities", () => {
		const accountBrand = getProviderBrand("deveco");
		const providerBrand = getProviderLogoAndName("deveco");

		expect(providerBrand.displayName).toBe("DevEco Code");
		expect(accountBrand.logo).toBe("/ui/assets/logos/deveco.svg");
		expect(providerBrand.logo).toBe(accountBrand.logo);
		expect(existsSync(fileURLToPath(new URL("../../../../public/assets/logos/deveco.svg", import.meta.url)))).toBe(true);
	});
});

describe("OpenKodo provider brand", () => {
	it("uses the shipped logo for subscription accounts and provider identities", () => {
		const accountBrand = getProviderBrand("openkodo");
		const providerBrand = getProviderLogoAndName("openkodo");

		expect(providerBrand.displayName).toBe("OpenKodo");
		expect(accountBrand.logo).toBe("/ui/assets/logos/openkodo.svg");
		expect(providerBrand.logo).toBe(accountBrand.logo);
		expect(existsSync(fileURLToPath(new URL("../../../../public/assets/logos/openkodo.svg", import.meta.url)))).toBe(true);
	});
});
