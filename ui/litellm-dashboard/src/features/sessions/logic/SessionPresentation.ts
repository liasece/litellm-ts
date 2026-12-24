import { t } from "../../platform/i18n/Locale";
import type { SessionRow } from "../support/SessionsModels";

export function sessionHealthLabel(code: string): string {
	switch (code) {
		case "any":
			return t("Any issue");
		case "split":
			return t("Possible split");
		case "merge":
			return t("Possible merge");
		case "unlinked":
			return t("Unlinked");
		case "compression":
			return t("Compaction issue");
		case "consumption":
			return t("Unusual usage");
		default:
			return code;
	}
}

export function shortSessionId(id: string) {
	const value = id.split("_session_").at(-1) || id;
	return value.length > 19 ? value.slice(0, 8) + "…" + value.slice(-6) : value;
}

export function sessionTitle(row: SessionRow) {
	const text = row.title?.replace(/\s+/g, " ").trim();
	return text?.replace(/\bsk-[a-z0-9_-]+/gi, "•••") || shortSessionId(row.session_group_id);
}

export function elapsedSessionTime(row: SessionRow) {
	const ms = Date.parse(row.last_seen) - Date.parse(row.first_seen);
	if (!Number.isFinite(ms) || ms < 0) return "—";
	if (ms < 1000) return ms + " ms";
	const s = Math.floor(ms / 1000);
	const m = Math.floor(s / 60);
	const h = Math.floor(m / 60);
	if (h >= 24) return Math.floor(h / 24) + "d " + (h % 24) + "h";
	if (h) return h + "h " + (m % 60) + "m";
	if (m) return m + "m " + (s % 60) + "s";
	return s + "s";
}
