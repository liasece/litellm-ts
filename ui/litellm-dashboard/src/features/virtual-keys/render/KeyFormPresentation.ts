import { t } from "@/features/platform/i18n/Locale";
import type { KeyDraft, KeyTeam } from "../support/VirtualKeyModels";
import { selectOptions } from "../support/VirtualKeyModels";
import type { KeyField } from "../support/KeyFieldModels";

export const keyTypeOptions = [
	{
		value: "default",
		get label() {
			return t("Default");
		},
		get description() {
			return t("Can call AI APIs + Management routes");
		},
	},
	{
		value: "llm_api",
		get label() {
			return t("AI APIs");
		},
		get description() {
			return t("Can call only AI API routes (chat/completions, embeddings, etc.)");
		},
	},
	{
		value: "management",
		get label() {
			return t("Management");
		},
		get description() {
			return t("Can call only management routes (user/team/key management)");
		},
	},
];
export const budgetDurationOptions = [
	{
		value: "24h",
		get label() {
			return t("Daily");
		},
	},
	{
		value: "7d",
		get label() {
			return t("Weekly");
		},
	},
	{
		value: "30d",
		get label() {
			return t("Monthly");
		},
	},
];
const rateTypeOptions = [
	{
		value: "best_effort_throughput",
		get label() {
			return t("Default");
		},
		get description() {
			return t("Best effort throughput");
		},
	},
	{
		value: "guaranteed_throughput",
		get label() {
			return t("Guaranteed throughput");
		},
	},
	{
		value: "dynamic",
		get label() {
			return t("Dynamic");
		},
	},
];
export function detailsFields(draft: KeyDraft, models: readonly string[], customKeysDisabled: boolean): KeyField[] {
	return [
		{
			name: "key_alias",
			kind: "text",
			label: ["you", "another_user"].includes(draft.owner) ? t("Key Alias") : t("Service Account ID"),
			required: true,
			help: t("Required"),
			tremor: true,
			tooltip: ["you", "another_user"].includes(draft.owner)
				? t("A descriptive name to identify this key")
				: t("Unique identifier for this service account"),
		},
		...(!customKeysDisabled
			? [
					{
						name: "key" as const,
						kind: "text" as const,
						label: t("Custom Key"),
						placeholder: "sk-...",
						help: t("optional - leave blank to generate automatically"),
						tremor: true,
						tooltip: t("Optionally choose the Virtual Key value. Leave blank to generate one automatically."),
					},
				]
			: []),
		{
			name: "models",
			kind: "multiple",
			label: t("Models"),
			options: [{ value: "all-team-models", label: t("All Team Models") }, ...selectOptions(models)],
			disabled: ["management", "read_only"].includes(draft.key_type),
			help: ["management", "read_only"].includes(draft.key_type)
				? t("Models field is disabled for this key type")
				: t("optional - leave empty to allow access to all models"),
			tooltip: t(
				"Select which models this key can access. Choose 'All Team Models' to grant access to all models available to the team. Leave empty to allow access to all models.",
			),
		},
		{
			name: "key_type",
			kind: "select",
			label: t("Key Type"),
			options: keyTypeOptions,
			tooltip: t("Select the type of key to determine what routes and operations this key can access"),
		},
	];
}
export function budgetFields(
	team: KeyTeam | undefined,
	creating: boolean,
	formatMoney: (value: number | string | null | undefined, decimals: number) => string,
): KeyField[] {
	return [
		{
			name: "max_budget",
			kind: "number",
			label: t("Max Budget (USD)"),
			step: 0.01,
			precision: 2,
			width: creating ? 200 : undefined,
			tremor: true,
			help: creating
				? t("Budget cannot exceed team max budget:") + " " + formatMoney(team?.max_budget ?? t("Unlimited"), 4)
				: undefined,
			tooltip: creating
				? t("Maximum amount in USD this key can spend. When reached, the key will be blocked from making further requests")
				: undefined,
		},
		{
			name: "budget_duration",
			kind: "select",
			label: t("Reset Budget"),
			options: creating
				? budgetDurationOptions
				: [
						{ value: "daily", label: t("Daily") },
						{ value: "weekly", label: t("Weekly") },
						{ value: "monthly", label: t("Monthly") },
					],
			clearable: true,
			placeholder: t("n/a"),
			help: creating ? t("Team Reset Budget:") + " " + (team?.budget_duration ?? t("None")) : undefined,
		},
		{
			name: "tpm_limit",
			kind: "number",
			label: creating ? t("Tokens per minute Limit (TPM)") : t("TPM Limit"),
			step: 1,
			width: creating ? 400 : undefined,
			tremor: true,
			help: creating ? t("TPM cannot exceed team TPM limit:") + " " + (team?.tpm_limit ?? t("Unlimited")) : undefined,
		},
		{
			name: "tpm_limit_type",
			kind: "select",
			label: t("TPM Rate Limit Type"),
			options: rateTypeOptions,
			clearable: true,
			placeholder: t("Select rate limit type"),
		},
		{
			name: "rpm_limit",
			kind: "number",
			label: creating ? t("Requests per minute Limit (RPM)") : t("RPM Limit"),
			step: 1,
			width: creating ? 400 : undefined,
			tremor: true,
			help: creating ? t("RPM cannot exceed team RPM limit:") + " " + (team?.rpm_limit ?? t("Unlimited")) : undefined,
		},
		{
			name: "rpm_limit_type",
			kind: "select",
			label: t("RPM Rate Limit Type"),
			options: rateTypeOptions,
			clearable: true,
			placeholder: t("Select rate limit type"),
		},
	];
}
