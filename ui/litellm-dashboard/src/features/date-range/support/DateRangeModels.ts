import { t } from "@/features/platform/i18n/Locale";
export interface DateRangeValue {
	from?: Date;
	to?: Date;
	selectValue?: string;
}
export interface RelativeDateOption {
	label: string;
	shortLabel: string;
	days?: number;
	start?: "month" | "year";
}
export const relativeDateOptions: RelativeDateOption[] = [
	{
		get label() {
			return t("Today");
		},
		shortLabel: "today",
		days: 0,
	},
	{
		get label() {
			return t("Last 3 days");
		},
		shortLabel: "3d",
		days: 2,
	},
	{
		get label() {
			return t("Last 7 days");
		},
		shortLabel: "7d",
		days: 6,
	},
	{
		get label() {
			return t("Last 30 days");
		},
		shortLabel: "30d",
		days: 30,
	},
	{
		get label() {
			return t("Month to date");
		},
		shortLabel: "MTD",
		start: "month",
	},
	{
		get label() {
			return t("Year to date");
		},
		shortLabel: "YTD",
		start: "year",
	},
];
