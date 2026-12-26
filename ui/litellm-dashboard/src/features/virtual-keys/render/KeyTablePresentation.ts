import { locale, t } from "@/features/platform/i18n/Locale";
import type { VirtualKey } from "../support/VirtualKeyModels";

export interface KeyColumn {
	key: string;
	label: string;
	width: number;
	sortable?: boolean;
	tooltip?: string;
}
export const keyColumns: readonly KeyColumn[] = [
	{
		key: "key_alias",
		get label() {
			return t("Key Alias");
		},
		width: 150,
		sortable: true,
	},
	{
		key: "enabled",
		get label() {
			return t("Enabled");
		},
		width: 110,
	},
	{
		key: "spend",
		get label() {
			return t("Spend");
		},
		width: 120,
		sortable: true,
	},
	{
		key: "max_budget",
		get label() {
			return t("Budget");
		},
		width: 110,
		sortable: true,
	},
	{
		key: "models",
		get label() {
			return t("Models");
		},
		width: 225,
	},
	{
		key: "token",
		get label() {
			return t("Key ID");
		},
		width: 132,
		sortable: true,
	},
	{
		key: "key_name",
		get label() {
			return t("Secret Key");
		},
		width: 120,
	},
	{
		key: "team_alias",
		get label() {
			return t("Team");
		},
		width: 120,
	},
	{
		key: "organization_alias",
		get label() {
			return t("Organization");
		},
		width: 160,
	},
	{
		key: "user",
		get label() {
			return t("User");
		},
		width: 160,
		get tooltip() {
			return t("Displays the first available value: User Alias, User Email, or User ID.");
		},
	},
	{
		key: "last_active",
		get label() {
			return t("Last Active");
		},
		width: 145,
		get tooltip() {
			return t("This is a new field and is not backfilled. Only new key usage will update this value.");
		},
	},
	{
		key: "expires",
		get label() {
			return t("Expires");
		},
		width: 140,
	},
	{
		key: "budget_reset_at",
		get label() {
			return t("Budget Reset");
		},
		width: 130,
	},
	{
		key: "rate_limits",
		get label() {
			return t("Rate Limits");
		},
		width: 140,
	},
	{
		key: "created_at",
		get label() {
			return t("Created At");
		},
		width: 150,
		sortable: true,
	},
	{
		key: "created_by",
		get label() {
			return t("Created By");
		},
		width: 160,
	},
	{
		key: "updated_at",
		get label() {
			return t("Updated At");
		},
		width: 150,
		sortable: true,
	},
];
const keyDateFormats = new Map<string, Intl.DateTimeFormat>();
const lastActiveFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "long" });
export function lastActiveTitle(value: string): string {
	const date = new Date(value);
	return Number.isNaN(date.getTime()) ? date.toString() : lastActiveFormat.format(date);
}
export function keyDate(value: unknown, missing: string): string {
	if (typeof value !== "string" || !value) return missing;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return date.toString();
	const language = locale.value;
	let formatter = keyDateFormats.get(language);
	if (!formatter) {
		formatter = new Intl.DateTimeFormat(language);
		keyDateFormats.set(language, formatter);
	}
	return formatter.format(date);
}
export function keyTimestamp(value: unknown): string {
	if (!(typeof value === "string" || value instanceof Date) || !value) return "-";
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return String(value);
	return (
		date.toLocaleDateString(locale.value, { year: "numeric", month: "short", day: "numeric" }) +
		(locale.value === "zh-CN" ? " " : " at ") +
		date.toLocaleTimeString(locale.value, { hour: "numeric", minute: "2-digit", hour12: locale.value === "en-US" })
	);
}
export function ownerName(key: VirtualKey, creator = false): string {
	const user = creator ? key.created_by_user : key.user;
	return user?.user_alias || user?.user_email || (creator ? key.created_by : key.user_email || key.user_id) || "-";
}
