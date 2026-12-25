import { locale, t } from "../../platform/i18n/Locale";
import type { UiTableColumn } from "../../platform/support/UiTypes";
import { sessionFilterFields, SESSION_RANGE_COLUMNS } from "./SessionFilters";
import { SESSION_SORTS, type SessionOptions } from "../support/SessionsModels";

export function sessionColumns(options: SessionOptions): UiTableColumn[] {
	const zh = locale.value === "zh-CN";
	const fields = sessionFilterFields(options);
	const definitions: [string, string, number][] = [
		["session", t("Session"), zh ? 286 : 314],
		["last_seen", t("Last activity"), zh ? 174 : 194],
		["status", t("Status"), zh ? 171 : 243],
		["clients", t("Client"), 122],
		["models", t("Model"), 164],

		["request_count", t("Requests"), zh ? 88 : 120],
		["branch_count", t("Branches"), zh ? 80 : 120],
		["compression_count", t("Compactions"), zh ? 80 : 146],
		["total_tokens", t("Tokens"), 128],
		["spend", t("Spend"), 142],
		["duration", t("Duration"), zh ? 100 : 122],
		["identity", t("Key / user"), 153],
	];
	return definitions.map(([key, label, width]) => ({
		key,
		label,
		width,
		filters: fields[key],
		sticky: key === "session" ? "left" : undefined,
		align: SESSION_RANGE_COLUMNS[key] ? "right" : "left",
		filterable: key === "last_seen" || !!SESSION_RANGE_COLUMNS[key],
		sortable: SESSION_SORTS.some((v) => v === key),
		initialSortOrder: "desc",
	}));
}
