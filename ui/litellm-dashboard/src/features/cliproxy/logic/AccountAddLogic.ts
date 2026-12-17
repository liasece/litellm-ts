import { t } from "@/features/platform/i18n/Locale";

export interface SubscriptionOAuthLoginProvider {
	/** OAuth provider passed to POST /subscriptions/oauth. */
	readonly provider: string;
	/** Account source the resulting account is stored under. */
	readonly source: string;
	readonly primary?: boolean;
	readonly label: string;
}

export const SUBSCRIPTION_OAUTH_LOGIN_PROVIDERS: readonly SubscriptionOAuthLoginProvider[] = [
	{
		provider: "codex-device",
		source: "codex",
		primary: true,
		get label() {
			return t("Codex device login");
		},
	},
	{
		provider: "codex",
		source: "codex",
		get label() {
			return t("Codex browser login");
		},
	},
	{
		provider: "claude",
		source: "claude",
		get label() {
			return t("Claude login");
		},
	},
	{
		provider: "antigravity",
		source: "antigravity",
		get label() {
			return t("Antigravity login");
		},
	},
	{
		provider: "kimi",
		source: "kimi",
		get label() {
			return t("Kimi login");
		},
	},
	{
		provider: "xai",
		source: "xai",
		get label() {
			return t("xAI login");
		},
	},
	{
		provider: "deveco",
		source: "deveco",
		get label() {
			return t("DevEco Code login");
		},
	},
];

const KEYED_ACCOUNT_SOURCES = new Set(["opencode-go", "openkodo"]);

export type SubscriptionAccountAddKind = "oauth" | "commandcode" | "keys" | "unknown";

/** Which add form an account source uses. Kept in one place so new providers cannot silently miss an add flow. */
export function subscriptionAccountAddKind(source: string): SubscriptionAccountAddKind {
	const normalized = source.trim().toLowerCase();
	if (normalized === "commandcode") return "commandcode";
	if (KEYED_ACCOUNT_SOURCES.has(normalized)) return "keys";
	if (SUBSCRIPTION_OAUTH_LOGIN_PROVIDERS.some((provider) => provider.source === normalized)) return "oauth";
	return "unknown";
}

export function subscriptionOAuthLoginProviders(source: string): readonly SubscriptionOAuthLoginProvider[] {
	const normalized = source.trim().toLowerCase();
	return SUBSCRIPTION_OAUTH_LOGIN_PROVIDERS.filter((provider) => provider.source === normalized);
}
