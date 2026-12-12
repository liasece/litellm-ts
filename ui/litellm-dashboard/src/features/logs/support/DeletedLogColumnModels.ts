import { t } from "@/features/platform/i18n/Locale";
export interface DeletedLogColumn {
	key: string;
	label: string;
	width: number;
	maxWidth: number;
	kind?: "date" | "money" | "key-budget" | "team-budget" | "models";
	mono?: boolean;
	blue?: boolean;
}
export const deletedKeyColumns: readonly DeletedLogColumn[] = [
	{
		key: "token",
		get label() {
			return t("Key ID");
		},
		width: 150,
		maxWidth: 250,
		mono: true,
		blue: true,
	},
	{
		key: "key_alias",
		get label() {
			return t("Key Alias");
		},
		width: 150,
		maxWidth: 200,
		mono: true,
	},
	{
		key: "team_alias",
		get label() {
			return t("Team Alias");
		},
		width: 120,
		maxWidth: 180,
	},
	{
		key: "spend",
		get label() {
			return t("Spend");
		},
		width: 100,
		maxWidth: 140,
		kind: "money",
	},
	{
		key: "max_budget",
		get label() {
			return t("Budget");
		},
		width: 110,
		maxWidth: 150,
		kind: "key-budget",
	},
	{
		key: "user_email",
		get label() {
			return t("User Email");
		},
		width: 160,
		maxWidth: 250,
		mono: true,
	},
	{
		key: "user_id",
		get label() {
			return t("User ID");
		},
		width: 120,
		maxWidth: 200,
	},
	{
		key: "created_at",
		get label() {
			return t("Created At");
		},
		width: 155,
		maxWidth: 180,
		kind: "date",
	},
	{
		key: "created_by",
		get label() {
			return t("Created By");
		},
		width: 120,
		maxWidth: 180,
	},
	{
		key: "deleted_at",
		get label() {
			return t("Deleted At");
		},
		width: 155,
		maxWidth: 180,
		kind: "date",
	},
	{
		key: "deleted_by",
		get label() {
			return t("Deleted By");
		},
		width: 120,
		maxWidth: 180,
	},
];
export const deletedTeamColumns: readonly DeletedLogColumn[] = [
	{
		key: "team_alias",
		get label() {
			return t("Team Name");
		},
		width: 150,
		maxWidth: 200,
	},
	{
		key: "team_id",
		get label() {
			return t("Team ID");
		},
		width: 150,
		maxWidth: 250,
		mono: true,
		blue: true,
	},
	{
		key: "created_at",
		get label() {
			return t("Created");
		},
		width: 150,
		maxWidth: 180,
		kind: "date",
	},
	{
		key: "spend",
		get label() {
			return t("Spend");
		},
		width: 100,
		maxWidth: 140,
		kind: "money",
	},
	{
		key: "max_budget",
		get label() {
			return t("Budget");
		},
		width: 110,
		maxWidth: 150,
		kind: "team-budget",
	},
	{
		key: "models",
		get label() {
			return t("Models");
		},
		width: 200,
		maxWidth: 300,
		kind: "models",
	},
	{
		key: "organization_id",
		get label() {
			return t("Organization");
		},
		width: 150,
		maxWidth: 200,
	},
	{
		key: "deleted_at",
		get label() {
			return t("Deleted At");
		},
		width: 155,
		maxWidth: 180,
		kind: "date",
	},
	{
		key: "deleted_by",
		get label() {
			return t("Deleted By");
		},
		width: 120,
		maxWidth: 180,
	},
];
