import type { SessionGroupRef } from "../../logs/support/LogsModels";
export const SESSION_DETAIL_TABS = ["conversation", "branches", "usage", "requests"] as const;
export type SessionDetailTab = (typeof SESSION_DETAIL_TABS)[number];

export type SessionRow = {
	session_group_type: SessionGroupRef["type"];
	session_group_id: string;
	title: string | null;
	clients: string[];
	models: string[];
	request_count: number;
	branch_count: number;
	compression_count: number;
	total_tokens: number;
	spend: number;
	first_seen: string;
	last_seen: string;
	active_count: number;
	health: string[];
	legacy: boolean;
	last_request_id: string;
};
export interface SessionsPage {
	data: SessionRow[];
	next_cursor: string | null;
	indexing: boolean;
}

export const SESSION_CLIENTS = ["DSH", "Codex", "Claude Code", "Messages", "Responses", "Chat", "Gemini", "Other"] as const;
export const SESSION_HEALTH = ["any", "split", "merge", "unlinked", "compression", "consumption"] as const;
export const SESSION_SIZES = [15, 30, 50, 100] as const;
export const SESSION_TEXT_FILTERS = ["model", "key_alias", "user", "team_id"] as const;
export const SESSION_RANGES = ["requests", "branches", "spend"] as const;
export type SessionRange = (typeof SESSION_RANGES)[number];
export type SessionExtraKey = (typeof SESSION_TEXT_FILTERS)[number] | `min_${SessionRange}` | `max_${SessionRange}`;
export type SessionFilters = Partial<Record<SessionExtraKey | "q" | "status" | "health" | "client" | "start_date" | "end_date", string>>;
export interface SessionDetail {
	group: SessionGroupRef;
	branchId?: string;
	tab: SessionDetailTab;
}
export interface SessionsLocation {
	filters: SessionFilters;
	limit: number;
	cursor?: string;
	detail?: SessionDetail;
}
