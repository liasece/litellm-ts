import { z } from "zod";
import { requestJson } from "../../platform/api/HttpApiClient";
import type { SessionsPage } from "../support/SessionsModels";

const count = z.number().int().nonnegative();
const session = z.object({
	session_group_type: z.enum(["session_id", "claude_code_user_id"]),
	session_group_id: z.string().min(1),
	title: z.string().nullable(),
	clients: z.array(z.string()),
	models: z.array(z.string()),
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
