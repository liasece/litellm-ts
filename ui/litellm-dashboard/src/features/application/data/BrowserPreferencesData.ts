import { t } from "@/features/platform/i18n/Locale";
export const preferenceOptions = [
	{
		key: "disableShowNewBadge",
		get label() {
			return t("Hide New Feature Indicators");
		},
		get aria() {
			return t("Toggle hide new feature indicators");
		},
	},
	{
		key: "disableUsageIndicator",
		get label() {
			return t("Hide Usage Indicator");
		},
		get aria() {
			return t("Toggle hide usage indicator");
		},
	},
] as const;
