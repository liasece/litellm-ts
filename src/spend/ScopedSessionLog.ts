import type { DrizzleDb } from "../core/db/Database";
import { listOwnSessionLogs, type SessionLogQuery } from "../repositories/ScopedSessionLogRepository";
import { hydrateSpendLogRows } from "./SpendLogBlocks";
import { readLiveResponseSnapshot } from "./LiveResponseRegistry";
import { shouldStorePromptsAndResponsesInSpendLogs } from "./log/SpendLogPrivacy";
import { encodeSessionPosition } from "./sessionPosition";

/**
 * 只返回客户端请求与响应。生成中的正文取对应请求的实时快照，结算后使用持久响应。
 * 不下发日志的内部错误对象、请求头、密钥、订阅信息和供应商侧交换。
 * @param db - 日志库。
 * @param query - 只含当前调用方可见的时间窗及游标。
 */
export async function readOwnSessionLogs(db: DrizzleDb, query: SessionLogQuery) {
	const stored = await shouldStorePromptsAndResponsesInSpendLogs();
	const rows = stored ? await listOwnSessionLogs(db, query) : [];
	const selected = rows.slice(0, query.limit);
	if (!query.after) {
		selected.reverse();
	}
	const hydrated = await hydrateSpendLogRows(db, selected);
	return {
		object: "spend.logs.self.session",
		scope: "key",
		session_id: query.group.slice(2),
		content_enabled: stored,
		has_more: rows.length > query.limit,
		data: hydrated.map((row) => {
			const active = row.status === "in_progress";
			const live = active ? (readLiveResponseSnapshot(row.request_id) as { response?: unknown } | null) : null;
			const startTime = new Date(row.start_time);
			return {
				request_id: row.request_id,
				position: encodeSessionPosition({ startTime: startTime, requestId: row.request_id }),
				start_time: startTime.toISOString(),
				end_time: row.end_time ? new Date(row.end_time).toISOString() : null,
				model: row.model,
				status: row.status,
				// 结算时归并出的会话分支 ID；在途行与历史行为 null，下游据此判断是否同一分支。
				branch_id: row.branch_id,
				request: row.proxy_server_request.body,
				response: live?.response ?? row.response ?? null,
			};
		}),
	};
}
