import type { SessionGroupRef } from "../../logs/support/LogsModels";
export const SESSION_DETAIL_TABS = ["conversation", "branches", "usage", "requests"] as const;
export type SessionDetailTab = (typeof SESSION_DETAIL_TABS)[number];

export type SessionRow = {
	session_group_type: SessionGroupRef["type"];
	session_group_id: string;
	title: string | null;
	clients: string[];
	models: string[];
	aliases: string[];
	owners: string[];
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
export const SESSION_HEALTH = ["any", "healthy", "split", "merge", "unlinked", "compression", "consumption"] as const;
export const SESSION_SIZES = [15, 30, 50, 100] as const;
export const SESSION_RANGES = ["requests", "branches", "compactions", "tokens", "spend", "duration"] as const;
export const SESSION_SORTS = [
	"last_seen",
	"request_count",
	"branch_count",
	"compression_count",
	"total_tokens",
	"spend",
	"duration",
] as const;
export type SessionSort = (typeof SESSION_SORTS)[number];
export type SessionRange = (typeof SESSION_RANGES)[number];
export const SESSION_MULTI_KEYS = [
	"client",
	"status",
	"health",
	"model",
	"model_exact",
	"key_alias",
	"key_alias_exact",
	"user",
	"user_exact",
] as const;
export type SessionMultiKey = (typeof SESSION_MULTI_KEYS)[number];
type SessionSingleKey = "q" | "team_id" | "start_date" | "end_date" | `min_${SessionRange}` | `max_${SessionRange}`;
export type SessionFilters = Partial<Record<SessionMultiKey, string[]> & Record<SessionSingleKey, string>>;
export interface SessionOptions {
	models: string[];
	aliases: string[];
	users: string[];
}
export interface SessionDetail {
	group: SessionGroupRef;
	branchId?: string;
	tab: SessionDetailTab;
}
export interface SessionsLocation {
	filters: SessionFilters;
	limit: number;
	cursor?: string;
	sort?: SessionSort;
	order?: "asc" | "desc";
	detail?: SessionDetail;
}
