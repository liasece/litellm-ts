import { z } from "zod";
import { requestJson } from "../../platform/api/HttpApiClient";
import { validSessionLabel } from "../logic/SessionsLocation";
import type { SessionsPage, SessionOptions } from "../support/SessionsModels";

const identities = z.array(z.string()).transform((values) => [...new Set(values.filter(validSessionLabel))]);
const count = z.number().int().nonnegative();
const session = z.object({
	session_group_type: z.enum(["session_id", "claude_code_user_id"]),
	session_group_id: z.string().min(1),
	title: z.string().nullable(),
	clients: z.array(z.string()),
	models: identities,
	aliases: identities.optional().default([]),
	owners: identities.optional().default([]),
	request_count: count,
	branch_count: count,
	compression_count: count,
	total_tokens: count,
	spend: z.number().finite(),
	first_seen: z.string(),
	last_seen: z.string(),
	active_count: count,
	health: z.array(z.string()),
	legacy: z.boolean(),
	last_request_id: z.string(),
});
const page = z.object({ data: z.array(session), next_cursor: z.string().nullable(), indexing: z.boolean() });
export function fetchSessions(query: string, signal: AbortSignal): Promise<SessionsPage> {
	return requestJson("/spend/logs/sessions?" + query, { signal }, (value) => page.parse(value));
}

const options = z.object({ models: identities, aliases: identities, users: identities });
export function fetchSessionOptions(teamId: string | undefined, signal: AbortSignal): Promise<SessionOptions> {
	const query = teamId ? "?" + new URLSearchParams({ team_id: teamId }) : "";
	return requestJson("/spend/logs/sessions/options" + query, { signal }, (value) => options.parse(value));
}
