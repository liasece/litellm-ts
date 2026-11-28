import { upstreamAccountSettingsHref } from "./LogUpstreamAccountLogic";
import type { LogUpstreamAccount } from "../support/LogsModels";

const subscriptionAccount: LogUpstreamAccount = {
	kind: "subscription",
	id: "account-1",
	label: "codex/owner@example.com",
	provider: "codex",
	trashed: false,
	deleted: false,
};

const credentialAccount: LogUpstreamAccount = {
	kind: "credential",
	id: "minimax-production",
	label: "minimax-production",
	provider: "minimax",
	trashed: false,
	deleted: false,
};

describe("upstreamAccountSettingsHref", () => {
	it("订阅账号按部署 provider 的公开 slug 深链到对应账号板块", () => {
		expect(upstreamAccountSettingsHref(subscriptionAccount, "codex-subscription")).toBe(
			"/ui/?page=subscriptions&provider=codex-subscription",
		);
	});

	it("Credential 与普通 provider 不生成账号页链接", () => {
		expect(upstreamAccountSettingsHref(credentialAccount, "minimax")).toBeNull();
		expect(upstreamAccountSettingsHref(subscriptionAccount, "openai")).toBeNull();
	});
});
