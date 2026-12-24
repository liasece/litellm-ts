import { z } from "zod";
import { requestJson } from "../../platform/api/HttpApiClient";
import { lineageBranchSchema } from "../../logs/api/SessionTimelineApi";
import type { SessionGroupRef } from "../../logs/support/LogsModels";

const totals = z.object({
	request_id: z.string(),
	startTime: z.string(),
	model: z.string(),
	prompt_tokens: z.number(),
	completion_tokens: z.number(),
	total_tokens: z.number(),
	cache_read_input_tokens: z.number(),
	cache_creation_input_tokens: z.number(),
	spend: z.number(),
});
const detailSchema = z.object({
	branches: z.array(
		lineageBranchSchema.extend({
			reason: z.enum(["root", "fork", "unknown"]),
			spend: z.number(),
			total_tokens: z.number(),
		}),
	),
	requests: z.array(
		totals.extend({
			endTime: z.string().nullable(),
			status: z.string(),
			call_type: z.string(),
			branch_id: z.string().nullable(),
			session_kind: z.string(),
			error_code: z.string().nullable(),
		}),
	),
	next_cursor: z.string().nullable(),
	anomalies: z.array(
		z.object({
			code: z.string(),
			count: z.number(),
			request_id: z.string(),
			branch_id: z.string().nullable(),
			startTime: z.string(),
			reason: z.string(),
			value: z.number(),
			baseline: z.number().nullable(),
		}),
	),
	usage: z.array(
		totals.extend({
			endTime: z.string(),
			request_count: z.number(),
			context_tokens: z.number(),
			events: z.array(z.string()),
		}),
	),
});
export type SessionDetailData = z.infer<typeof detailSchema>;
export type SessionUsagePoint = SessionDetailData["usage"][number];
export interface SessionDetailScope {
	group: SessionGroupRef;
	teamId?: string;
	branchId?: string;
}
export function sessionDetailPath({ group, teamId, branchId }: SessionDetailScope, before?: string) {
	const params = new URLSearchParams({ session_group_type: group.type, session_group_id: group.id, limit: "50" });
	if (teamId) params.set("team_id", teamId);
	if (branchId) params.set("lineage_branch_id", branchId);
	if (before) params.set("before", before);
	return "/spend/logs/session/detail?" + params.toString();
}
export async function fetchSessionDetail(scope: SessionDetailScope, signal: AbortSignal, before?: string): Promise<SessionDetailData> {
	return requestJson(sessionDetailPath(scope, before), { signal }, (payload) => detailSchema.parse(payload));
}
