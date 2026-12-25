import { t, type Message } from "../../platform/i18n/Locale";
import { formatTimeRangeText } from "../../platform/logic/TimeRangeLogic";
import type { UiTableActiveFilter, UiTableFilterChoice, UiTableFilterField } from "../../platform/support/UiTableFilterModels";
import {
	SESSION_CLIENTS,
	SESSION_HEALTH,
	SESSION_MULTI_KEYS,
	type SessionFilters,
	type SessionMultiKey,
	type SessionOptions,
	type SessionRange,
} from "../support/SessionsModels";
import { sessionHealthLabel } from "./SessionPresentation";
import {
	SESSION_FILTER_MAX_VALUES,
	normalizeSessionValue,
	validBound,
	validFilterText,
	looksLikeSecret,
	sessionTimeSelection,
} from "./SessionsLocation";

export const SESSION_RANGE_COLUMNS: Readonly<Record<string, SessionRange>> = {
	request_count: "requests",
	branch_count: "branches",
	compression_count: "compactions",
	total_tokens: "tokens",
	spend: "spend",
	duration: "duration",
};

const rangeLabels: Record<SessionRange, Message> = {
	requests: "Requests",
	branches: "Branches",
	compactions: "Compactions",
	tokens: "Tokens",
	spend: "Spend (USD)",
	duration: "Duration (seconds)",
};

const fieldLabels: Record<SessionMultiKey, Message> = {
	client: "Client",
	status: "Status",
	health: "Health",
	model: "Model",
	model_exact: "Model",
	key_alias: "Key alias",
	key_alias_exact: "Key alias",
	user: "User",
	user_exact: "User",
};

function displayValue(key: SessionMultiKey, value: string) {
	if (key === "status") return value === "active" ? t("Session active") : t("Idle");
	if (key === "health") return value === "healthy" ? t("Healthy") : sessionHealthLabel(value);
	return value.trim() === value ? value : JSON.stringify(value);
}

function choices(key: SessionMultiKey, values: readonly string[]): UiTableFilterField {
	const options: UiTableFilterChoice[] = values.map((value) => ({
		value,
		label: displayValue(key, value),
		...(key === "model_exact" ? { iconKey: value } : {}),
	}));
	return { key, label: t(fieldLabels[key]), control: { kind: "select", options, multiple: true, searchable: key.endsWith("_exact") } };
}

interface SessionTeam {
	team_id: string;
	team_alias?: string | null;
}

export function sessionFilterFields(
	options: SessionOptions,
	teams: readonly SessionTeam[] = [],
): Record<string, readonly UiTableFilterField[]> {
	return {
		session: [
			{ key: "q", label: t("Search by session ID"), control: { kind: "select", options: [], creatable: true, searchable: true } },
		],
		status: [choices("status", ["active", "idle"]), choices("health", SESSION_HEALTH)],
		clients: [choices("client", SESSION_CLIENTS)],
		models: [choices("model_exact", options.models)],
		identity: [
			choices("key_alias_exact", options.aliases),
			choices("user_exact", options.users),
			{
				key: "team_id",
				label: t("Team ID"),
				control: {
					kind: "select",
					searchable: true,
					creatable: true,
					options: teams.map(({ team_id, team_alias }) => ({
						value: team_id,
						label: team_alias || team_id,
						description: team_alias ? team_id : undefined,
					})),
				},
			},
		],
	};
}

export function sessionFilterError(entries: readonly UiTableActiveFilter[]): string | undefined {
	const counts = new Map<string, number>();
	for (const entry of entries) {
		const value = normalizeSessionValue(entry.key, entry.value);
		if (!value.trim()) continue;
		if (looksLikeSecret(value)) return t("Enter a key alias, never a secret key.");
		if (!validFilterText(value)) return t("Filter values cannot exceed 512 characters.");
		const count = (counts.get(entry.key) ?? 0) + 1;
		if (count > SESSION_FILTER_MAX_VALUES) return t("Select at most 100 values per filter.");
		counts.set(entry.key, count);
	}
}

function isMulti(key: string): key is SessionMultiKey {
	return SESSION_MULTI_KEYS.some((v) => v === key);
}

// 面板只提交当前列。没有提交的列和旧链接中的子串条件都要保留。
export function applySessionFilters(filters: SessionFilters, entries: readonly UiTableActiveFilter[]): SessionFilters {
	if (sessionFilterError(entries)) return filters;
	const result = { ...filters };
	const selected = new Map<SessionMultiKey, Set<string>>();
	for (const entry of entries) {
		const { key } = entry;
		const value = normalizeSessionValue(entry.key, entry.value);
		if (isMulti(key)) {
			const values = selected.get(key) ?? new Set<string>();
			if (value.trim()) values.add(value);
			selected.set(key, values);
		} else if (key === "q" || key === "team_id") {
			if (value) result[key] = value;
			else delete result[key];
		}
	}
	for (const [key, values] of selected) {
		if (values.size) result[key] = [...values];
		else delete result[key];
	}
	return result;
}

export function sessionRangePatch(key: string, min: string, max: string): SessionFilters | null {
	if (!Object.hasOwn(SESSION_RANGE_COLUMNS, key)) return null;
	const range = SESSION_RANGE_COLUMNS[key];
	const decimal = range === "spend" || range === "duration";
	const lower = min.trim(),
		upper = max.trim();
	if (
		(lower && !validBound(lower, decimal)) ||
		(upper && !validBound(upper, decimal)) ||
		(lower && upper && Number(lower) > Number(upper))
	)
		return null;
	return { [`min_${range}`]: lower || undefined, [`max_${range}`]: upper || undefined };
}

export function sessionActiveFilters(filters: SessionFilters): UiTableActiveFilter[] {
	const result: UiTableActiveFilter[] = [];
	if (filters.q) result.push({ key: "q", label: t("Session ID"), value: filters.q, text: filters.q, match: "fuzzy" });
	if (filters.team_id) result.push({ key: "team_id", label: t("Team"), value: filters.team_id, text: filters.team_id, match: "exact" });
	for (const key of SESSION_MULTI_KEYS) {
		const fuzzy = key === "model" || key === "key_alias" || key === "user";
		for (const value of filters[key] ?? []) {
			result.push({
				key,
				label: t(fieldLabels[key]),
				value,
				text: fuzzy ? t("Contains") + " " + value : displayValue(key, value),
				match: fuzzy ? "fuzzy" : "exact",
				...(key === "model_exact" ? { iconKey: value } : {}),
			});
		}
	}
	for (const [key, range] of Object.entries(SESSION_RANGE_COLUMNS)) {
		const min = filters[`min_${range}`],
			max = filters[`max_${range}`];
		if (!min && !max) continue;
		const text = min && max ? min + " – " + max : min ? "≥ " + min : "≤ " + max;
		result.push({ key, label: t(rangeLabels[range]), value: text, text, match: "exact" });
	}
	if (filters.start_date || filters.end_date) {
		const text = formatTimeRangeText(sessionTimeSelection(filters));
		result.push({ key: "last_seen", label: t("Last activity"), value: text, text, match: "exact" });
	}
	return result;
}

export function removeSessionFilter(filters: SessionFilters, key: string, value?: string): SessionFilters {
	const result = { ...filters };
	if (key === "last_seen") {
		delete result.start_date;
		delete result.end_date;
	} else if (Object.hasOwn(SESSION_RANGE_COLUMNS, key)) {
		const range = SESSION_RANGE_COLUMNS[key];
		delete result[`min_${range}`];
		delete result[`max_${range}`];
	} else if (isMulti(key)) {
		const remaining = value ? filters[key]?.filter((v) => v !== value) : undefined;
		if (remaining?.length) result[key] = remaining;
		else delete result[key];
	} else if (key === "team_id" || key === "q") delete result[key];
	return result;
}
