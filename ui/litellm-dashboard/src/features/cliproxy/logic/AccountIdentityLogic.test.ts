import { describe, expect, it } from "vitest";
import { accountIdentity } from "./AccountIdentityLogic";

describe("account identity", () => {
	it("prefers the administrator display name over the email supplied by the provider", () => {
		expect(
			accountIdentity({
				display_name: " 主账号 ",
				email: "owner@example.com",
				label: "Personal",
			}),
		).toBe("主账号");
	});

	it("keeps the existing email, quota email, label fallback order", () => {
		expect(accountIdentity({ email: " owner@example.com ", label: "Personal" })).toBe("owner@example.com");
		expect(accountIdentity({ email: null, label: "Personal" }, "quota@example.com")).toBe("quota@example.com");
		expect(accountIdentity({ email: null, label: "Personal" }, null)).toBe("Personal");
		expect(accountIdentity({ email: null, label: "" })).toBeNull();
	});
});
